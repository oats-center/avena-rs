//! What every acquisition service shares: the NATS connection, the config feed, the
//! run loop, and publishing samples.
//!
//! A device binary (the LabJack `streamer`, the CR6 `vwire`) supplies two things to
//! [`run`]: which config fields its acquisition depends on (its run settings), and an
//! async function that acquires with those settings until it fails. [`run`] starts that
//! function, restarts it when the run settings change (other edits, such as a
//! calibration, leave it running), retries after a failure with a growing delay, and
//! stops it on Ctrl+C. The run function publishes through a [`Publisher`].
//!
//! # Invariants
//!
//! * At most one run is active. A run is stopped by dropping its future, so device
//!   cleanup lives in `Drop` (see the LabJack guard).
//! * A run is never abandoned for good: after a failure it is retried after 5 s,
//!   doubling to at most 60 s, and the delay resets once a run has lasted a minute.

// Each binary uses part of this shared module.
#![allow(dead_code)]

use std::future::Future;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow};
use async_nats::jetstream::{self, stream};
use flatbuffers::FlatBufferBuilder;
use tokio::sync::watch;

use crate::config::{self, DeviceConfig, env_nonempty};
use crate::sample_data_generated::sampler::{self, ScanArgs};
use crate::subjects::Source;
use crate::view;

/// Connections a run publishes with.
#[derive(Clone)]
pub struct Nats {
    pub client: async_nats::Client,
    pub js: jetstream::Context,
}

/// First retry delay after a failed run.
const RETRY_FIRST: Duration = Duration::from_secs(5);
/// Longest retry delay.
const RETRY_MAX: Duration = Duration::from_secs(60);
/// A run that lasted this long resets the retry delay.
const RETRY_RESET_AFTER: Duration = Duration::from_secs(60);

/// Runs a device service until Ctrl+C.
///
/// # Arguments
///
/// * `name` - Service name for log lines.
/// * `settings` - Extracts the run settings from a config; a run restarts when they change.
/// * `acquire` - Acquires with one set of run settings; returns only on error (or never).
///
/// # Errors
///
/// Startup failures: the local connection, the config bucket or the first config.
pub async fn run<S, F, Fut>(name: &str, settings: fn(&DeviceConfig) -> S, mut acquire: F) -> Result<()>
where
    S: PartialEq + Clone + std::fmt::Debug,
    F: FnMut(Nats, S) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let (client, js) = config::connect_local().await?;
    println!("[{name}] Connected to local NATS");
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let mut configs = config::feed(&js, shutdown_rx).await?;
    let nats = Nats { client, js };
    let ctrl_c = tokio::signal::ctrl_c();
    tokio::pin!(ctrl_c);

    let mut delay = RETRY_FIRST;
    let mut run_id = 0usize;
    loop {
        run_id += 1;
        let current = settings(&configs.borrow_and_update());
        println!("[{name}] Run #{run_id}: {current:?}");
        let started = Instant::now();
        let outcome = tokio::select! {
            result = acquire(nats.clone(), current.clone()) => Some(result),
            _ = configs.wait_for(|c| settings(c) != current) => None,
            _ = &mut ctrl_c => {
                println!("[{name}] Shutting down");
                let _ = shutdown_tx.send(true);
                return Ok(());
            }
        };
        let Some(result) = outcome else {
            println!("[{name}] Settings changed; restarting");
            delay = RETRY_FIRST;
            continue;
        };
        if started.elapsed() >= RETRY_RESET_AFTER {
            delay = RETRY_FIRST;
        }
        let err = result.err().unwrap_or_else(|| anyhow!("run ended"));
        eprintln!("[{name}] Run #{run_id} failed: {err:#}; retrying in {} s", delay.as_secs());
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = configs.changed() => {}
            _ = &mut ctrl_c => {
                let _ = shutdown_tx.send(true);
                return Ok(());
            }
        }
        delay = (delay * 2).min(RETRY_MAX);
    }
}

/// Current Unix time in nanoseconds.
pub fn unix_now_ns() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

/// Creates or widens the JetStream stream so it captures `subject`.
///
/// File storage, limits retention, discard old, `STREAM_MAX_BYTES` (unset:
/// unlimited). Subjects already on the stream are kept, so several devices (or an
/// older layout) can share one stream. Nothing is written when it already matches.
async fn ensure_stream(js: &jetstream::Context, name: &str, subject: &str) -> Result<()> {
    let max_bytes = match env_nonempty("STREAM_MAX_BYTES") {
        None => -1,
        Some(raw) => match raw.parse::<i64>() {
            Ok(value) if value > 0 => value,
            _ => return Err(anyhow!("STREAM_MAX_BYTES must be a positive integer, not '{raw}'")),
        },
    };
    let mut subjects = vec![subject.to_string()];
    if let Ok(existing) = js.get_stream(name).await {
        let info = existing.cached_info();
        subjects = info.config.subjects.clone();
        if !subjects.iter().any(|s| s == subject) {
            subjects.push(subject.to_string());
        }
        if info.config.subjects == subjects
            && info.config.storage == stream::StorageType::File
            && info.config.retention == stream::RetentionPolicy::Limits
            && info.config.max_bytes == max_bytes
            && info.config.discard == stream::DiscardPolicy::Old
        {
            return Ok(());
        }
    }
    println!("[stream] Configuring '{name}' for {subjects:?}, max_bytes {max_bytes}");
    js.create_or_update_stream(stream::Config {
        name: name.to_string(),
        subjects,
        storage: stream::StorageType::File,
        retention: stream::RetentionPolicy::Limits,
        max_consumers: -1,
        max_messages: -1,
        max_bytes,
        discard: stream::DiscardPolicy::Old,
        ..Default::default()
    })
    .await
    .with_context(|| format!("cannot configure JetStream stream '{name}'"))?;
    Ok(())
}

/// Encodes one FlatBuffer `Scan` into `builder` and returns its bytes.
fn encode(builder: &mut FlatBufferBuilder<'_>, first_ns: u64, interval_ns: u64, rate_hz: f64, sequence: u64, values: &[f64]) -> Vec<u8> {
    builder.reset();
    let values = builder.create_vector(values);
    let scan = sampler::Scan::create(
        builder,
        &ScanArgs {
            first_sample_unix_ns: first_ns,
            sample_interval_ns: interval_ns,
            actual_scan_rate_hz: rate_hz,
            sequence,
            values: Some(values),
        },
    );
    builder.finish(scan, None);
    builder.finished_data().to_vec()
}

/// Decodes a `Scan` payload: `(first_ns, interval_ns, sequence, values)`.
pub fn decode(payload: &[u8]) -> Option<(u64, u64, u64, Vec<f64>)> {
    let scan = flatbuffers::root::<sampler::Scan>(payload).ok()?;
    let values = scan.values()?.iter().collect();
    Some((scan.first_sample_unix_ns(), scan.sample_interval_ns(), scan.sequence(), values))
}

/// Publishes one group of channels that share a sample rate.
///
/// Built once per run. Each [`Publisher::publish`] takes one batch of rows (one row
/// per sample time, `stride` values per row) and sends, for every channel, a `Scan`
/// with that channel's column to its live subject (JetStream) and, above
/// [`view::VIEW_MAX_HZ`], the low-passed, decimated column to its view subject (core
/// NATS, for live plots).
///
/// Publishing never waits for JetStream acks: they are checked on a spawned task, so
/// a slow ack never delays the next device read. A failed publish is logged.
pub struct Publisher {
    nats: Nats,
    /// `(live subject, column)` per channel.
    channels: Vec<(async_nats::Subject, usize)>,
    stride: usize,
    rate_hz: f64,
    interval_ns: u64,
    view: Option<ViewStream>,
    builder: FlatBufferBuilder<'static>,
    column: Vec<f64>,
}

impl Publisher {
    /// Prepares publishing for a run and makes sure JetStream captures the channels.
    ///
    /// # Arguments
    ///
    /// * `stream` - JetStream stream name (`nats_stream`).
    /// * `source` - Identity of the device.
    /// * `channels` - `(channel number, column in a row)` per channel to publish.
    /// * `stride` - Values per row.
    /// * `rate_hz` - Rows per second.
    pub async fn open(nats: &Nats, stream: &str, source: &Source, channels: &[(u8, usize)], stride: usize, rate_hz: f64) -> Result<Self> {
        if !(rate_hz.is_finite() && rate_hz > 0.0) {
            return Err(anyhow!("invalid sample rate {rate_hz} Hz"));
        }
        if channels.iter().any(|&(_, column)| column >= stride) {
            return Err(anyhow!("channel column beyond row width {stride}"));
        }
        ensure_stream(&nats.js, stream, &source.live_wildcard()).await?;
        let interval_ns = (1e9 / rate_hz).round() as u64;
        let view = ViewStream::new(source, channels, rate_hz, interval_ns);
        Ok(Self {
            nats: nats.clone(),
            channels: channels.iter().map(|&(ch, column)| (source.live(ch).into(), column)).collect(),
            stride,
            rate_hz,
            interval_ns,
            view,
            builder: FlatBufferBuilder::new(),
            column: Vec::new(),
        })
    }

    /// Time between rows, nanoseconds.
    pub fn interval_ns(&self) -> u64 {
        self.interval_ns
    }

    /// Publishes one batch of rows whose first row was sampled at `first_ns`.
    ///
    /// `rows.len()` must be a multiple of the stride; a trailing partial row is ignored.
    pub async fn publish(&mut self, first_ns: u64, sequence: u64, rows: &[f64]) {
        let count = rows.len() / self.stride;
        if count == 0 {
            return;
        }
        if let Some(view) = self.view.as_mut() {
            view.timeline.push_batch(first_ns, count, &mut view.segments);
        }
        let mut acks = Vec::with_capacity(self.channels.len());
        for (index, (subject, column)) in self.channels.iter().enumerate() {
            self.column.clear();
            self.column.extend(rows.chunks_exact(self.stride).map(|row| row[*column]));
            let payload = encode(&mut self.builder, first_ns, self.interval_ns, self.rate_hz, sequence, &self.column);
            // Queues the message; waits only when the client's buffer is full.
            match self.nats.js.publish(subject.clone(), payload.into()).await {
                Ok(ack) => acks.push(ack),
                Err(err) => eprintln!("[publish] {subject}: {err}"),
            }
            if let Some(view) = self.view.as_mut() {
                view.publish(&self.nats.client, &mut self.builder, index, &self.column).await;
            }
        }
        if let Some(view) = self.view.as_mut() {
            view.sequence += view.segments.len() as u64;
        }
        tokio::spawn(async move {
            let mut failed = 0;
            let mut last = None;
            for ack in acks {
                if let Err(err) = ack.await {
                    failed += 1;
                    last = Some(err);
                }
            }
            if let Some(err) = last {
                eprintln!("[publish] JetStream did not confirm {failed} message(s) of sequence {sequence}: {err}");
            }
        });
    }

    /// The newest message already in JetStream for `channel`: the time of its last
    /// sample (Unix ns) and its sequence. `None` when the channel has none.
    pub async fn last_published(nats: &Nats, stream: &str, source: &Source, channel: u8) -> Option<(u64, u64)> {
        let stream = nats.js.get_stream(stream).await.ok()?;
        let message = stream.get_last_raw_message_by_subject(&source.live(channel)).await.ok()?;
        let (first_ns, interval_ns, sequence, values) = decode(&message.payload)?;
        let n = values.len() as u64;
        (n > 0).then(|| (first_ns + (n - 1) * interval_ns, sequence))
    }
}

/// View-publish failures between two log lines about them.
const VIEW_PUBLISH_LOG_EVERY: u64 = 1000;

/// The decimated view stream of one run: fresh filters and sequence 0 for each run.
struct ViewStream {
    subjects: Vec<async_nats::Subject>,
    decimators: Vec<view::Decimator>,
    timeline: view::ViewTimeline,
    segments: Vec<view::ViewSegment>,
    values: Vec<f64>,
    interval_ns: u64,
    rate_hz: f64,
    sequence: u64,
    failures: u64,
}

impl ViewStream {
    /// `None` at or below [`view::VIEW_MAX_HZ`].
    fn new(source: &Source, channels: &[(u8, usize)], rate_hz: f64, interval_ns: u64) -> Option<Self> {
        let factor = view::decimation_factor(rate_hz)?;
        let filter = view::ViewFilter::design(factor);
        let timeline = view::ViewTimeline::new(&filter, interval_ns);
        println!(
            "[publish] View stream {} Hz (1/{factor}): {} taps, Kaiser beta {:.2}, delay {} samples",
            rate_hz / factor as f64,
            filter.taps.len(),
            filter.beta,
            filter.group_delay_samples()
        );
        Some(Self {
            subjects: channels.iter().map(|&(ch, _)| source.view(ch).into()).collect(),
            decimators: channels.iter().map(|_| view::Decimator::new(&filter)).collect(),
            interval_ns: timeline.output_interval_ns(),
            timeline,
            segments: Vec::new(),
            values: Vec::new(),
            rate_hz: rate_hz / factor as f64,
            sequence: 0,
            failures: 0,
        })
    }

    /// Filters one channel's column of the batch and publishes the view samples it
    /// completes, with core NATS.
    async fn publish(&mut self, client: &async_nats::Client, builder: &mut FlatBufferBuilder<'_>, index: usize, column: &[f64]) {
        self.decimators[index].push(column, &mut self.values);
        let mut start = 0;
        for (offset, segment) in self.segments.iter().enumerate() {
            let Some(values) = self.values.get(start..start + segment.len) else {
                break;
            };
            start += segment.len;
            let payload = encode(builder, segment.first_sample_unix_ns, self.interval_ns, self.rate_hz, self.sequence + offset as u64, values);
            if let Err(err) = client.publish(self.subjects[index].clone(), payload.into()).await {
                self.failures += 1;
                if self.failures % VIEW_PUBLISH_LOG_EVERY == 1 {
                    eprintln!("[publish] View publish failed ({} this run): {err}", self.failures);
                }
            }
        }
    }
}
