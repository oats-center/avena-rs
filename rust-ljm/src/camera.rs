//! The `camera` binary: relays the box's camera over NATS while someone watches.
//!
//! The camera's stream (the H.264 sub stream, 896 × 512 on the i69 cameras) is
//! remuxed by ffmpeg into fragmented MP4, one fragment per frame, without
//! re-encoding, so the box spends almost no CPU on it. Nothing runs and the camera
//! is not touched while nobody watches.
//!
//! # Subjects
//!
//! All under `<root>.<site>.<box>.camera.video` (see [`subjects::camera_video`]):
//!
//! * `.info` (request): answers `{"running": bool}`. Lets a viewer find out whether
//!   the box has a camera without starting it.
//! * `.start` (request): starts the relay when it is not running and keeps it
//!   running for [`IDLE_STOP`]. The reply is several messages to the reply subject:
//!   the init segment (`Avena-Kind: init`, with `Content-Type`), the fragments since
//!   the newest keyframe, so a new viewer starts at once, and an end marker
//!   (`Avena-Kind: end`, `Avena-Seq` = the newest sequence number sent, or
//!   `Avena-Error` when the camera did not answer within [`START_WAIT`]).
//! * `.keepalive` (publish): keeps the relay running for another [`IDLE_STOP`].
//!   Viewers send one every few seconds.
//! * `.frames` (published while running): every fragment, with `Avena-Seq` (counts
//!   up by one) and `Avena-Key: 1` on keyframes. When ffmpeg restarts, a new init
//!   segment (`Avena-Kind: init`) is published first; viewers then start again.
//!
//! A viewer subscribes to `.frames` before it sends `.start`, then drops live
//! fragments whose sequence is at most the end marker's.
//!
//! # Environment
//!
//! * `NATS_SERVERS`, `NATS_CREDS_FILE` - The local NATS server, as for the other
//!   services.
//! * `NATS_SUBJECT` (default `avenars`), `SITE_ID`, `BOX_ID` - Subject prefix.
//! * `CAMERA_SOURCE`, else `AVENA_CAMERA_SOURCE` - The camera's RTSP URL with its
//!   login. The detector's `/etc/avena-camera.env` sets the second, so both share
//!   one file. The login is never logged: ffmpeg's messages are redacted.
//! * `CAMERA_FFMPEG` (default `ffmpeg`) - The ffmpeg program.

use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use async_nats::{Client, HeaderMap};
use bytes::Bytes;
use futures_util::StreamExt;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

mod calibration;
mod config;
mod nats_config;
mod subjects;

use config::env_nonempty;

/// How long the relay keeps running after the last `.start` or `.keepalive`.
const IDLE_STOP: Duration = Duration::from_secs(15);
/// Longest wait for the first frames after a `.start`.
const START_WAIT: Duration = Duration::from_secs(15);
/// Pause before ffmpeg is started again after it stopped while someone watched.
const RESTART_DELAY: Duration = Duration::from_secs(2);
/// Most bytes kept since the newest keyframe; older fragments are dropped beyond it.
const MAX_GOP_BYTES: usize = 8 << 20;
/// Largest MP4 box accepted from ffmpeg.
const MAX_BOX_BYTES: u64 = 16 << 20;

/// What a new viewer needs, shared by the relay and the request handlers.
struct Relay {
    /// The init segment and its `Content-Type`, once ffmpeg has written it.
    init: Option<(Bytes, String)>,
    /// Fragments since the newest keyframe, with their sequence numbers.
    gop: Vec<(u64, Bytes)>,
    /// Bytes in [`Relay::gop`].
    gop_bytes: usize,
    /// Sequence number of the newest fragment.
    seq: u64,
    /// Time of the newest `.start` or `.keepalive`.
    last_watch: Instant,
    /// The running relay task, if any.
    task: Option<JoinHandle<()>>,
}

impl Relay {
    fn running(&self) -> bool {
        self.task.as_ref().is_some_and(|task| !task.is_finished())
    }

    /// Records one fragment and returns its sequence number. A keyframe starts a new
    /// group; fragments before the first keyframe are not kept.
    fn push(&mut self, fragment: Bytes, key: bool) -> u64 {
        self.seq += 1;
        if key {
            self.gop.clear();
            self.gop_bytes = 0;
        }
        if (key || !self.gop.is_empty()) && self.gop_bytes + fragment.len() <= MAX_GOP_BYTES {
            self.gop_bytes += fragment.len();
            self.gop.push((self.seq, fragment));
        }
        self.seq
    }
}

/// The subjects of this box's camera.
struct Subjects {
    frames: String,
    start: String,
    keepalive: String,
    info: String,
}

#[tokio::main]
async fn main() -> Result<()> {
    let source = env_nonempty("CAMERA_SOURCE")
        .or_else(|| env_nonempty("AVENA_CAMERA_SOURCE"))
        .ok_or_else(|| anyhow!("CAMERA_SOURCE (or AVENA_CAMERA_SOURCE) is not set"))?;
    let ffmpeg = env_nonempty("CAMERA_FFMPEG").unwrap_or_else(|| "ffmpeg".into());
    let prefix = subjects::camera_video(
        &env_nonempty("NATS_SUBJECT").unwrap_or_else(|| "avenars".into()),
        &env_nonempty("SITE_ID").unwrap_or_default(),
        &env_nonempty("BOX_ID").unwrap_or_default(),
    );
    let subjects = Subjects {
        frames: format!("{prefix}.frames"),
        start: format!("{prefix}.start"),
        keepalive: format!("{prefix}.keepalive"),
        info: format!("{prefix}.info"),
    };

    let servers = nats_config::servers_from_env().map_err(|e| anyhow!(e))?;
    let client = config::connect(servers, &config::local_creds_path()).await?;
    let mut starts = client.subscribe(subjects.start.clone()).await?;
    let mut keepalives = client.subscribe(subjects.keepalive.clone()).await?;
    let mut infos = client.subscribe(subjects.info.clone()).await?;
    println!("[camera] Serving {prefix}.{{start,keepalive,info,frames}} for {}", redact(&source));

    let relay = Arc::new(Mutex::new(Relay {
        init: None,
        gop: Vec::new(),
        gop_bytes: 0,
        seq: 0,
        last_watch: Instant::now(),
        task: None,
    }));
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            Some(message) = starts.next() => {
                watch(&relay, &client, &ffmpeg, &source, &subjects.frames).await;
                if let Some(reply) = message.reply {
                    tokio::spawn(send_start(client.clone(), relay.clone(), reply.to_string()));
                }
            }
            // A keepalive also restarts a relay that stopped: the viewer then sees a
            // new init segment on `.frames` and starts again.
            Some(_) = keepalives.next() => watch(&relay, &client, &ffmpeg, &source, &subjects.frames).await,
            Some(message) = infos.next() => {
                if let Some(reply) = message.reply {
                    let running = relay.lock().await.running();
                    let body = serde_json::json!({ "running": running }).to_string();
                    let _ = client.publish(reply, body.into()).await;
                }
            }
            _ = tick.tick() => {
                let mut state = relay.lock().await;
                if state.running() && state.last_watch.elapsed() > IDLE_STOP {
                    if let Some(task) = state.task.take() {
                        task.abort();
                    }
                    state.init = None;
                    state.gop.clear();
                    state.gop_bytes = 0;
                    println!("[camera] Nobody watching; stopped");
                }
            }
            else => bail!("NATS subscriptions ended"),
        }
    }
}

/// Notes a viewer and starts the relay when it is not running.
async fn watch(relay: &Arc<Mutex<Relay>>, client: &Client, ffmpeg: &str, source: &str, frames: &str) {
    let mut state = relay.lock().await;
    state.last_watch = Instant::now();
    if !state.running() {
        println!("[camera] Viewer arrived; starting");
        state.init = None;
        state.gop.clear();
        state.gop_bytes = 0;
        state.task = Some(tokio::spawn(run_relay(
            client.clone(),
            relay.clone(),
            ffmpeg.to_string(),
            source.to_string(),
            frames.to_string(),
        )));
    }
}

/// Answers one `.start`: init segment, fragments since the newest keyframe, end marker.
async fn send_start(client: Client, relay: Arc<Mutex<Relay>>, reply: String) {
    let deadline = Instant::now() + START_WAIT;
    let snapshot = loop {
        {
            let state = relay.lock().await;
            if let Some(init) = &state.init
                && !state.gop.is_empty()
            {
                break Some((init.clone(), state.gop.clone(), state.seq));
            }
        }
        if Instant::now() > deadline {
            break None;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let mut end = HeaderMap::new();
    end.insert("Avena-Kind", "end");
    match snapshot {
        Some(((init, content_type), gop, seq)) => {
            let _ = client.publish_with_headers(reply.clone(), init_headers(&content_type), init).await;
            for (fragment_seq, fragment) in gop {
                let _ = client
                    .publish_with_headers(reply.clone(), fragment_headers(fragment_seq, false), fragment)
                    .await;
            }
            end.insert("Avena-Seq", seq.to_string().as_str());
        }
        None => end.insert("Avena-Error", "The camera did not answer"),
    }
    let _ = client.publish_with_headers(reply, end, Bytes::new()).await;
}

fn init_headers(content_type: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("Avena-Kind", "init");
    headers.insert("Content-Type", content_type);
    headers
}

fn fragment_headers(seq: u64, key: bool) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("Avena-Seq", seq.to_string().as_str());
    if key {
        headers.insert("Avena-Key", "1");
    }
    headers
}

/// Runs ffmpeg and publishes its output until aborted, restarting it when it stops.
async fn run_relay(client: Client, relay: Arc<Mutex<Relay>>, ffmpeg: String, source: String, frames: String) {
    loop {
        if let Err(err) = relay_once(&client, &relay, &ffmpeg, &source, &frames).await {
            eprintln!("[camera] Relay stopped: {}", redact(&format!("{err:#}")));
        }
        {
            let mut state = relay.lock().await;
            state.init = None;
            state.gop.clear();
            state.gop_bytes = 0;
        }
        tokio::time::sleep(RESTART_DELAY).await;
    }
}

/// One ffmpeg run: reads its fragmented MP4 box by box and publishes it.
async fn relay_once(client: &Client, relay: &Arc<Mutex<Relay>>, ffmpeg: &str, source: &str, frames: &str) -> Result<()> {
    let mut child = Command::new(ffmpeg)
        .args(ffmpeg_args(source))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("cannot run {ffmpeg}"))?;
    let stderr = child.stderr.take().context("no ffmpeg stderr")?;
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            eprintln!("[camera] ffmpeg: {}", redact(&line));
        }
    });
    let mut stdout = child.stdout.take().context("no ffmpeg stdout")?;
    let max_payload = client.server_info().max_payload;

    let mut init: Vec<u8> = Vec::new();
    let mut moof: Option<Bytes> = None;
    while let Some((kind, data)) = read_box(&mut stdout).await? {
        match &kind {
            b"ftyp" => init = data.to_vec(),
            b"moov" => {
                init.extend_from_slice(&data);
                let content_type = content_type(&data);
                let init = Bytes::from(std::mem::take(&mut init));
                println!("[camera] Streaming {content_type}");
                relay.lock().await.init = Some((init.clone(), content_type.clone()));
                client.publish_with_headers(frames.to_string(), init_headers(&content_type), init).await?;
            }
            b"moof" => moof = Some(data),
            b"mdat" => {
                let Some(moof) = moof.take() else { continue };
                let key = has_idr(&data[8..]);
                let mut fragment = Vec::with_capacity(moof.len() + data.len());
                fragment.extend_from_slice(&moof);
                fragment.extend_from_slice(&data);
                if fragment.len() > max_payload {
                    eprintln!("[camera] Dropped a {} byte fragment (NATS limit {max_payload})", fragment.len());
                    continue;
                }
                let fragment = Bytes::from(fragment);
                let seq = relay.lock().await.push(fragment.clone(), key);
                client.publish_with_headers(frames.to_string(), fragment_headers(seq, key), fragment).await?;
            }
            _ => {}
        }
    }
    let status = child.wait().await?;
    Err(anyhow!("ffmpeg ended ({status})"))
}

/// ffmpeg arguments: read the RTSP stream over TCP with little buffering, keep only
/// video, copy it unchanged and write one MP4 fragment per frame to stdout.
fn ffmpeg_args(source: &str) -> Vec<String> {
    let mut args: Vec<String> = ["-hide_banner", "-loglevel", "error", "-nostdin"].map(String::from).to_vec();
    if source.starts_with("rtsp") {
        args.extend(["-rtsp_transport", "tcp"].map(String::from));
    }
    args.extend(
        [
            "-fflags", "nobuffer", "-flags", "low_delay", "-analyzeduration", "500000", "-probesize", "500000",
            "-i", source, "-map", "0:v:0", "-an", "-c:v", "copy", "-f", "mp4", "-movflags",
            "empty_moov+default_base_moof+frag_keyframe", "-frag_duration", "1", "-flush_packets", "1", "pipe:1",
        ]
        .map(String::from),
    );
    args
}

/// Reads one MP4 box (header included); `None` at a clean end of the stream.
async fn read_box<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Option<([u8; 4], Bytes)>> {
    let mut header = [0u8; 8];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err.into()),
    }
    let kind: [u8; 4] = header[4..8].try_into().expect("four bytes");
    let mut size = u32::from_be_bytes(header[0..4].try_into().expect("four bytes")) as u64;
    let mut data = header.to_vec();
    if size == 1 {
        let mut large = [0u8; 8];
        reader.read_exact(&mut large).await?;
        size = u64::from_be_bytes(large);
        data.extend_from_slice(&large);
    }
    if size < data.len() as u64 || size > MAX_BOX_BYTES {
        bail!("bad MP4 box size {size}");
    }
    let start = data.len();
    data.resize(size as usize, 0);
    reader.read_exact(&mut data[start..]).await?;
    Ok(Some((kind, Bytes::from(data))))
}

/// Whether an `mdat` payload of length-prefixed H.264 NAL units holds an IDR picture.
fn has_idr(mut payload: &[u8]) -> bool {
    while payload.len() > 4 {
        let length = u32::from_be_bytes(payload[0..4].try_into().expect("four bytes")) as usize;
        if payload[4] & 0x1f == 5 {
            return true;
        }
        payload = payload.get(4 + length..).unwrap_or(&[]);
    }
    false
}

/// The MIME type of an init segment, with the H.264 codec from its `avcC` box,
/// such as `video/mp4; codecs="avc1.640033"`.
fn content_type(moov: &[u8]) -> String {
    match moov.windows(4).position(|w| w == b"avcC") {
        Some(at) if moov.len() > at + 7 => format!(
            "video/mp4; codecs=\"avc1.{:02x}{:02x}{:02x}\"",
            moov[at + 5],
            moov[at + 6],
            moov[at + 7]
        ),
        _ => "video/mp4".into(),
    }
}

/// Hides the login in URLs: `rtsp://user:pass@host/x` becomes `rtsp://***@host/x`.
fn redact(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("://") {
        let (head, tail) = rest.split_at(at + 3);
        out.push_str(head);
        let authority_end = tail.find(|c: char| c == '/' || c.is_whitespace()).unwrap_or(tail.len());
        match tail[..authority_end].rfind('@') {
            Some(login_end) => {
                out.push_str("***");
                rest = &tail[login_end..];
            }
            None => rest = tail,
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_hides_logins_only() {
        assert_eq!(redact("rtsp://admin:p@ss@10.0.0.1:554/x failed"), "rtsp://***@10.0.0.1:554/x failed");
        assert_eq!(redact("open rtsp://u:p@h/a and rtsp://h2/b"), "open rtsp://***@h/a and rtsp://h2/b");
        assert_eq!(redact("no url here"), "no url here");
    }

    #[test]
    fn idr_is_found_after_other_units() {
        // SEI (type 6), then IDR (type 5).
        let mut payload = vec![0, 0, 0, 2, 0x06, 0x00];
        payload.extend_from_slice(&[0, 0, 0, 3, 0x65, 0x88, 0x80]);
        assert!(has_idr(&payload));
        // A non-IDR slice (type 1) only.
        assert!(!has_idr(&[0, 0, 0, 3, 0x41, 0x9a, 0x00]));
        // A truncated length does not panic.
        assert!(!has_idr(&[0, 0, 0, 200, 0x41]));
    }

    #[test]
    fn content_type_reads_avcc() {
        let moov = [b"xxxxavcC".as_slice(), &[1, 0x64, 0x00, 0x33, 0xff]].concat();
        assert_eq!(content_type(&moov), "video/mp4; codecs=\"avc1.640033\"");
        assert_eq!(content_type(b"no codec"), "video/mp4");
    }

    #[test]
    fn group_starts_at_a_keyframe() {
        let mut relay = Relay { init: None, gop: Vec::new(), gop_bytes: 0, seq: 0, last_watch: Instant::now(), task: None };
        relay.push(Bytes::from_static(b"p"), false);
        assert!(relay.gop.is_empty());
        relay.push(Bytes::from_static(b"k"), true);
        relay.push(Bytes::from_static(b"p"), false);
        assert_eq!(relay.gop.iter().map(|(seq, _)| *seq).collect::<Vec<_>>(), [2, 3]);
        relay.push(Bytes::from_static(b"k"), true);
        assert_eq!(relay.gop.iter().map(|(seq, _)| *seq).collect::<Vec<_>>(), [4]);
    }

    #[tokio::test]
    async fn boxes_are_read_whole() {
        let stream = [&[0, 0, 0, 12][..], b"ftyp", b"isom", &[0, 0, 0, 8], b"moov"].concat();
        let mut reader = stream.as_slice();
        let (kind, data) = read_box(&mut reader).await.unwrap().unwrap();
        assert_eq!((&kind, data.len()), (b"ftyp", 12));
        let (kind, data) = read_box(&mut reader).await.unwrap().unwrap();
        assert_eq!((&kind, data.len()), (b"moov", 8));
        assert!(read_box(&mut reader).await.unwrap().is_none());
    }
}
