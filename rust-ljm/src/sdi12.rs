//! The `sdi12` binary: records SDI-12 sensors (METER TEROS 11/12 soil moisture probes)
//! into the same JetStream subjects a LabJack uses.
//!
//! The sensors hang on one SDI-12 bus driven by an Arduino running the
//! `sdi12-arduino` sketch, which bridges USB serial (115200 baud) to the bus: a line
//! written to it is sent as an SDI-12 command, the sensor's reply comes back as a line,
//! and `[Timeout: no SDI-12 response]` when there is none. Everything downstream
//! (archiver, exporter, webapp) treats the device like any other.
//!
//! A run, with the settings in [`Sdi12Run`]:
//!
//! 1. Opens the bridge and identifies each sensor (`aI!`), for the log.
//! 2. Every `1 / scan_rate_hz` seconds, on multiples of that period since the epoch,
//!    measures each sensor (`aM!`, wait the time it asks for, then `aD0!`, `aD1!`, ...
//!    until it has given as many values as it announced) and publishes one row: value
//!    `k` of sensor `s` is channel `3 * s + k` (see [`config::Sdi12Settings`]). A
//!    sensor that does not answer gives NaN for that period; the others are still
//!    published. Each command is tried [`ATTEMPTS`] times.
//!
//! The rate is at most 1 Hz; TEROS sensors are normally read every minute
//! (`scan_rate_hz` 0.016667).
//!
//! # Environment
//!
//! The NATS and KV variables of the `service` and `config` modules.

use std::io::{Read, Write};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow};

mod calibration;
mod config;
mod nats_config;
mod service;
mod subjects;
mod view;
mod sample_data_generated {
    #![allow(dead_code, unused_imports)]
    include!("data_generated.rs");
}

use config::{DeviceConfig, SDI12_VALUES_PER_SENSOR, Sdi12Settings};
use service::{Nats, Publisher};
use subjects::Source;

/// Baud rate of the bridge's USB serial port.
const BAUD: u32 = 115_200;
/// Longest wait for a reply line to a command (the bridge reports a timeout after 100 ms).
const REPLY_WAIT: Duration = Duration::from_millis(1500);
/// Tries per command.
const ATTEMPTS: usize = 3;
/// Highest rate: a measurement of several sensors takes most of a second.
const MAX_RATE_HZ: f64 = 1.0;
/// Time the bridge needs after the port opens (an Arduino may restart).
const SETTLE: Duration = Duration::from_secs(2);

/// What an SDI-12 run depends on; a change restarts it.
#[derive(Debug, Clone, PartialEq)]
struct Sdi12Run {
    on: bool,
    settings: Option<Sdi12Settings>,
    rate_hz: f64,
    channels: Vec<u8>,
    source: Source,
    stream: String,
}

impl Sdi12Run {
    fn from_config(c: &DeviceConfig) -> Self {
        let s = &c.sensor_settings;
        Self {
            on: s.labjack_on_off,
            settings: s.sdi12.clone(),
            rate_hz: s.scan_rate_hz,
            channels: s.channels_enabled.clone(),
            source: c.source(),
            stream: c.nats_stream.clone(),
        }
    }
}

/// The Arduino SDI-12 bridge on a serial port.
struct Bridge {
    port: Box<dyn serialport::SerialPort>,
    /// Bytes read but not yet returned as a line.
    pending: Vec<u8>,
}

impl Bridge {
    fn open(path: &str) -> Result<Self> {
        let port = serialport::new(path, BAUD)
            .timeout(Duration::from_millis(50))
            .open()
            .with_context(|| format!("cannot open the SDI-12 bridge at {path}"))?;
        std::thread::sleep(SETTLE);
        port.clear(serialport::ClearBuffer::All)?;
        Ok(Self { port, pending: Vec::new() })
    }

    /// Next non-empty line, without its line ending; `None` when none arrives by `deadline`.
    fn read_line(&mut self, deadline: Instant) -> Result<Option<String>> {
        let mut buf = [0u8; 256];
        loop {
            while let Some(end) = self.pending.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = self.pending.drain(..=end).collect();
                let line = String::from_utf8_lossy(&line).trim().to_string();
                if !line.is_empty() {
                    return Ok(Some(line));
                }
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            match self.port.read(&mut buf) {
                Ok(n) => self.pending.extend_from_slice(&buf[..n]),
                Err(err) if err.kind() == std::io::ErrorKind::TimedOut => {}
                Err(err) => return Err(err).context("SDI-12 bridge read failed"),
            }
        }
    }

    /// Sends one SDI-12 command and returns the reply line.
    fn command(&mut self, command: &str) -> Result<String> {
        let mut last = anyhow!("no attempt");
        for _ in 0..ATTEMPTS {
            self.pending.clear();
            self.port.clear(serialport::ClearBuffer::Input)?;
            self.port.write_all(format!("{command}\n").as_bytes())?;
            self.port.flush()?;
            match self.read_line(Instant::now() + REPLY_WAIT)? {
                Some(line) if line.starts_with("[Timeout") => last = anyhow!("{command}: no response"),
                Some(line) => return Ok(line),
                None => last = anyhow!("{command}: the bridge did not answer"),
            }
        }
        Err(last)
    }

    /// Takes one measurement of the sensor at `address` and returns its values.
    fn measure(&mut self, address: &str) -> Result<Vec<f64>> {
        let reply = self.command(&format!("{address}M!"))?;
        let (wait, count) = parse_measure_reply(&reply, address)?;
        if wait > 0 {
            // The sensor sends a service request (its address) when it is done early.
            self.read_line(Instant::now() + Duration::from_secs(wait) + REPLY_WAIT)?;
        }
        let mut values = Vec::with_capacity(count);
        for data in 0..10 {
            if values.len() >= count {
                break;
            }
            let reply = self.command(&format!("{address}D{data}!"))?;
            let more = parse_data_reply(&reply, address)?;
            if more.is_empty() {
                break;
            }
            values.extend(more);
        }
        if values.len() < count {
            return Err(anyhow!("sensor {address} gave {} of {count} values", values.len()));
        }
        Ok(values)
    }

    /// One row: [`SDI12_VALUES_PER_SENSOR`] values per sensor, NaN where a sensor failed.
    fn read_row(&mut self, sensors: &[String]) -> Vec<f64> {
        let per = SDI12_VALUES_PER_SENSOR as usize;
        let mut row = vec![f64::NAN; sensors.len() * per];
        for (s, address) in sensors.iter().enumerate() {
            match self.measure(address) {
                Ok(values) => {
                    for (k, value) in values.into_iter().take(per).enumerate() {
                        row[s * per + k] = value;
                    }
                }
                Err(err) => eprintln!("[sdi12] sensor {address}: {err:#}"),
            }
        }
        row
    }
}

/// Parses the reply to `aM!`, `atttn`: seconds until the data is ready and the number
/// of values.
fn parse_measure_reply(reply: &str, address: &str) -> Result<(u64, usize)> {
    let body = reply
        .strip_prefix(address)
        .filter(|b| b.len() >= 4 && b.bytes().all(|c| c.is_ascii_digit()))
        .ok_or_else(|| anyhow!("unexpected reply to {address}M!: {reply:?}"))?;
    Ok((body[..3].parse()?, body[3..].parse()?))
}

/// Parses the reply to `aDn!`: the values after the address, each starting with its sign.
fn parse_data_reply(reply: &str, address: &str) -> Result<Vec<f64>> {
    let body = reply
        .strip_prefix(address)
        .ok_or_else(|| anyhow!("unexpected data reply from sensor {address}: {reply:?}"))?;
    let mut values = Vec::new();
    let mut start = None;
    for (i, c) in body.char_indices() {
        if c == '+' || c == '-' {
            if let Some(s) = start {
                values.push(body[s..i].parse::<f64>()?);
            }
            start = Some(i);
        }
    }
    if let Some(s) = start {
        values.push(body[s..].parse::<f64>()?);
    }
    Ok(values)
}

/// Start of the next period of `period_ns` after `now_ns`, on multiples since the epoch.
fn next_tick(now_ns: u64, period_ns: u64) -> u64 {
    (now_ns / period_ns + 1) * period_ns
}

fn now_ns() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos() as u64)
}

/// Records the sensors with one set of run settings until an error.
async fn acquire(nats: Nats, run: Sdi12Run) -> Result<()> {
    if !run.on {
        println!("[sdi12] Recording is off");
        return std::future::pending().await;
    }
    let settings = run.settings.clone().context("config has no sdi12 settings")?;
    if settings.sensors.is_empty() {
        return Err(anyhow!("sdi12.sensors is empty"));
    }
    if !(run.rate_hz > 0.0 && run.rate_hz <= MAX_RATE_HZ) {
        return Err(anyhow!("scan rate {} Hz is outside 0 to {MAX_RATE_HZ} Hz", run.rate_hz));
    }
    let stride = settings.sensors.len() * SDI12_VALUES_PER_SENSOR as usize;
    if let Some(ch) = run.channels.iter().find(|&&ch| ch as usize >= stride) {
        return Err(anyhow!("channel {ch} has no sensor ({} sensors give channels 0-{})", settings.sensors.len(), stride - 1));
    }
    let channels: Vec<(u8, usize)> = run.channels.iter().map(|&ch| (ch, ch as usize)).collect();
    let mut publisher = Publisher::open(&nats, &run.stream, &run.source, &channels, stride, run.rate_hz).await?;
    let mut sequence = match channels.first() {
        Some(&(ch, _)) => Publisher::last_published(&nats, &run.stream, &run.source, ch).await.map_or(0, |(_, s)| s + 1),
        None => return Err(anyhow!("no channel is enabled")),
    };

    let port = settings.port.clone();
    let sensors = settings.sensors.clone();
    let mut bridge = tokio::task::spawn_blocking(move || -> Result<Bridge> {
        let mut bridge = Bridge::open(&port)?;
        for address in &sensors {
            match bridge.command(&format!("{address}I!")) {
                Ok(id) => println!("[sdi12] sensor {address}: {id}"),
                Err(err) => eprintln!("[sdi12] sensor {address} did not identify: {err:#}"),
            }
        }
        Ok(bridge)
    })
    .await??;
    println!("[sdi12] Reading {} sensor(s) on {} every {:.1} s", settings.sensors.len(), settings.port, 1.0 / run.rate_hz);

    let period_ns = publisher.interval_ns();
    loop {
        let tick = next_tick(now_ns(), period_ns);
        tokio::time::sleep(Duration::from_nanos(tick.saturating_sub(now_ns()))).await;
        let sensors = settings.sensors.clone();
        let (returned, row) = tokio::task::spawn_blocking(move || {
            let row = bridge.read_row(&sensors);
            (bridge, row)
        })
        .await?;
        bridge = returned;
        if row.iter().all(|v| v.is_nan()) {
            return Err(anyhow!("no sensor answered"));
        }
        publisher.publish(tick, sequence, &row).await;
        sequence += 1;
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    service::run("sdi12", Sdi12Run::from_config, acquire).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_measure_replies() {
        assert_eq!(parse_measure_reply("00013", "0").unwrap(), (1, 3));
        // As TEROS 11 on I-65 North answered: data after 1 s, 2 values.
        assert_eq!(parse_measure_reply("00012", "0").unwrap(), (1, 2));
        assert_eq!(parse_measure_reply("10022", "1").unwrap(), (2, 2));
        assert!(parse_measure_reply("[Timeout: no SDI-12 response]", "0").is_err());
        assert!(parse_measure_reply("1", "1").is_err());
    }

    #[test]
    fn parses_data_replies() {
        // TEROS 11 (as read on I-65 North) and TEROS 12.
        assert_eq!(parse_data_reply("0+1815.78+26.7", "0").unwrap(), [1815.78, 26.7]);
        assert_eq!(parse_data_reply("1+2016.25-3.4+125", "1").unwrap(), [2016.25, -3.4, 125.0]);
        assert!(parse_data_reply("0", "0").unwrap().is_empty());
        assert!(parse_data_reply("x+1", "0").is_err());
    }

    #[test]
    fn ticks_land_on_period_multiples() {
        let minute = 60_000_000_000;
        assert_eq!(next_tick(0, minute), minute);
        assert_eq!(next_tick(minute - 1, minute), minute);
        assert_eq!(next_tick(minute, minute), 2 * minute);
    }
}
