//! The `vwire` binary: records vibrating-wire gauges read by a Campbell CR6 with
//! GRANITE VWIRE 305 modules, into the same JetStream subjects a LabJack uses.
//!
//! Everything downstream (archiver, exporter, webapp) treats it like any other device.
//! A run, with the settings in [`VwireRun`]:
//!
//! 1. Connects to the CR6 over PakBus/TCP and makes sure it runs the program written by
//!    [`crbasic::program`] for these settings; when the running program's name differs
//!    it uploads, compiles and starts the new one (the old avena program is deleted).
//! 2. Sets the CR6 clock to this host's clock when they differ by more than
//!    [`CLOCK_TOLERANCE_NS`], then checks every [`CLOCK_CHECK_EVERY`].
//! 3. Collects table `Dyn` (gauge frequencies, Hz) and `Temp` (thermistors, degrees C)
//!    and publishes every enabled channel, with the CR6's record times. Message
//!    sequences count up by one per message, as the streamer's do.
//!
//! After a restart it continues after the newest sample in JetStream, so records the
//! CR6 buffered meanwhile (about two hours at 100 Hz) are published, not lost, and the
//! sequence continues too.
//!
//! # Environment
//!
//! The NATS and KV variables of the `service` and `config` modules, and
//! `CR6_SECURITY_CODE` (default 0).

use std::time::Duration;

use anyhow::{Context, Result, anyhow};

mod calibration;
mod config;
mod crbasic;
mod nats_config;
// Each binary uses a different part of the PakBus client.
#[allow(dead_code)]
mod pakbus;
mod service;
mod subjects;
mod view;
mod sample_data_generated {
    #![allow(dead_code, unused_imports)]
    include!("data_generated.rs");
}

use config::{DeviceConfig, TEMPERATURE_CHANNEL_OFFSET, VwireSettings, env_nonempty};
use pakbus::{Logger, Record, Table};
use service::{Nats, Publisher};
use subjects::Source;

/// Largest clock difference left alone.
const CLOCK_TOLERANCE_NS: i64 = 50_000_000;
/// Time between clock checks.
const CLOCK_CHECK_EVERY: Duration = Duration::from_secs(600);
/// Time between collections when the CR6 has nothing new.
const POLL_EVERY: Duration = Duration::from_millis(250);
/// Most records gathered before publishing, so a backlog goes out in pieces.
const MAX_BATCH_RECORDS: usize = 2000;
/// Longest wait for a new program to compile and start.
const COMPILE_TIMEOUT: Duration = Duration::from_secs(60);

/// What a vibrating-wire run depends on; a change restarts it.
#[derive(Debug, Clone, PartialEq)]
struct VwireRun {
    on: bool,
    settings: Option<VwireSettings>,
    rate_hz: f64,
    channels: Vec<u8>,
    source: Source,
    stream: String,
}

impl VwireRun {
    fn from_config(c: &DeviceConfig) -> Self {
        let s = &c.sensor_settings;
        Self {
            on: s.labjack_on_off,
            settings: s.vwire.clone(),
            rate_hz: s.scan_rate_hz,
            channels: s.channels_enabled.clone(),
            source: c.source(),
            stream: c.nats_stream.clone(),
        }
    }
}

/// One collected table and the channels published from it.
struct Feed {
    table: Table,
    publisher: Publisher,
    /// Next record number to collect.
    next: u32,
    /// Time of the newest sample published; records up to it are dropped.
    last_ns: i64,
    /// Sequence of the next message.
    sequence: u64,
}

impl Feed {
    /// Opens the publisher for `channels` (`(channel, column)`) and finds where to
    /// continue: after the newest sample in JetStream, or at the CR6's newest record
    /// when JetStream has none.
    async fn open(nats: &Nats, run: &VwireRun, logger: &mut Logger, table: Table, channels: Vec<(u8, usize)>, rate_hz: f64) -> Result<Self> {
        let publisher = Publisher::open(nats, &run.stream, &run.source, &channels, table.width, rate_hz).await?;
        let newest = logger.collect(&table, None, 1).await?.0.pop();
        let published = Publisher::last_published(nats, &run.stream, &run.source, channels[0].0).await;
        let (last_ns, sequence) = published.map_or((i64::MIN, 0), |(time_ns, sequence)| (time_ns as i64, sequence + 1));
        let next = newest.map_or(0, |newest| resume_record(&newest, last_ns, publisher.interval_ns() as i64));
        println!("[vwire] {}: continuing at record {next}", table.name);
        Ok(Self { table, publisher, next, last_ns, sequence })
    }

    /// Publishes everything new on the CR6; returns the number of records published.
    async fn drain(&mut self, logger: &mut Logger) -> Result<usize> {
        let mut records: Vec<Record> = Vec::new();
        loop {
            let (batch, more) = logger.collect(&self.table, Some(self.next), 0).await?;
            let Some(last) = batch.last() else { break };
            self.next = last.number + 1;
            records.extend(batch.into_iter().filter(|r| r.time_ns > self.last_ns));
            if !more || records.len() >= MAX_BATCH_RECORDS {
                break;
            }
        }
        let interval = self.publisher.interval_ns() as i64;
        let count = records.len();
        for run in runs(&records, interval) {
            let rows: Vec<f64> = run.iter().flat_map(|r| r.values.iter().copied()).collect();
            self.publisher.publish(run[0].time_ns as u64, self.sequence, &rows).await;
            self.sequence += 1;
            self.last_ns = run[run.len() - 1].time_ns;
        }
        Ok(count)
    }
}

/// First record to collect so that nothing after `last_ns` is missed: counted back
/// from the newest record at one record per interval, with a margin of 1 % plus 100
/// records for skipped scans. Records already published are dropped by time, so the
/// margin costs only a little transfer, and a table that started over (a new program)
/// simply yields record 0.
fn resume_record(newest: &Record, last_ns: i64, interval_ns: i64) -> u32 {
    if last_ns == i64::MIN {
        return newest.number;
    }
    let behind = (newest.time_ns - last_ns).max(0) / interval_ns.max(1);
    let back = behind + behind / 100 + 100;
    newest.number.saturating_sub(back.min(u32::MAX as i64) as u32)
}

/// Splits records into runs of consecutive record numbers spaced `interval_ns` apart
/// (within a millisecond), so each run can be one message with a fixed interval.
fn runs(records: &[Record], interval_ns: i64) -> impl Iterator<Item = &[Record]> {
    records.chunk_by(move |a, b| b.number == a.number + 1 && (b.time_ns - a.time_ns - interval_ns).abs() < 1_000_000)
}

/// Makes the CR6 run `file` with `text`; returns the (possibly new) connection.
async fn ensure_program(mut logger: Logger, host: &str, security: u16, file: &str, text: &str) -> Result<Logger> {
    let running = logger.program().await?;
    if running.running() && running.name == file {
        return Ok(logger);
    }
    println!("[vwire] CR6 runs '{}'; installing {file}", running.name);
    logger.send_file(file, text.as_bytes()).await?;
    let hold = logger.control(file, 1).await?;
    drop(logger);
    let deadline = tokio::time::Instant::now() + COMPILE_TIMEOUT;
    tokio::time::sleep(hold + Duration::from_secs(1)).await;
    loop {
        if let Ok(mut logger) = Logger::connect(host, security).await {
            let now = logger.program().await?;
            if now.name == file && now.running() {
                println!("[vwire] {file} compiled and running");
                if running.name.starts_with("CPU:avena_")
                    && running.name != file
                    && let Err(err) = logger.control(&running.name, 4).await
                {
                    eprintln!("[vwire] Cannot delete {}: {err:#}", running.name);
                }
                return Ok(logger);
            }
            if now.name == file && now.state != 0 && !now.result.is_empty() && !now.running() {
                return Err(anyhow!("{file} does not run: {}", now.result.trim()));
            }
        }
        if tokio::time::Instant::now() > deadline {
            return Err(anyhow!("{file} did not start within {} s", COMPILE_TIMEOUT.as_secs()));
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// Sets the CR6 clock to this host's when they differ by more than the tolerance.
async fn sync_clock(logger: &mut Logger) -> Result<()> {
    let before = service::unix_now_ns() as i64;
    let logger_ns = logger.clock(0).await?;
    let after = service::unix_now_ns() as i64;
    let offset = before + (after - before) / 2 - logger_ns;
    if offset.abs() > CLOCK_TOLERANCE_NS {
        logger.clock(offset).await?;
        println!("[vwire] Moved the CR6 clock by {:+.3} s", offset as f64 / 1e9);
    }
    Ok(())
}

/// Records from the CR6 with one set of run settings until an error.
async fn acquire(nats: Nats, run: VwireRun) -> Result<()> {
    if !run.on {
        println!("[vwire] Recording is off");
        return std::future::pending().await;
    }
    let settings = run.settings.as_ref().context("config has no vwire settings")?;
    let (file, text) = crbasic::program(settings, run.rate_hz, &run.channels)?;
    let security = env_nonempty("CR6_SECURITY_CODE").map(|v| v.parse()).transpose()?.unwrap_or(0);
    let logger = Logger::connect(&settings.logger, security).await?;
    println!("[vwire] Connected to the CR6 at {} (PakBus address {})", settings.logger, logger.address());
    let mut logger = ensure_program(logger, &settings.logger, security, &file, &text).await?;
    sync_clock(&mut logger).await?;

    let tables = logger.tables().await?;
    let table = |name: &str| tables.iter().find(|t| t.name == name).cloned().ok_or_else(|| anyhow!("CR6 has no table {name}"));
    let gauges = settings.gauge_channels().count();
    let mut feeds = Vec::new();
    let dynamic: Vec<(u8, usize)> = run.channels.iter().filter(|&&ch| (ch as usize) < gauges).map(|&ch| (ch, ch as usize)).collect();
    if !dynamic.is_empty() {
        feeds.push(Feed::open(&nats, &run, &mut logger, table(crbasic::DYNAMIC_TABLE)?, dynamic, run.rate_hz).await?);
    }
    let temperatures: Vec<(u8, usize)> = run
        .channels
        .iter()
        .filter_map(|&ch| ch.checked_sub(TEMPERATURE_CHANNEL_OFFSET).filter(|&g| (g as usize) < gauges).map(|g| (ch, g as usize)))
        .collect();
    if !temperatures.is_empty() {
        feeds.push(Feed::open(&nats, &run, &mut logger, table(crbasic::TEMPERATURE_TABLE)?, temperatures, crbasic::TEMPERATURE_RATE_HZ).await?);
    }
    if feeds.is_empty() {
        return Err(anyhow!("no gauge or thermistor of the modules is enabled"));
    }

    let mut clock_check = tokio::time::interval(CLOCK_CHECK_EVERY);
    clock_check.tick().await;
    loop {
        let mut published = 0;
        for feed in &mut feeds {
            published += feed.drain(&mut logger).await?;
        }
        if published == 0 {
            tokio::select! {
                _ = tokio::time::sleep(POLL_EVERY) => {}
                _ = clock_check.tick() => sync_clock(&mut logger).await?,
            }
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    service::run("vwire", VwireRun::from_config, acquire).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(number: u32, time_ms: i64) -> Record {
        Record { number, time_ns: time_ms * 1_000_000, values: vec![number as f64] }
    }

    #[test]
    fn resumes_before_the_first_unpublished_record() {
        let newest = record(10_000, 100_000);
        // 1 s behind at 100 Hz: 100 records, plus the margin.
        assert_eq!(resume_record(&newest, 99_000 * 1_000_000, 10_000_000), 10_000 - 201);
        assert_eq!(resume_record(&newest, i64::MIN, 10_000_000), 10_000);
        assert_eq!(resume_record(&record(50, 100_000), 0, 10_000_000), 0);
        assert_eq!(resume_record(&newest, 200_000 * 1_000_000, 10_000_000), 10_000 - 100);
    }

    #[test]
    fn runs_split_at_gaps_in_numbers_and_time() {
        let records = [record(1, 0), record(2, 10), record(3, 20), record(5, 40), record(6, 50), record(7, 70), record(0, 80)];
        let lengths: Vec<usize> = runs(&records, 10_000_000).map(<[Record]>::len).collect();
        assert_eq!(lengths, [3, 2, 1, 1]);
        assert_eq!(runs(&[], 10_000_000).count(), 0);
    }

    #[test]
    fn calibration_edits_do_not_restart_a_run() {
        let doc = r#"{"labjack_name": "VW", "asset_number": 3001, "source_type": "vwire",
            "nats_subject": "avenars", "nats_stream": "vwire", "rotate_secs": 300,
            "sensor_settings": {"scan_rate_hz": 100, "channels_enabled": [0, 100],
            "labjack_on_off": true, "vwire": {"logger": "cr6", "modules": [20]}}}"#;
        let base = DeviceConfig::parse(doc.as_bytes()).unwrap();
        let mut edited = base.clone();
        edited.sensor_settings.calibrations.insert("0".into(), Default::default());
        assert_eq!(VwireRun::from_config(&base), VwireRun::from_config(&edited));
        edited.sensor_settings.vwire.as_mut().unwrap().sweeps.insert("0".into(), [800.0, 1600.0]);
        assert_ne!(VwireRun::from_config(&base), VwireRun::from_config(&edited));
    }
}
