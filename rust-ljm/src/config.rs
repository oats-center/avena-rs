//! The device config document and the feed that keeps every service on its latest value.
//!
//! Each device (a LabJack or a CR6 with vibrating-wire gauges) has one JSON document in
//! the KV bucket `CFG_BUCKET` under `CFG_KEY`, written by the webapp (see
//! `docs/src/reference/kv-config.md`). [`DeviceConfig`] is its shape; every service
//! reads the parts it needs from it. [`feed`] loads it, mirrors it from central NATS
//! when that is configured, and watches it, so a service sees one
//! `watch::Receiver<DeviceConfig>` and nothing of KV.
//!
//! # Environment
//!
//! * `CFG_BUCKET`, `CFG_KEY` - Local bucket and key. Defaults: `avenabox`,
//!   `unknown-site.macbook.unknown-source.config`.
//! * `CENTRAL_NATS_SERVERS` (or `CFG_NATS_SERVERS`) - Central servers to mirror the
//!   document from; mirroring is off when neither is set.
//! * `CENTRAL_NATS_CREDS_FILE` (default `NATS_CREDS_FILE`), `CENTRAL_CFG_BUCKET`
//!   (default `CFG_BUCKET`), `CENTRAL_CFG_KEY` (default `CFG_KEY`) and
//!   `CENTRAL_JS_DOMAIN` (or `CFG_JS_DOMAIN`).
//!
//! # Invariants
//!
//! * A central value is parsed before it is written locally, so an invalid central
//!   document never replaces the last working local one.
//! * The feed sends a value only when it differs from the current one.

// Each binary uses part of this shared module.
#![allow(dead_code)]

use std::collections::HashMap;
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use async_nats::jetstream::{self, kv};
use futures_util::StreamExt;
use serde::Deserialize;
use tokio::sync::watch;

use crate::calibration::CalibrationSpec;
use crate::nats_config;
use crate::subjects::Source;

/// One device's config document.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct DeviceConfig {
    /// Display name; the source token when `source_id` is empty.
    pub labjack_name: String,
    /// Asset number; names the archive directory `asset<NNN>`.
    pub asset_number: u32,
    #[serde(default)]
    pub site_id: Option<String>,
    #[serde(default)]
    pub box_id: Option<String>,
    /// `labjack` (or absent), `vwire` or `sdi12`.
    #[serde(default)]
    pub source_type: Option<String>,
    #[serde(default)]
    pub source_id: Option<String>,
    /// Subject root (`avenars`).
    pub nats_subject: String,
    /// JetStream stream that captures the live subjects.
    pub nats_stream: String,
    /// Archive file window, seconds.
    pub rotate_secs: u64,
    pub sensor_settings: SensorSettings,
}

/// `sensor_settings` of a device config.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct SensorSettings {
    /// LabJack: scans per LJM read. Older name `scan_rate`.
    #[serde(rename = "scans_per_read", alias = "scan_rate", default = "default_scans_per_read")]
    pub scans_per_read: i32,
    /// Samples per second per channel (LabJack scan rate, vibrating-wire dynamic
    /// rate). Older name `sampling_rate`.
    #[serde(rename = "scan_rate_hz", alias = "sampling_rate")]
    pub scan_rate_hz: f64,
    /// Channels to record, in scan order.
    pub channels_enabled: Vec<u8>,
    /// LabJack input gain: 1, 10, 100 or 1000.
    #[serde(default = "default_gain")]
    pub gains: i32,
    /// `false` stops acquisition.
    pub labjack_on_off: bool,
    /// Calibration per channel, keyed by channel number as a string.
    #[serde(default)]
    pub calibrations: HashMap<String, CalibrationSpec>,
    /// Present for a vibrating-wire device.
    #[serde(default)]
    pub vwire: Option<VwireSettings>,
    /// Present for an SDI-12 device.
    #[serde(default)]
    pub sdi12: Option<Sdi12Settings>,
}

fn default_scans_per_read() -> i32 {
    100
}

fn default_gain() -> i32 {
    1
}

/// Vibrating-wire settings: the CR6 and its VWIRE 305 modules.
///
/// Gauge channel `8 * m + k` is input `k + 1` of module `modules[m]`; its thermistor
/// is channel [`TEMPERATURE_CHANNEL_OFFSET`]` + 8 * m + k`.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct VwireSettings {
    /// CR6 address, `host` or `host:port` (PakBus/TCP, port 6785 by default).
    pub logger: String,
    /// CPI address of each VWIRE 305, in channel order.
    pub modules: Vec<u8>,
    /// Sweep range `[low, high]` in Hz per gauge channel; [`DEFAULT_SWEEP_HZ`] when absent.
    #[serde(default)]
    pub sweeps: HashMap<String, [f64; 2]>,
}

/// SDI-12 settings: the serial bridge (an Arduino running `sdi12-arduino`) and the
/// sensors on its bus.
///
/// Channel `3 * s + k` is value `k` of sensor `sensors[s]`: for a METER TEROS 11/12,
/// `k` 0 is the raw water content (counts), 1 the temperature (degrees C) and 2 the
/// bulk electrical conductivity (uS/cm, TEROS 12 only).
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Sdi12Settings {
    /// Serial device of the bridge, best a `/dev/serial/by-id/...` path.
    pub port: String,
    /// SDI-12 address of each sensor (`0`-`9`, `a`-`z`, `A`-`Z`), in channel order.
    pub sensors: Vec<String>,
}

/// Channels per SDI-12 sensor.
pub const SDI12_VALUES_PER_SENSOR: u8 = 3;

/// Gauge inputs per VWIRE 305.
pub const GAUGES_PER_MODULE: u8 = 8;
/// Added to a gauge channel to get its thermistor channel.
pub const TEMPERATURE_CHANNEL_OFFSET: u8 = 100;
/// Sweep range of a gauge without one, Hz (the VWIRE 305's full range).
pub const DEFAULT_SWEEP_HZ: [f64; 2] = [290.0, 6000.0];

impl DeviceConfig {
    /// Parses a stored document.
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        serde_json::from_slice(bytes).context("device config does not parse")
    }

    /// The identity fields, for building subjects.
    pub fn source(&self) -> Source {
        Source {
            root: self.nats_subject.clone(),
            asset: Some(self.asset_number),
            site_id: self.site_id.clone(),
            box_id: self.box_id.clone(),
            name: Some(self.labjack_name.clone()),
            source_id: self.source_id.clone(),
        }
    }

    /// Calibration of a channel; identity when it has none.
    pub fn calibration(&self, channel: u8) -> CalibrationSpec {
        self.sensor_settings
            .calibrations
            .get(&channel.to_string())
            .cloned()
            .unwrap_or_default()
    }
}

impl VwireSettings {
    /// Sweep range of a gauge channel.
    pub fn sweep(&self, channel: u8) -> [f64; 2] {
        self.sweeps
            .get(&channel.to_string())
            .copied()
            .unwrap_or(DEFAULT_SWEEP_HZ)
    }

    /// Gauge channels the modules provide, in order.
    pub fn gauge_channels(&self) -> impl Iterator<Item = u8> {
        0..(self.modules.len() as u8 * GAUGES_PER_MODULE)
    }
}

/// Returns a trimmed environment variable when it is set and not blank.
pub fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// Connects to NATS with a credentials file, or without one when `creds_path` is
/// `none` (a local development server without authentication).
pub async fn connect(
    servers: Vec<async_nats::ServerAddr>,
    creds_path: &str,
) -> Result<async_nats::Client> {
    let options = if creds_path == "none" {
        async_nats::ConnectOptions::new()
    } else {
        async_nats::ConnectOptions::with_credentials_file(creds_path.to_string())
            .await
            .with_context(|| format!("cannot load NATS credentials {creds_path}"))?
    };
    options.connect(servers).await.context("NATS connect failed")
}

/// Credentials file of the local connection (`NATS_CREDS_FILE`, default `apt.creds`;
/// `none` for none).
pub fn local_creds_path() -> String {
    env_nonempty("NATS_CREDS_FILE").unwrap_or_else(|| "apt.creds".into())
}

/// Connects to the local NATS server named by `NATS_SERVERS` with `NATS_CREDS_FILE`.
pub async fn connect_local() -> Result<(async_nats::Client, jetstream::Context)> {
    let servers = nats_config::servers_from_env().map_err(|e| anyhow!(e))?;
    let client = connect(servers, &local_creds_path()).await?;
    let js = nats_config::jetstream_context(client.clone());
    Ok((client, js))
}

/// Where the document is mirrored from.
struct Central {
    servers: Vec<async_nats::ServerAddr>,
    creds_path: String,
    bucket: String,
    key: String,
    domain: Option<String>,
}

impl Central {
    /// Reads the `CENTRAL_*` variables; `None` when no central server is set.
    fn from_env(bucket: &str, key: &str) -> Result<Option<Self>> {
        let Some(raw) = env_nonempty("CENTRAL_NATS_SERVERS").or_else(|| env_nonempty("CFG_NATS_SERVERS"))
        else {
            return Ok(None);
        };
        Ok(Some(Self {
            servers: nats_config::servers_from_env_var("CENTRAL_NATS_SERVERS", &raw)
                .map_err(|e| anyhow!(e))?,
            creds_path: env_nonempty("CENTRAL_NATS_CREDS_FILE").unwrap_or_else(local_creds_path),
            bucket: env_nonempty("CENTRAL_CFG_BUCKET").unwrap_or_else(|| bucket.to_string()),
            key: env_nonempty("CENTRAL_CFG_KEY").unwrap_or_else(|| key.to_string()),
            domain: env_nonempty("CENTRAL_JS_DOMAIN").or_else(|| env_nonempty("CFG_JS_DOMAIN")),
        }))
    }

    /// Opens the central bucket on a new connection.
    async fn open(&self) -> Result<kv::Store> {
        let client = connect(self.servers.clone(), &self.creds_path).await?;
        let js = nats_config::jetstream_context_for_domain(client, self.domain.as_deref());
        open_bucket(&js, &self.bucket).await
    }

    /// Mirrors the central value now, then every update, until the watch fails.
    async fn mirror(&self, local: &kv::Store, key: &str) -> Result<()> {
        let remote = self.open().await?;
        if let Some(entry) = remote.entry(&self.key).await? {
            copy_if_valid(local, key, &entry.value).await;
        }
        let mut watch = remote.watch(&self.key).await?;
        while let Some(entry) = watch.next().await {
            let entry = entry?;
            if entry.operation == kv::Operation::Put {
                copy_if_valid(local, key, &entry.value).await;
            }
        }
        Err(anyhow!("central watch ended"))
    }
}

/// Writes a central value to the local key when it parses and differs.
async fn copy_if_valid(local: &kv::Store, key: &str, value: &[u8]) {
    if let Err(err) = DeviceConfig::parse(value) {
        eprintln!("[config] Ignoring invalid central config: {err:#}");
        return;
    }
    match local.get(key).await {
        Ok(Some(current)) if current.as_ref() == value => {}
        _ => match local.put(key, value.to_vec().into()).await {
            Ok(_) => println!("[config] Mirrored central config into '{key}'"),
            Err(err) => eprintln!("[config] Cannot write mirrored config: {err}"),
        },
    }
}

/// Opens a KV bucket, creating it (5 revisions per key) when it does not exist.
pub async fn open_bucket(js: &jetstream::Context, bucket: &str) -> Result<kv::Store> {
    if let Ok(store) = js.get_key_value(bucket).await {
        return Ok(store);
    }
    js.create_key_value(kv::Config {
        bucket: bucket.to_string(),
        history: 5,
        ..Default::default()
    })
    .await
    .with_context(|| format!("cannot create KV bucket {bucket}"))
}

/// Starts the config feed: mirrors from central once (a failure is logged), loads
/// the local document, and keeps both the mirror and the local watch running until
/// `shutdown` turns `true`.
///
/// # Errors
///
/// The bucket cannot be opened, the key is missing, or its value does not parse.
pub async fn feed(
    js: &jetstream::Context,
    mut shutdown: watch::Receiver<bool>,
) -> Result<watch::Receiver<DeviceConfig>> {
    let bucket = env_nonempty("CFG_BUCKET").unwrap_or_else(|| "avenabox".into());
    let key = env_nonempty("CFG_KEY")
        .unwrap_or_else(|| "unknown-site.macbook.unknown-source.config".into());
    let local = open_bucket(js, &bucket).await?;
    let central = Central::from_env(&bucket, &key)?;
    if let Some(central) = &central {
        match central.open().await {
            Ok(remote) => {
                if let Ok(Some(entry)) = remote.entry(&central.key).await {
                    copy_if_valid(&local, &key, &entry.value).await;
                }
            }
            Err(err) => eprintln!("[config] Central mirror unavailable at start: {err:#}"),
        }
    }
    let value = local
        .get(&key)
        .await?
        .ok_or_else(|| anyhow!("KV key '{bucket}:{key}' not found"))?;
    let initial = DeviceConfig::parse(&value)?;
    println!("[config] Loaded '{bucket}:{key}'");
    let (tx, rx) = watch::channel(initial);

    if let Some(central) = central {
        let (local, key, mut shutdown) = (local.clone(), key.clone(), shutdown.clone());
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    result = central.mirror(&local, &key) => {
                        if let Err(err) = result {
                            eprintln!("[config] Central mirror: {err:#}; retrying in 5 s");
                        }
                    }
                    _ = shutdown.wait_for(|stop| *stop) => return,
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                    _ = shutdown.wait_for(|stop| *stop) => return,
                }
            }
        });
    }

    let mut watch = local.watch(&key).await?;
    tokio::spawn(async move {
        loop {
            let entry = tokio::select! {
                entry = watch.next() => entry,
                _ = shutdown.wait_for(|stop| *stop) => return,
            };
            match entry {
                Some(Ok(entry)) if entry.operation == kv::Operation::Put => {
                    match DeviceConfig::parse(&entry.value) {
                        Ok(config) => {
                            tx.send_if_modified(|current| {
                                let changed = *current != config;
                                if changed {
                                    println!("[config] Updated (rev {})", entry.revision);
                                    *current = config;
                                }
                                changed
                            });
                        }
                        Err(err) => eprintln!("[config] Ignoring update: {err:#}"),
                    }
                }
                Some(Ok(_)) => {}
                Some(Err(err)) => eprintln!("[config] Watch error: {err}"),
                None => {
                    eprintln!("[config] Watch ended");
                    return;
                }
            }
        }
    });
    Ok(rx)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LABJACK: &str = r#"{
        "labjack_name": "I69-Box-2", "asset_number": 1002, "max_channels": 14,
        "site_id": "i69", "box_id": "i69-mu2", "source_type": "labjack", "source_id": "i69-lj2",
        "nats_subject": "avenars", "nats_stream": "labjacks", "rotate_secs": 300,
        "sensor_settings": {
            "scans_per_read": 100, "scan_rate_hz": 500, "channels_enabled": [0, 1], "gains": 10,
            "data_formats": ["voltage", "voltage"], "measurement_units": ["V", "V"],
            "labjack_on_off": true,
            "calibrations": {"1": {"type": "linear", "a": 2.0, "b": 1.0, "unit": "kPa"}}
        }
    }"#;

    #[test]
    fn parses_a_labjack_document() {
        let c = DeviceConfig::parse(LABJACK.as_bytes()).unwrap();
        assert_eq!(c.sensor_settings.gains, 10);
        assert!(c.sensor_settings.vwire.is_none());
        assert_eq!(c.source().live(1), "avenars.i69.i69-mu2.i69-lj2.live.ch01");
        assert_eq!(c.calibration(1).apply(1.0), 3.0);
        assert_eq!(c.calibration(0).apply(1.0), 1.0);
    }

    #[test]
    fn accepts_older_field_names() {
        let old = LABJACK
            .replace("scans_per_read", "scan_rate")
            .replace("scan_rate_hz", "sampling_rate");
        let c = DeviceConfig::parse(old.as_bytes()).unwrap();
        assert_eq!((c.sensor_settings.scans_per_read, c.sensor_settings.scan_rate_hz), (100, 500.0));
    }

    #[test]
    fn parses_vibrating_wire_settings() {
        let doc = LABJACK.replace(
            r#""labjack_on_off": true,"#,
            r#""labjack_on_off": true, "vwire": {"logger": "192.168.15.100", "modules": [20, 10], "sweeps": {"3": [900, 2000]}},"#,
        );
        let c = DeviceConfig::parse(doc.as_bytes()).unwrap();
        let v = c.sensor_settings.vwire.unwrap();
        assert_eq!(v.sweep(3), [900.0, 2000.0]);
        assert_eq!(v.sweep(4), DEFAULT_SWEEP_HZ);
        assert_eq!(v.gauge_channels().collect::<Vec<_>>(), (0..16).collect::<Vec<_>>());
    }

    #[test]
    fn parses_sdi12_settings() {
        let doc = LABJACK.replace(
            r#""labjack_on_off": true,"#,
            r#""labjack_on_off": true, "sdi12": {"port": "/dev/ttyACM0", "sensors": ["0", "1"]},"#,
        );
        let c = DeviceConfig::parse(doc.as_bytes()).unwrap();
        assert_eq!(c.sensor_settings.sdi12.unwrap().sensors, ["0", "1"]);
        assert!(DeviceConfig::parse(LABJACK.as_bytes()).unwrap().sensor_settings.sdi12.is_none());
    }

    #[test]
    fn rejects_a_document_without_channels() {
        let broken = LABJACK.replace(r#""channels_enabled": [0, 1],"#, "");
        assert!(DeviceConfig::parse(broken.as_bytes()).is_err());
    }
}
