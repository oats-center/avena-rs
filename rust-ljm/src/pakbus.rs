//! A Campbell Scientific datalogger (CR6) over PakBus/TCP: the BMP5 messages the
//! `vwire` service needs, and the DevConfig messages (PakCtrl) that read and change the
//! logger's settings, such as its IP address (`cr6-settings`).
//!
//! [`Logger::connect`] opens TCP port 6785 and learns the logger's PakBus address from
//! its first frame. After that each method is one BMP5 transaction (or a short series
//! for a file): read or adjust the clock, program status, send, receive and control
//! files, read the table definitions, and collect records.
//!
//! # Wire format
//!
//! A packet is framed by `0xBD`, with `0xBC`/`0xBD` inside quoted as `0xBC 0xDC`/
//! `0xBC 0xDD`, and ends with two bytes that make its signature zero ([`signature`]).
//! It starts with four big-endian words: link state and destination, priority and
//! source, protocol and destination node, hop count and source node. Then message
//! type, transaction number and body. Responses carry the request type with the high
//! bit set and the same transaction number. Times are `NSec`: seconds and nanoseconds
//! since 1990-01-01 UTC.
//!
//! # Invariants
//!
//! * The fragments of one file transfer share a transaction number; a new transfer
//!   takes a new one (the CR6 refuses a continuation under another number, and a reused
//!   number with code 9).
//! * Collection only decodes tables whose fields are all IEEE4 and whose records each
//!   carry a timestamp (no `DataInterval`), which is how [`crate::crbasic`] writes them.

use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail, ensure};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{Instant, timeout_at};

/// Our PakBus address (the conventional one for a computer).
const ME: u16 = 4092;
/// Unix time of the PakBus epoch, 1990-01-01 UTC, in seconds.
const NSEC_EPOCH_UNIX_S: i64 = 631_152_000;
/// Time to wait for a response (extended by "please wait" messages).
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(5);
/// Bytes requested per file fragment.
const FILE_SWATH: u16 = 500;
/// TDF field type of an IEEE4 (big-endian `f32`) value.
const IEEE4: u8 = 9;

const PAKCTRL: u8 = 0;
const BMP5: u8 = 1;

/// Signature of `bytes`, continuing from `seed` (0xAAAA for a new packet).
pub fn signature(bytes: &[u8], seed: u16) -> u16 {
    let mut sig = seed;
    for &byte in bytes {
        let j = sig;
        let mut s = (sig << 1) & 0x1FF;
        if s >= 0x100 {
            s += 1;
        }
        sig = ((s + (j >> 8) + byte as u16) & 0xFF) | ((j << 8) & 0xFF00);
    }
    sig
}

/// The two bytes that, appended to a packet with signature `sig`, make it zero.
fn nullifier(sig: u16) -> [u8; 2] {
    let byte = |sig: u16| {
        let mut s = (sig << 1) & 0x1FF;
        if s >= 0x100 {
            s += 1;
        }
        (0u16.wrapping_sub(s + (sig >> 8)) & 0xFF) as u8
    };
    let first = byte(sig);
    [first, byte(signature(&[first], sig))]
}

/// Frames a packet for the wire.
fn frame(packet: &[u8]) -> Vec<u8> {
    let tail = nullifier(signature(packet, 0xAAAA));
    let mut out = Vec::with_capacity(packet.len() + 8);
    out.push(0xBD);
    for &byte in packet.iter().chain(&tail) {
        match byte {
            0xBC => out.extend([0xBC, 0xDC]),
            0xBD => out.extend([0xBC, 0xDD]),
            _ => out.push(byte),
        }
    }
    out.push(0xBD);
    out
}

/// Unquotes one frame's contents and checks its signature; `None` when corrupt.
fn unframe(raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(raw.len());
    let mut bytes = raw.iter();
    while let Some(&byte) = bytes.next() {
        if byte == 0xBC {
            match bytes.next() {
                Some(0xDC) => out.push(0xBC),
                Some(0xDD) => out.push(0xBD),
                _ => return None,
            }
        } else {
            out.push(byte);
        }
    }
    (out.len() >= 12 && signature(&out, 0xAAAA) == 0).then(|| {
        out.truncate(out.len() - 2);
        out
    })
}

/// The four header words for a packet to `dst`.
fn header(dst: u16, protocol: u8) -> [u8; 8] {
    let words = [0xA000 | dst, 0x1000 | ME, (protocol as u16) << 12 | dst, ME];
    let mut out = [0u8; 8];
    for (i, word) in words.iter().enumerate() {
        out[2 * i..2 * i + 2].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// Big-endian reader over a response body.
struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, at: 0 }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let slice = self
            .bytes
            .get(self.at..self.at + n)
            .ok_or_else(|| anyhow!("response ends early at byte {}", self.at))?;
        self.at += n;
        Ok(slice)
    }

    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_be_bytes(self.take(2)?.try_into()?))
    }

    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_be_bytes(self.take(4)?.try_into()?))
    }

    fn f32(&mut self) -> Result<f32> {
        Ok(f32::from_be_bytes(self.take(4)?.try_into()?))
    }

    /// `NSec` as Unix nanoseconds.
    fn nsec(&mut self) -> Result<i64> {
        let secs = self.u32()? as i32 as i64;
        let nanos = self.u32()? as i32 as i64;
        Ok((secs + NSEC_EPOCH_UNIX_S) * 1_000_000_000 + nanos)
    }

    fn asciiz(&mut self) -> Result<String> {
        let rest = &self.bytes[self.at..];
        let end = rest
            .iter()
            .position(|&b| b == 0)
            .ok_or_else(|| anyhow!("unterminated string"))?;
        self.at += end + 1;
        Ok(rest[..end].iter().map(|&b| b as char).collect())
    }

    fn done(&self) -> bool {
        self.at >= self.bytes.len()
    }
}

/// One table of the running program.
#[derive(Debug, Clone, PartialEq)]
pub struct Table {
    pub name: String,
    /// 1-based position in the table definitions.
    number: u16,
    /// Signature of its definition, sent with every collect request.
    signature: u16,
    /// Values per record.
    pub width: usize,
    /// Records the logger keeps.
    pub capacity: u32,
    /// Whether every field is IEEE4 and every record is timestamped.
    collectable: bool,
}

/// One record: its number, Unix time in nanoseconds, and values.
#[derive(Debug, Clone, PartialEq)]
pub struct Record {
    pub number: u32,
    pub time_ns: i64,
    pub values: Vec<f64>,
}

/// State of the logger's program.
#[derive(Debug, Clone, PartialEq)]
pub struct Program {
    /// Running program file, such as `CPU:avena_1a2b3c4d.CR6`.
    pub name: String,
    /// 1 when running.
    pub state: u8,
    /// Compiler output.
    pub result: String,
}

impl Program {
    pub fn running(&self) -> bool {
        self.state == 1
    }
}

/// Parses a table definition file (`.TDF`).
pub fn parse_tables(tdf: &[u8]) -> Result<Vec<Table>> {
    let mut r = Reader::new(tdf);
    ensure!(r.u8()? == 1, "unknown table definition version");
    let mut tables = Vec::new();
    while !r.done() {
        let start = r.at;
        let name = r.asciiz()?;
        let capacity = r.u32()?;
        r.u8()?; // time type
        r.take(8)?; // time into interval
        let interval = r.take(8)?.iter().any(|&b| b != 0);
        let mut width = 0;
        let mut all_ieee4 = true;
        loop {
            let kind = r.u8()? & 0x7F;
            if kind == 0 {
                break;
            }
            r.asciiz()?; // name
            while !r.asciiz()?.is_empty() {} // aliases
            r.asciiz()?; // processing
            r.asciiz()?; // units
            r.asciiz()?; // description
            r.u32()?; // first index
            let dimension = r.u32()? as usize;
            while r.u32()? != 0 {} // sub-dimensions
            width += dimension;
            all_ieee4 &= kind == IEEE4;
        }
        tables.push(Table {
            name,
            number: tables.len() as u16 + 1,
            signature: signature(&tdf[start..r.at], 0xAAAA),
            width,
            capacity,
            collectable: all_ieee4 && !interval,
        });
    }
    Ok(tables)
}

/// An open PakBus/TCP link to one logger.
pub struct Logger {
    stream: TcpStream,
    buffer: Vec<u8>,
    address: u16,
    transaction: u8,
    security: u16,
}

impl Logger {
    /// Connects to `host` or `host:port` (port 6785 by default) and learns the
    /// logger's PakBus address.
    pub async fn connect(host: &str, security: u16) -> Result<Self> {
        let target = if host.contains(':') { host.to_string() } else { format!("{host}:6785") };
        let stream = tokio::time::timeout(RESPONSE_TIMEOUT, TcpStream::connect(&target))
            .await
            .map_err(|_| anyhow!("timed out connecting to {target}"))?
            .with_context(|| format!("cannot connect to {target}"))?;
        stream.set_nodelay(true)?;
        let mut logger = Self {
            stream,
            buffer: Vec::new(),
            address: 0xFFF,
            transaction: (crate::service::unix_now_ns() / 1000 % 250) as u8,
            security,
        };
        // A broadcast Hello request; the logger answers from its own address.
        logger.write(&[&header(0xFFF, PAKCTRL)[..], &[0x0E, 0x01]].concat()).await?;
        let deadline = Instant::now() + RESPONSE_TIMEOUT;
        let packet = logger.next_packet(deadline).await?;
        logger.address = u16::from_be_bytes([packet[6], packet[7]]) & 0xFFF;
        Ok(logger)
    }

    /// PakBus address of the logger.
    pub fn address(&self) -> u16 {
        self.address
    }

    async fn write(&mut self, packet: &[u8]) -> Result<()> {
        self.stream.write_all(&frame(packet)).await.context("PakBus write failed")
    }

    /// Reads the next valid packet (header included). Answers the logger's Hello
    /// commands on the way: unanswered, it closes the connection within seconds.
    async fn next_packet(&mut self, deadline: Instant) -> Result<Vec<u8>> {
        loop {
            let packet = self.read_packet(deadline).await?;
            if packet.len() >= 10 && packet[4] >> 4 == PAKCTRL && packet[8] == 0x09 {
                let from = u16::from_be_bytes([packet[6], packet[7]]) & 0xFFF;
                // Not a router, hop metric 2, verify the link every 1800 s.
                let reply = [&header(from, PAKCTRL)[..], &[0x89, packet[9], 0, 2], &1800u16.to_be_bytes()].concat();
                self.write(&reply).await?;
                continue;
            }
            return Ok(packet);
        }
    }

    /// Reads the next valid packet off the connection.
    async fn read_packet(&mut self, deadline: Instant) -> Result<Vec<u8>> {
        loop {
            // Drop anything before the first frame marker and empty frames.
            while self.buffer.first() == Some(&0xBD) && self.buffer.get(1) == Some(&0xBD) {
                self.buffer.remove(0);
            }
            if let Some(start) = self.buffer.iter().position(|&b| b == 0xBD) {
                if let Some(len) = self.buffer[start + 1..].iter().position(|&b| b == 0xBD) {
                    let end = start + 1 + len;
                    let packet = unframe(&self.buffer[start + 1..end]);
                    self.buffer.drain(..end);
                    if let Some(packet) = packet {
                        return Ok(packet);
                    }
                    continue;
                }
                self.buffer.drain(..start);
            } else {
                self.buffer.clear();
            }
            let mut chunk = [0u8; 4096];
            let n = timeout_at(deadline, self.stream.read(&mut chunk))
                .await
                .map_err(|_| anyhow!("logger did not answer"))??;
            ensure!(n > 0, "logger closed the connection");
            self.buffer.extend_from_slice(&chunk[..n]);
        }
    }

    fn next_transaction(&mut self) -> u8 {
        self.transaction = self.transaction % 250 + 1;
        self.transaction
    }

    /// Sends one BMP5 command and returns the response body after the message type
    /// and transaction number.
    async fn call(&mut self, message: u8, transaction: u8, body: &[u8]) -> Result<Vec<u8>> {
        self.call_in(BMP5, message, transaction, body).await
    }

    /// Sends one command of `protocol` and returns the response body after the message
    /// type and transaction number.
    async fn call_in(&mut self, protocol: u8, message: u8, transaction: u8, body: &[u8]) -> Result<Vec<u8>> {
        let packet = [&header(self.address, protocol)[..], &[message, transaction], body].concat();
        self.write(&packet).await?;
        let mut deadline = Instant::now() + RESPONSE_TIMEOUT;
        loop {
            let packet = self.next_packet(deadline).await?;
            if packet.len() < 10 || packet[4] >> 4 != protocol || packet[9] != transaction {
                continue;
            }
            let (kind, rest) = (packet[8], &packet[10..]);
            if kind == message | 0x80 {
                return Ok(rest.to_vec());
            }
            if kind == 0xA1 && rest.len() >= 3 {
                // Please wait: the logger needs this many more seconds.
                let secs = u16::from_be_bytes([rest[1], rest[2]]);
                deadline = Instant::now() + Duration::from_secs(secs as u64) + RESPONSE_TIMEOUT;
            }
        }
    }

    fn security(&self) -> [u8; 2] {
        self.security.to_be_bytes()
    }

    /// Adjusts the clock by `adjust_ns` and returns its time before the adjustment,
    /// in Unix nanoseconds. `adjust_ns` 0 only reads it.
    pub async fn clock(&mut self, adjust_ns: i64) -> Result<i64> {
        let secs = adjust_ns.div_euclid(1_000_000_000) as i32;
        let nanos = adjust_ns.rem_euclid(1_000_000_000) as i32;
        let body = [&self.security()[..], &secs.to_be_bytes(), &nanos.to_be_bytes()].concat();
        let tran = self.next_transaction();
        let response = self.call(0x17, tran, &body).await?;
        let mut r = Reader::new(&response);
        let code = r.u8()?;
        ensure!(code == 0, "clock refused (code {code})");
        r.nsec()
    }

    /// Status of the running program.
    pub async fn program(&mut self) -> Result<Program> {
        let tran = self.next_transaction();
        let security = self.security();
        let response = self.call(0x18, tran, &security).await?;
        let mut r = Reader::new(&response);
        let code = r.u8()?;
        ensure!(code == 0, "program status refused (code {code})");
        r.asciiz()?; // OS version
        r.u16()?; // OS signature
        r.asciiz()?; // serial number
        r.asciiz()?; // power-up program
        let state = r.u8()?;
        let name = r.asciiz()?;
        r.u16()?; // program signature
        r.take(8)?; // compile time
        let result = r.asciiz()?;
        Ok(Program { name, state, result })
    }

    /// Writes a file, such as `CPU:prog.CR6`.
    pub async fn send_file(&mut self, name: &str, data: &[u8]) -> Result<()> {
        let tran = self.next_transaction();
        let mut offset = 0;
        loop {
            let chunk = &data[offset..(offset + FILE_SWATH as usize).min(data.len())];
            let last = offset + chunk.len() == data.len();
            let body = [
                &self.security()[..],
                name.as_bytes(),
                &[0, 0, last as u8],
                &(offset as u32).to_be_bytes(),
                chunk,
            ]
            .concat();
            let response = self.call(0x1C, tran, &body).await?;
            let code = *response.first().ok_or_else(|| anyhow!("empty file send response"))?;
            ensure!(code == 0, "logger refused {name} at byte {offset} (code {code})");
            offset += chunk.len();
            if last {
                return Ok(());
            }
        }
    }

    /// Reads a whole file, such as `.TDF`.
    ///
    /// The logger remembers transfers from earlier connections and refuses (code 9) a
    /// new one under a transaction number it saw before, so that is retried under the
    /// next numbers.
    pub async fn receive_file(&mut self, name: &str) -> Result<Vec<u8>> {
        for _ in 0..3 {
            if let Some(data) = self.try_receive_file(name).await? {
                return Ok(data);
            }
        }
        bail!("logger refused to start sending {name} (code 9)")
    }

    /// One attempt of [`Self::receive_file`]; `None` when refused at the start.
    async fn try_receive_file(&mut self, name: &str) -> Result<Option<Vec<u8>>> {
        let tran = self.next_transaction();
        let mut data = Vec::new();
        loop {
            let body = [
                &self.security()[..],
                name.as_bytes(),
                &[0, 0],
                &(data.len() as u32).to_be_bytes(),
                &FILE_SWATH.to_be_bytes(),
            ]
            .concat();
            let response = self.call(0x1D, tran, &body).await?;
            let mut r = Reader::new(&response);
            let code = r.u8()?;
            if code == 9 {
                // At the start: a stale transaction number. Later: asked past the end
                // of a file that filled the last fragment exactly.
                return Ok((!data.is_empty()).then_some(data));
            }
            ensure!(code == 0, "logger refused to send {name} (code {code})");
            r.u32()?;
            let chunk = &response[r.at..];
            data.extend_from_slice(chunk);
            if chunk.len() < FILE_SWATH as usize {
                return Ok(Some(data));
            }
        }
    }

    /// Runs a file command; returns how long to wait before talking to the logger.
    ///
    /// Commands used: 1 compiles and runs a program and marks it to run at power-up;
    /// 4 deletes a file.
    pub async fn control(&mut self, name: &str, command: u8) -> Result<Duration> {
        let body = [&self.security()[..], name.as_bytes(), &[0, command, 0]].concat();
        let tran = self.next_transaction();
        let response = self.call(0x1E, tran, &body).await?;
        let mut r = Reader::new(&response);
        let code = r.u8()?;
        ensure!(code == 0, "file command {command} on {name} refused (code {code})");
        Ok(Duration::from_secs(r.u16().unwrap_or(0) as u64))
    }

    /// Reads every DevConfig setting, in id order (several requests when the logger
    /// says there are more).
    pub async fn settings(&mut self) -> Result<Vec<Setting>> {
        let mut settings: Vec<Setting> = Vec::new();
        loop {
            let mut body = self.security().to_vec();
            if let Some(last) = settings.last() {
                body.extend_from_slice(&(last.id + 1).to_be_bytes());
            }
            let tran = self.next_transaction();
            let response = self.call_in(PAKCTRL, 0x0F, tran, &body).await?;
            let (more, page) = parse_settings(&response)?;
            let grew = !page.is_empty();
            settings.extend(page);
            if !more || !grew {
                return Ok(settings);
            }
        }
    }

    /// Stages new values of DevConfig settings; they take effect after
    /// [`Self::commit_settings`]. Fails unless the logger accepts every one.
    pub async fn set_settings(&mut self, values: &[(u16, Vec<u8>)]) -> Result<()> {
        let mut body = self.security().to_vec();
        for (id, value) in values {
            body.extend_from_slice(&id.to_be_bytes());
            body.extend_from_slice(&(value.len() as u16).to_be_bytes());
            body.extend_from_slice(value);
        }
        let tran = self.next_transaction();
        let response = self.call_in(PAKCTRL, 0x10, tran, &body).await?;
        let mut r = Reader::new(&response);
        let outcome = r.u8()?;
        ensure!(outcome == 1, "settings refused (outcome {outcome})");
        while !r.done() {
            let (id, code) = (r.u16()?, r.u8()?);
            ensure!(code == 1, "setting {id} refused (code {code}: 2 unknown, 3 malformed, 4 read-only)");
        }
        Ok(())
    }

    /// Ends a DevConfig session: `commit` saves the staged settings and restarts the
    /// logger (its program restarts too); otherwise they are dropped.
    pub async fn commit_settings(&mut self, commit: bool) -> Result<()> {
        let body = [&self.security()[..], &[if commit { 1 } else { 2 }]].concat();
        let tran = self.next_transaction();
        let response = self.call_in(PAKCTRL, 0x13, tran, &body).await?;
        let outcome = *response.first().ok_or_else(|| anyhow!("empty DevConfig control response"))?;
        ensure!(outcome == 1, "DevConfig control refused (outcome {outcome})");
        Ok(())
    }

    /// Table definitions of the running program.
    pub async fn tables(&mut self) -> Result<Vec<Table>> {
        parse_tables(&self.receive_file(".TDF").await?)
    }

    /// Collects records of `table`: `count` newest when `from` is `None`, otherwise
    /// from record number `from` on (as many as fit in one response). Also returns
    /// whether the logger has more.
    pub async fn collect(&mut self, table: &Table, from: Option<u32>, count: u32) -> Result<(Vec<Record>, bool)> {
        ensure!(table.collectable, "table {} is not IEEE4 with timestamps", table.name);
        let (mode, p1) = match from {
            Some(first) => (4, first),
            None => (5, count),
        };
        let body = [
            &self.security()[..],
            &[mode],
            &table.number.to_be_bytes(),
            &table.signature.to_be_bytes(),
            &p1.to_be_bytes(),
            &0u16.to_be_bytes(),
        ]
        .concat();
        let tran = self.next_transaction();
        let response = self.call(0x09, tran, &body).await?;
        decode_records(&response, table)
    }
}

/// One DevConfig setting as the logger reports it.
#[derive(Debug, Clone, PartialEq)]
pub struct Setting {
    pub id: u16,
    pub read_only: bool,
    /// Only part of the value came (it needs fragment reads, which are not implemented).
    pub large: bool,
    pub value: Vec<u8>,
}

/// Parses a DevConfig Get Settings response: whether more settings follow, and the
/// settings in it.
fn parse_settings(response: &[u8]) -> Result<(bool, Vec<Setting>)> {
    let mut r = Reader::new(response);
    let outcome = r.u8()?;
    ensure!(outcome == 1, "settings read refused (outcome {outcome})");
    r.u16()?; // device type
    r.u8()?; // major version
    r.u8()?; // minor version
    let more = r.u8()? != 0;
    let mut settings = Vec::new();
    while !r.done() {
        let id = r.u16()?;
        let flags = r.u16()?;
        let value = r.take((flags & 0x3FFF) as usize)?.to_vec();
        settings.push(Setting { id, read_only: flags & 0x4000 != 0, large: flags & 0x8000 != 0, value });
    }
    Ok((more, settings))
}

/// Decodes a collect response for `table`.
fn decode_records(response: &[u8], table: &Table) -> Result<(Vec<Record>, bool)> {
    let mut r = Reader::new(response);
    match r.u8()? {
        0 => {}
        7 => bail!("table {} changed on the logger", table.name),
        code => bail!("collect from {} refused (code {code})", table.name),
    }
    let mut records = Vec::new();
    if r.done() {
        return Ok((records, false));
    }
    let number = r.u16()?;
    ensure!(number == table.number, "response for table {number}, not {}", table.number);
    let first = r.u32()?;
    let count = r.u16()?;
    ensure!(count & 0x8000 == 0, "partial record in {}", table.name);
    for k in 0..count as u32 {
        let time_ns = r.nsec()?;
        let values = (0..table.width).map(|_| r.f32().map(f64::from)).collect::<Result<_>>()?;
        records.push(Record { number: first.wrapping_add(k), time_ns, values });
    }
    let more = !r.done() && r.u8()? != 0;
    Ok((records, more))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The TDF of the generated program for one VWIRE 305, read from a CR6.
    const TDF: &[u8] = include_bytes!("../testdata/cr6_vwire.tdf");

    #[test]
    fn framed_packets_round_trip_with_zero_signature() {
        let packet = [&header(1, BMP5)[..], &[0x17, 0xBD, 0xBC, 0x00]].concat();
        let wire = frame(&packet);
        assert_eq!((wire[0], *wire.last().unwrap()), (0xBD, 0xBD));
        assert!(!wire[1..wire.len() - 1].contains(&0xBD));
        assert_eq!(unframe(&wire[1..wire.len() - 1]).unwrap(), packet);
        let mut corrupt = wire[1..wire.len() - 1].to_vec();
        corrupt[9] ^= 1;
        assert!(unframe(&corrupt).is_none());
    }

    #[test]
    fn parses_devconfig_settings() {
        // Outcome 1, device type, version 1.2, more; setting 5 (read-only, 4 bytes), setting 7 (2 bytes).
        let body = [1, 0, 30, 1, 2, 1, 0, 5, 0x40, 4, 192, 168, 1, 13, 0, 7, 0, 2, 0xAB, 0xCD];
        let (more, settings) = parse_settings(&body).unwrap();
        assert!(more);
        assert_eq!(settings.len(), 2);
        assert_eq!((settings[0].id, settings[0].read_only, settings[0].value.as_slice()), (5, true, &[192, 168, 1, 13][..]));
        assert_eq!((settings[1].id, settings[1].read_only, settings[1].value.as_slice()), (7, false, &[0xAB, 0xCD][..]));
        assert!(parse_settings(&[2]).is_err());
    }

    #[test]
    fn header_addresses_the_logger_from_us() {
        assert_eq!(header(1, BMP5), [0xA0, 0x01, 0x1F, 0xFC, 0x10, 0x01, 0x0F, 0xFC]);
    }

    #[test]
    fn table_definitions_match_the_logger() {
        let tables = parse_tables(TDF).unwrap();
        let names: Vec<&str> = tables.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, ["Status", "CPIStatus", "Dyn", "Temp", "DataTableInfo", "Public"]);
        let dyn_table = &tables[2];
        // Number and signature as the CR6 accepted them in a collect request.
        assert_eq!((dyn_table.number, dyn_table.signature), (3, 0x4add));
        assert_eq!((dyn_table.width, dyn_table.capacity), (8, 786_175));
        assert!(dyn_table.collectable);
        assert_eq!(tables[3].signature, 0x7f38);
        assert!(!tables[0].collectable && !tables[5].collectable);
    }

    #[test]
    fn collect_responses_decode_records() {
        let table = parse_tables(TDF).unwrap().remove(3);
        let mut response = vec![0, 0, 4];
        response.extend(1234u32.to_be_bytes());
        response.extend(2u16.to_be_bytes());
        for (k, secs) in [(0u32, 1_100_000_000i32), (1, 1_100_000_001)] {
            response.extend(secs.to_be_bytes());
            response.extend(500_000_000i32.to_be_bytes());
            for v in 0..8 {
                response.extend((k as f32 * 10.0 + v as f32).to_be_bytes());
            }
        }
        response.push(1);
        let (records, more) = decode_records(&response, &table).unwrap();
        assert!(more);
        assert_eq!(records.len(), 2);
        assert_eq!(records[1].number, 1235);
        assert_eq!(records[0].time_ns, (1_100_000_000 + NSEC_EPOCH_UNIX_S) * 1_000_000_000 + 500_000_000);
        assert_eq!(records[1].values[3], 13.0);
        assert!(decode_records(&[7], &table).unwrap_err().to_string().contains("changed"));
        assert_eq!(decode_records(&[0], &table).unwrap(), (vec![], false));
    }
}
