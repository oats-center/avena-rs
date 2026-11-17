//! The `archiver` binary: writes LabJack scans from NATS JetStream to Parquet files.
//!
//! For every LabJack read, the streamer publishes one FlatBuffer `Scan` per channel to
//! the local NATS JetStream. The archiver reads the same dashboard configuration as the
//! streamer (from KV bucket `avenabox` by default), attaches one durable pull consumer
//! per enabled channel, rebuilds each sample's timestamp from the scan header, and writes the
//! samples to Parquet files under
//! `<PARQUET_DIR>/asset<NNN>/<YYYY-MM-DD>/ch<NN>/part-<NNNN>.parquet`. Each file carries
//! the channel's calibration as key-value metadata. The exporter later serves these files
//! as CSV over NATS.
//!
//! At startup the archiver can mirror the configuration entry from a central NATS server
//! into local KV, and it keeps mirroring updates in a background task. It then watches
//! the local KV key and starts, stops or restarts channel writers as the configuration
//! changes. Ctrl-C closes every open file and acks its messages before the process exits.
//!
//! # Configuration
//!
//! * `NATS_SERVERS` - Comma-separated local NATS server URLs. Default:
//!   `nats://127.0.0.1:4222`.
//! * `NATS_CREDS_FILE` - Credentials file for the local NATS connection. Default:
//!   `apt.creds`.
//! * `JS_DOMAIN` - Optional JetStream domain for the local connection.
//! * `PARQUET_DIR` - Root directory for Parquet output. Default: `parquet`.
//! * `CFG_BUCKET` - Local KV bucket holding the dashboard configuration. Default:
//!   `avenabox`. Also the fallback for `CENTRAL_CFG_BUCKET`.
//! * `CFG_KEY` - Local KV key holding the dashboard configuration. Default:
//!   `labjackd.config.macbook`. Also the fallback for `CENTRAL_CFG_KEY`.
//! * `CENTRAL_NATS_SERVERS` - Central NATS server URLs to mirror configuration from.
//!   Central mirroring is off when neither this nor `CFG_NATS_SERVERS` is set.
//! * `CFG_NATS_SERVERS` - Fallback for `CENTRAL_NATS_SERVERS`.
//! * `CENTRAL_CFG_BUCKET` - Central KV bucket to mirror from. Default: `CFG_BUCKET`,
//!   then `avenabox`.
//! * `CENTRAL_CFG_KEY` - Central KV key to mirror from. Default: `CFG_KEY`, then
//!   `unknown-site.macbook.unknown-source.config`.
//! * `CENTRAL_JS_DOMAIN` - Optional JetStream domain on the central server. Falls back to
//!   `CFG_JS_DOMAIN`.
//! * `CENTRAL_NATS_CREDS_FILE` - Credentials file for the central server. Default: the
//!   value used for `NATS_CREDS_FILE`.
//! * `ARCHIVER_STATE_DIR` - Directory for the replay-guard checkpoints. Default:
//!   `<PARQUET_DIR>/.archiver-state`.
//! * `ARCHIVER_REPLAY_GUARD` - `off` (or `0`, `false`, `no`) turns the replay guard off.
//!
//! # Design
//!
//! * **Aligned source-time rotation.** A file covers one window of `rotate_secs` that
//!   starts at a multiple of `rotate_secs` since the Unix epoch (see [`rotation_window`]),
//!   measured in sample time rather than wall-clock time. Files line up across channels,
//!   and replaying a backlog of several hours still produces one file per window. A new
//!   file also starts at a UTC date change or when sample time goes backwards.
//! * **One row group per file.** A row group holds up to [`ROWS_PER_ROW_GROUP`] rows, which
//!   is more than a normal window, so a file is usually a single row group. Files are
//!   written with zstd compression and delta-encoded timestamps (see
//!   [`archive_format::writer_properties`]).
//! * **Acks after close and fsync.** A JetStream message is acked only after every sample
//!   in it is inside a file that has been closed, fsynced and renamed from
//!   `.parquet.inprogress` to `.parquet` (see [`ParquetLogger::close`]). If the process
//!   or machine dies first, the messages stay unacked and JetStream redelivers them once
//!   the consumer's `ack_wait` expires, so they are written again into a new file.
//! * **Early close at the pending-ack cap.** When a file holds
//!   [`MAX_PENDING_ACKS_PER_FILE`] unacked messages it is closed early, which keeps the
//!   consumer below its `max_ack_pending` limit ([`CONSUMER_MAX_ACK_PENDING`]) so delivery
//!   never stalls.
//! * **Idle close.** A file that has received no data for [`IDLE_CLOSE_AFTER`] is closed,
//!   for example after the streamer stops, so its messages are acked promptly.
//! * **Flush on request.** So that exports can include data up to the moment they are
//!   asked for, the archiver answers core NATS requests on
//!   `<root>.<site>.<box>.<source>.archive.flush` (see [`subjects::archive_flush_subject`]
//!   and the [`archive_flush`] module for the messages). Each requested channel waits
//!   up to [`FLUSH_CATCH_UP`] for a sample at or after the requested time, closes its
//!   open file exactly as a rotation does, and reports the newest sample time it has
//!   written to a closed file (see [`flush_open_file`]). A file younger than
//!   [`FLUSH_MIN_FILE_AGE`] is left open, so repeated requests cannot cut the archive
//!   into tiny files. The next sample opens the next part of the same window, which
//!   closes at the window's end as usual.
//! * **Quarantine of unfinished files.** At startup every leftover `.parquet.inprogress`
//!   file (no footer, from a crash) is renamed aside and kept for diagnosis (see
//!   [`quarantine_incomplete_files`]). Its samples come back through redelivery.
//! * **Replay guard.** JetStream can lose a durable consumer's progress (its state file
//!   is replaced without an fsync, so a power cut can leave it empty) and then deliver
//!   the whole stream again under deliver policy `all`. Each channel saves the
//!   consumer's ack floor to its own fsynced checkpoint and acks messages at or below it
//!   without writing them (see [`ReplayState`] and [`replay_guard`]).
//! * **Filters are never edited in place.** When a channel's subject changes, an existing
//!   consumer with the old filter is left alone and a consumer named after the new
//!   subject is used (see [`filtered_consumer_name`]).

use async_nats;
use async_nats::ConnectOptions;
use async_nats::jetstream::{
    self,
    consumer::pull,
    kv::{self, Operation},
};
use chrono::{DateTime, NaiveDate, Utc};
use futures_util::StreamExt;
use parquet::{
    column::writer::ColumnWriter, file::writer::SerializedFileWriter,
    schema::parser::parse_message_type,
};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Duration;

mod archive_flush;
mod archive_format;
mod calibration;
mod nats_config;
mod replay_guard;
mod subjects;
#[cfg(test)]
mod test_nats;
mod sample_data_generated {
    #![allow(dead_code, unused_imports)]
    include!("data_generated.rs");
}
use sample_data_generated::sampler;

use archive_flush::{ChannelFlushReport, FlushOutcome, FlushReply, FlushRequest};
use archive_format::{SAMPLE_SCHEMA, writer_properties_for_calibration};
use calibration::CalibrationSpec;
use replay_guard::ReplayGuard;
use serde::{Deserialize, Serialize};

/// Error type used by the archiver for fallible async setup and IO paths.
type DynError = Box<dyn std::error::Error + Send + Sync>;

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
/// Raw top-level dashboard configuration loaded from NATS KV.
///
/// This is the JSON shape the dashboard writes. [`sample_config_from_nested`] turns it
/// into the archiver's [`SampleConfig`].
struct NestedConfig {
    /// LabJack device name; used as the source ID when `source_id` is absent.
    labjack_name: String,
    /// Asset number; names the `asset<NNN>` output directory.
    asset_number: u32,
    /// Maximum channel count from the dashboard. Parsed but not used by the archiver.
    max_channels: u32,
    /// Site identifier used in the structured subject namespace.
    #[serde(default)]
    site_id: Option<String>,
    /// Box identifier used in the subject and the durable consumer name.
    #[serde(default)]
    box_id: Option<String>,
    /// Source type used in the durable consumer name (`labjack` when absent).
    #[serde(default)]
    source_type: Option<String>,
    /// Source identifier used in the subject and the durable consumer name.
    #[serde(default)]
    source_id: Option<String>,
    /// Subject root, for example `avenabox` or `avenars`.
    nats_subject: String,
    /// Name of the JetStream stream holding the channel subjects.
    nats_stream: String,
    /// Length of one file rotation window, in seconds.
    rotate_secs: u64,
    /// Nested sensor settings section.
    sensor_settings: SensorConfig,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
/// Raw sensor settings section from the dashboard configuration.
///
/// The archiver uses the enabled channel list and the calibration map from this section.
/// It copies the sampling fields into [`SampleConfig`] and ignores the rest. The serde
/// aliases accept the older names `scan_rate` and `sampling_rate`.
struct SensorConfig {
    /// Scans per LabJack stream read (older name `scan_rate`).
    #[serde(rename = "scans_per_read", alias = "scan_rate")]
    scans_per_read: i32,
    /// Requested scan rate in Hz (older name `sampling_rate`).
    #[serde(rename = "scan_rate_hz", alias = "sampling_rate")]
    scan_rate_hz: f64,
    /// Channels to archive; one consumer and writer task is started per entry.
    channels_enabled: Vec<u8>,
    /// Gain setting. Parsed but not used by the archiver.
    gains: i32,
    /// Per-channel data formats. Parsed but not used by the archiver.
    data_formats: Vec<String>,
    /// Per-channel measurement units. Parsed but not used by the archiver.
    measurement_units: Vec<String>,
    /// Streamer on/off switch. Parsed but not used by the archiver.
    labjack_on_off: bool,
    /// Calibrations keyed by channel number as a string, for example `"8"`.
    calibrations: Option<HashMap<String, CalibrationSpec>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
/// Normalized archiver configuration used to manage channel loggers.
///
/// This shape combines stream identity, channel list, rotation cadence, and
/// parsed per-channel calibrations. `main` compares each channel's derived subject,
/// consumer name, stream, asset and `rotate_secs` against the running writer to decide
/// whether to restart it.
struct SampleConfig {
    /// Scans per LabJack stream read. Not used by the archiver.
    scans_per_read: i32,
    /// Requested scan rate in Hz. Not used by the archiver.
    scan_rate_hz: f64,
    /// Channels to archive.
    channels: Vec<u8>,
    /// Asset number; names the `asset<NNN>` output directory.
    asset_number: u32,
    /// LabJack device name; fallback source ID for subjects and consumer names.
    labjack_name: String,
    /// Site identifier for the subject namespace.
    site_id: Option<String>,
    /// Box identifier for the subject namespace and consumer names.
    box_id: Option<String>,
    /// Source type for consumer names.
    source_type: Option<String>,
    /// Source identifier for the subject namespace and consumer names.
    source_id: Option<String>,
    /// Subject root, for example `avenabox` or `avenars`.
    nats_subject: String,
    /// JetStream stream that holds the channel subjects.
    nats_stream: String,
    /// Length of one file rotation window, in seconds.
    rotate_secs: u64,
    /// Calibration per channel; channels without an entry use the default spec.
    calibrations: HashMap<u8, CalibrationSpec>,
}

impl From<(SensorConfig, &SampleConfig)> for SampleConfig {
    /// Replaces the sensor settings of a config while keeping its identity fields.
    ///
    /// Channels, sampling fields and calibrations come from the new sensor section.
    /// Asset, names, subject, stream and `rotate_secs` are copied from `base`.
    ///
    /// # Arguments
    ///
    /// * `raw` - New sensor settings section.
    /// * `base` - Existing config whose identity fields are kept.
    fn from((raw, base): (SensorConfig, &SampleConfig)) -> Self {
        let calibrations = parse_calibrations(&raw);
        SampleConfig {
            scans_per_read: raw.scans_per_read,
            scan_rate_hz: raw.scan_rate_hz,
            channels: raw.channels_enabled,
            asset_number: base.asset_number,
            labjack_name: base.labjack_name.clone(),
            site_id: base.site_id.clone(),
            box_id: base.box_id.clone(),
            source_type: base.source_type.clone(),
            source_id: base.source_id.clone(),
            nats_subject: base.nats_subject.clone(),
            nats_stream: base.nats_stream.clone(),
            rotate_secs: base.rotate_secs,
            calibrations,
        }
    }
}

/// Parses dashboard calibration map keys into numeric LabJack channels.
///
/// Invalid channel keys are ignored after logging because one malformed
/// calibration entry should not prevent unrelated channels from being archived.
///
/// # Arguments
///
/// * `raw` - Sensor settings whose `calibrations` map is read.
///
/// # Returns
///
/// Calibrations keyed by channel number. Empty when the section has no
/// `calibrations` map.
fn parse_calibrations(raw: &SensorConfig) -> HashMap<u8, CalibrationSpec> {
    let mut out = HashMap::new();
    let Some(calibrations) = raw.calibrations.as_ref() else {
        return out;
    };
    for (key, spec) in calibrations {
        match key.parse::<u8>() {
            Ok(ch) => {
                out.insert(ch, spec.clone());
            }
            Err(_) => {
                eprintln!("[logger] Invalid calibration channel key '{key}', expected u8.");
            }
        }
    }
    out
}

/// Converts the nested dashboard configuration into archiver runtime config.
///
/// Calibration keys are parsed with [`parse_calibrations`]; `max_channels` and the
/// unused sensor fields are dropped.
///
/// # Arguments
///
/// * `nested` - Configuration as deserialized from the KV entry.
fn sample_config_from_nested(nested: NestedConfig) -> SampleConfig {
    let calibrations = parse_calibrations(&nested.sensor_settings);
    let raw = nested.sensor_settings;
    SampleConfig {
        scans_per_read: raw.scans_per_read,
        scan_rate_hz: raw.scan_rate_hz,
        channels: raw.channels_enabled,
        asset_number: nested.asset_number,
        labjack_name: nested.labjack_name,
        site_id: nested.site_id,
        box_id: nested.box_id,
        source_type: nested.source_type,
        source_id: nested.source_id,
        nats_subject: nested.nats_subject,
        nats_stream: nested.nats_stream,
        rotate_secs: nested.rotate_secs,
        calibrations,
    }
}

/// Returns a trimmed environment variable value when it is set and non-empty.
///
/// # Arguments
///
/// * `name` - Environment variable name.
///
/// # Returns
///
/// `None` when the variable is unset, not valid Unicode, or only whitespace.
fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

#[derive(Debug, Clone)]
/// Connection and key details for mirroring dashboard config from central NATS.
struct CentralKvSyncConfig {
    /// Central NATS server addresses.
    servers: Vec<async_nats::ServerAddr>,
    /// Credentials file for the central connection.
    creds_path: String,
    /// Central KV bucket holding the configuration.
    bucket: String,
    /// Central KV key holding the configuration.
    key: String,
    /// Optional JetStream domain on the central server.
    domain: Option<String>,
}

/// Builds optional central KV mirroring settings from environment variables.
///
/// Reads `CENTRAL_NATS_SERVERS` (or `CFG_NATS_SERVERS`), `CENTRAL_CFG_BUCKET` (or
/// `CFG_BUCKET`, default `avenabox`), `CENTRAL_CFG_KEY` (or `CFG_KEY`, default
/// `unknown-site.macbook.unknown-source.config`), `CENTRAL_JS_DOMAIN` (or
/// `CFG_JS_DOMAIN`) and `CENTRAL_NATS_CREDS_FILE`.
///
/// # Arguments
///
/// * `creds_path` - Local credentials file, used when `CENTRAL_NATS_CREDS_FILE` is unset.
///
/// # Returns
///
/// `None` when no central server list is configured, which turns mirroring off.
///
/// # Errors
///
/// Returns an error if the server list contains an entry that is not a valid NATS
/// server address, or no usable entry at all.
fn central_kv_sync_config_from_env(
    creds_path: &str,
) -> Result<Option<CentralKvSyncConfig>, DynError> {
    let Some(raw_servers) =
        env_nonempty("CENTRAL_NATS_SERVERS").or_else(|| env_nonempty("CFG_NATS_SERVERS"))
    else {
        return Ok(None);
    };

    let servers = nats_config::servers_from_env_var("CENTRAL_NATS_SERVERS", &raw_servers)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let bucket = env_nonempty("CENTRAL_CFG_BUCKET")
        .or_else(|| env_nonempty("CFG_BUCKET"))
        .unwrap_or_else(|| "avenabox".to_string());
    let key = env_nonempty("CENTRAL_CFG_KEY")
        .or_else(|| env_nonempty("CFG_KEY"))
        .unwrap_or_else(|| "unknown-site.macbook.unknown-source.config".to_string());
    let domain = env_nonempty("CENTRAL_JS_DOMAIN").or_else(|| env_nonempty("CFG_JS_DOMAIN"));
    let creds_path =
        env_nonempty("CENTRAL_NATS_CREDS_FILE").unwrap_or_else(|| creds_path.to_string());

    Ok(Some(CentralKvSyncConfig {
        servers,
        creds_path,
        bucket,
        key,
        domain,
    }))
}

/// Connects to NATS with a credentials file and explicit server list.
///
/// # Arguments
///
/// * `servers` - Server addresses to connect to.
/// * `creds_path` - Path of the NATS credentials file.
///
/// # Errors
///
/// Returns an error if the credentials file cannot be loaded or the connection fails.
async fn connect_nats_with_creds(
    servers: Vec<async_nats::ServerAddr>,
    creds_path: String,
) -> Result<async_nats::Client, DynError> {
    let opts = ConnectOptions::with_credentials_file(creds_path).await?;
    Ok(opts.connect(servers).await?)
}

/// Opens or creates the KV bucket that contains dashboard configuration.
///
/// If opening the bucket fails for any reason, the function tries to create it with a
/// history of 5 revisions per key.
///
/// # Arguments
///
/// * `js` - JetStream context of the server that holds the bucket.
/// * `bucket` - Bucket name, for example `avenabox`.
///
/// # Errors
///
/// Returns an error if the bucket cannot be opened and creating it also fails.
async fn ensure_kv_bucket(js: &jetstream::Context, bucket: &str) -> Result<kv::Store, DynError> {
    if let Ok(store) = js.get_key_value(bucket).await {
        return Ok(store);
    }
    Ok(js
        .create_key_value(kv::Config {
            bucket: bucket.to_string(),
            history: 5,
            ..Default::default()
        })
        .await?)
}

/// Copies the configured central KV entry into local KV during startup.
///
/// The remote payload is deserialized before writing locally so invalid central
/// configuration does not replace the local copy. The local key is written only when
/// its value differs from the central one. The central bucket is created if it does not
/// exist (through [`ensure_kv_bucket`]).
///
/// # Arguments
///
/// * `sync_cfg` - Central server, credentials, bucket and key.
/// * `local_store` - Local KV bucket to write into.
/// * `local_key` - Local key to write.
///
/// # Errors
///
/// Returns an error if connecting to the central server or opening its bucket fails, if
/// the central key does not exist, if its value is not a valid [`NestedConfig`], or if
/// reading or writing the local key fails.
async fn mirror_central_kv_once(
    sync_cfg: &CentralKvSyncConfig,
    local_store: &kv::Store,
    local_key: &str,
) -> Result<(), DynError> {
    let client =
        connect_nats_with_creds(sync_cfg.servers.clone(), sync_cfg.creds_path.clone()).await?;
    let remote_js = nats_config::jetstream_context_for_domain(client, sync_cfg.domain.as_deref());
    let remote_store = ensure_kv_bucket(&remote_js, &sync_cfg.bucket).await?;
    let remote_entry = remote_store
        .entry(sync_cfg.key.as_str())
        .await?
        .ok_or_else(|| format!("central KV key '{}' not found", sync_cfg.key))?;
    serde_json::from_slice::<NestedConfig>(&remote_entry.value)?;
    let should_put = match local_store.entry(local_key).await? {
        Some(local_entry) => local_entry.value.as_ref() != remote_entry.value.as_ref(),
        None => true,
    };
    if should_put {
        local_store
            .put(local_key, remote_entry.value.clone())
            .await?;
        println!(
            "[logger] Mirrored central KV '{}:{}' into local '{}'",
            sync_cfg.bucket, sync_cfg.key, local_key
        );
    }
    Ok(())
}

/// Continuously mirrors central KV updates into the local configuration bucket.
///
/// This task reconnects after setup or watch failures and only writes updates
/// that parse as a valid dashboard configuration. Each retry waits 5 seconds. Delete and
/// purge events are logged and ignored, and a value equal to the local one is not
/// rewritten. The function never returns; `main` runs it with `tokio::spawn`.
///
/// # Arguments
///
/// * `sync_cfg` - Central server, credentials, bucket and key.
/// * `local_store` - Local KV bucket to write into.
/// * `local_key` - Local key to write.
async fn run_central_kv_sync(
    sync_cfg: CentralKvSyncConfig,
    local_store: kv::Store,
    local_key: String,
) {
    loop {
        let client =
            match connect_nats_with_creds(sync_cfg.servers.clone(), sync_cfg.creds_path.clone())
                .await
            {
                Ok(client) => client,
                Err(err) => {
                    let err = err.to_string();
                    eprintln!("[logger] Central KV connect failed: {err}");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    continue;
                }
            };
        let remote_js =
            nats_config::jetstream_context_for_domain(client, sync_cfg.domain.as_deref());
        let remote_store = match ensure_kv_bucket(&remote_js, &sync_cfg.bucket).await {
            Ok(store) => store,
            Err(err) => {
                let err = err.to_string();
                eprintln!("[logger] Central KV bucket setup failed: {err}");
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        };
        let mut watch = match remote_store.watch(sync_cfg.key.as_str()).await {
            Ok(watch) => watch,
            Err(err) => {
                let err = err.to_string();
                eprintln!("[logger] Central KV watch setup failed: {err}");
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        };

        println!(
            "[logger] Watching central KV '{}:{}' for local key '{}'",
            sync_cfg.bucket, sync_cfg.key, local_key
        );
        while let Some(event) = watch.next().await {
            match event {
                Ok(entry) if entry.operation == Operation::Put => {
                    if let Err(err) = serde_json::from_slice::<NestedConfig>(&entry.value) {
                        eprintln!("[logger] Ignoring invalid central KV update: {err}");
                        continue;
                    }
                    match local_store.entry(local_key.as_str()).await {
                        Ok(Some(local_entry))
                            if local_entry.value.as_ref() == entry.value.as_ref() => {}
                        Ok(_) => {
                            if let Err(err) = local_store
                                .put(local_key.as_str(), entry.value.clone())
                                .await
                            {
                                eprintln!("[logger] Failed to mirror central KV update: {err}");
                            } else {
                                println!(
                                    "[logger] Mirrored central KV rev {} into local KV",
                                    entry.revision
                                );
                            }
                        }
                        Err(err) => eprintln!("[logger] Failed to inspect local KV key: {err}"),
                    }
                }
                Ok(entry) => {
                    eprintln!(
                        "[logger] Ignoring central KV {:?} for '{}'",
                        entry.operation, entry.key
                    );
                }
                Err(err) => {
                    eprintln!("[logger] Central KV watch error: {err}");
                    break;
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

#[allow(dead_code)]
/// Buffered writer for one channel's Parquet file.
///
/// Rows are buffered to form row groups. Files are partitioned by asset, UTC
/// date, channel, and monotonically increasing part index. While open, the file is
/// named `part-<NNNN>.parquet.inprogress`; [`Self::close`] renames it to
/// `part-<NNNN>.parquet`.
struct ParquetLogger {
    /// Parquet writer over the `.inprogress` file.
    writer: SerializedFileWriter<fs::File>,
    /// Path of the file while it is being written.
    inprogress_path: PathBuf,
    /// Path the file is renamed to when it is closed.
    final_path: PathBuf,
    /// Buffered timestamps (Unix nanoseconds) of the current row group.
    timestamps: Vec<i64>,
    /// Buffered sample values of the current row group, parallel to `timestamps`.
    values: Vec<f64>,
    /// Row count at which the buffer is written as a row group.
    max_rows: usize,
    /// Timestamp (Unix nanoseconds) of the first row written to this file.
    first_timestamp_unix_ns: Option<i64>,
    /// Number of row groups written to the file so far.
    row_groups_written: usize,
    /// UTC date of the samples in this file.
    date: NaiveDate,
    /// Asset number the file belongs to.
    asset: u32,
    /// LabJack channel the file belongs to.
    channel: u8,
    /// Part index in the file name.
    file_index: usize,
    /// Latest timestamp (Unix nanoseconds) buffered or written so far.
    last_timestamp_unix_ns: Option<i64>,
    /// When the file was opened, for the minimum age of a flush (see [`FlushPolicy`]).
    opened_at: Instant,
}

/// Maximum row groups in one file before it is rotated.
///
/// Parquet's hard limit is 32,767 row groups per file. With [`ROWS_PER_ROW_GROUP`] rows
/// per group a normal rotation window never comes close; this is a safety limit that
/// starts a new file well before the hard limit.
const MAX_ROW_GROUPS_PER_FILE: usize = 30_000;

/// Rows buffered before they are written as one row group (1,048,576).
///
/// One row group normally holds a whole rotation period (600,000 rows for five
/// minutes at 2 kHz). Large row groups let dictionary and delta encoding work
/// across the file instead of restarting every 1,000 rows. An unfinished file
/// has no footer and is quarantined whole, so smaller row groups would not make
/// buffered rows any safer; unacked JetStream messages are what protect them.
const ROWS_PER_ROW_GROUP: usize = 1 << 20;

/// Unacked messages that force the open file to close early.
///
/// Messages are acked only after the file holding their samples is closed. The
/// file is closed early if this many messages are waiting, so the consumer can
/// never reach its `max_ack_pending` limit ([`CONSUMER_MAX_ACK_PENDING`]) and stall.
const MAX_PENDING_ACKS_PER_FILE: usize = 20_000;
/// `max_ack_pending` set on each durable consumer, in messages.
///
/// Kept well above [`MAX_PENDING_ACKS_PER_FILE`] so the per-file cap is always reached
/// first.
const CONSUMER_MAX_ACK_PENDING: i64 = 50_000;

/// Time without new data after which the open file is closed (60 s).
///
/// Close an open file when no data has arrived for this long, for example when
/// the streamer is stopped, so its messages are acked promptly.
const IDLE_CLOSE_AFTER: Duration = Duration::from_secs(60);
/// How often each writer task checks for an idle file (15 s).
const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(15);

/// Returns the index of the aligned rotation window holding a timestamp.
///
/// Windows start at multiples of `rotate_secs` since the Unix epoch, so with a
/// five-minute period every file covers :00-:05, :05-:10 and so on. Floor division is
/// used, so timestamps before the epoch get negative indices.
///
/// # Arguments
///
/// * `timestamp_unix_ns` - Sample time in Unix nanoseconds.
/// * `rotate_secs` - Window length in seconds. `0` is treated as `1`.
///
/// # Returns
///
/// The number of whole windows between the Unix epoch and the timestamp.
///
/// # Examples
///
/// ```text
/// rotation_window(299_999_999_999, 300) == 0
/// rotation_window(300_000_000_000, 300) == 1
/// rotation_window(-1, 300)              == -1
/// ```
fn rotation_window(timestamp_unix_ns: i64, rotate_secs: u64) -> i64 {
    let rotate_ns = (rotate_secs.max(1) as i64).saturating_mul(1_000_000_000);
    timestamp_unix_ns.div_euclid(rotate_ns)
}

/// Runtime state for one active channel consumer and writer task.
///
/// The archiver keeps this state so KV updates can stop removed channels,
/// rotate calibration metadata, or respawn consumers when subject identity
/// changes. The identity fields are the values the task was started with.
struct ChannelLogger {
    /// Handle of the writer task; `main` restarts the channel when it has finished.
    handle: tokio::task::JoinHandle<()>,
    /// Sends the graceful stop request; taken by [`Self::stop`].
    stop_tx: Option<oneshot::Sender<()>>,
    /// Sends calibration updates to the writer task.
    calibration_tx: watch::Sender<CalibrationSpec>,
    /// Sends flush requests to the writer task.
    flush_tx: mpsc::Sender<FlushCommand>,
    /// Calibration last sent to the writer task.
    calibration: CalibrationSpec,
    /// JetStream subject the consumer filters on.
    subject: String,
    /// JetStream stream the consumer belongs to.
    stream_name: String,
    /// Durable consumer name.
    consumer_name: String,
    /// Asset number used in output paths.
    asset: u32,
    /// Rotation window length in seconds.
    rotate_secs: u64,
}

impl ChannelLogger {
    /// Requests an orderly writer shutdown and waits for the task to finish.
    ///
    /// On a graceful stop the task closes its open file (writing the Parquet footer) and
    /// acks the messages in it before it ends. If the task has already ended, the stop
    /// request is ignored and only the join happens. A join error (for example a panic in
    /// the task) is logged.
    async fn stop(mut self) {
        if let Some(stop_tx) = self.stop_tx.take() {
            let _ = stop_tx.send(());
        }
        if let Err(err) = self.handle.await {
            eprintln!("[logger] Channel writer task failed to join: {err}");
        }
    }
}

impl ParquetLogger {
    /// Creates a new Parquet file for one asset, channel, date, and part index.
    ///
    /// The file is created at
    /// `<parquet_root>/asset<NNN>/<YYYY-MM-DD>/ch<NN>/part-<NNNN>.parquet.inprogress`,
    /// creating directories as needed. The calibration spec is written into file-level
    /// key-value metadata (key `calibration`) so exported data can be interpreted
    /// without consulting the live config. If the spec cannot be serialized, `{}` is
    /// stored instead.
    ///
    /// # Arguments
    ///
    /// * `asset` - Asset number for the `asset<NNN>` directory.
    /// * `channel` - LabJack channel for the `ch<NN>` directory.
    /// * `file_index` - Part index for the file name, usually from [`next_file_index`].
    /// * `date` - UTC date of the samples, for the date directory.
    /// * `calibration` - Calibration stored in the file metadata.
    /// * `parquet_root` - Root output directory.
    ///
    /// # Panics
    ///
    /// Panics if the directory or file cannot be created, or if the Parquet writer
    /// cannot be set up.
    fn new(
        asset: u32,
        channel: u8,
        file_index: usize,
        date: NaiveDate,
        calibration: CalibrationSpec,
        parquet_root: &Path,
    ) -> Self {
        let dir = parquet_root
            .join(format!("asset{:03}", asset))
            .join(date.format("%Y-%m-%d").to_string())
            .join(format!("ch{:02}", channel));

        fs::create_dir_all(&dir).unwrap();
        let final_path = dir.join(format!("part-{:04}.parquet", file_index));
        let inprogress_path = dir.join(format!("part-{:04}.parquet.inprogress", file_index));

        let schema = Arc::new(parse_message_type(SAMPLE_SCHEMA).unwrap());
        let calibration_json =
            serde_json::to_string(&calibration).unwrap_or_else(|_| "{}".to_string());
        let props = Arc::new(writer_properties_for_calibration(calibration_json));
        let file = fs::File::create(&inprogress_path).unwrap();
        let writer = SerializedFileWriter::new(file, schema, props).unwrap();

        Self {
            writer,
            inprogress_path,
            final_path,
            timestamps: Vec::new(),
            values: Vec::new(),
            max_rows: ROWS_PER_ROW_GROUP,
            first_timestamp_unix_ns: None,
            row_groups_written: 0,
            date,
            asset,
            channel,
            file_index,
            last_timestamp_unix_ns: None,
            opened_at: Instant::now(),
        }
    }

    /// Buffers the leading samples of a run that belong in this file.
    ///
    /// The run's samples are at `first_timestamp_unix_ns`, `first_timestamp_unix_ns +
    /// sample_interval_ns` and so on, one per value. The first one must belong in this
    /// file (see [`Self::accepts`]). The samples are buffered up to the first one that
    /// belongs in another file or the row group limit, whichever comes first (see
    /// [`Self::run_len`]), and the row group is flushed if it is full. This writes the
    /// same rows and row groups as buffering the samples one by one with a rotation
    /// check before each. The first call also records the file's first timestamp,
    /// which [`Self::should_rotate_before`] uses to find the file's rotation window.
    ///
    /// # Arguments
    ///
    /// * `first_timestamp_unix_ns` - Time of the first value, in Unix nanoseconds.
    /// * `sample_interval_ns` - Time between values.
    /// * `rotate_secs` - Rotation window length in seconds.
    /// * `values` - Raw sample values, in time order. Every one of their timestamps
    ///   must fit in an `i64`.
    ///
    /// # Returns
    ///
    /// How many values were buffered: at least 1 unless `values` is empty.
    ///
    /// # Errors
    ///
    /// Returns an error if writing the full row group fails (see [`Self::flush`]).
    /// The file is then unusable and should be dropped without closing it.
    fn write_run(
        &mut self,
        first_timestamp_unix_ns: i64,
        sample_interval_ns: u64,
        rotate_secs: u64,
        values: impl ExactSizeIterator<Item = f64>,
    ) -> Result<usize, DynError> {
        if values.len() == 0 {
            return Ok(0);
        }
        self.first_timestamp_unix_ns
            .get_or_insert(first_timestamp_unix_ns);
        let count = self.run_len(
            first_timestamp_unix_ns,
            sample_interval_ns,
            values.len(),
            rotate_secs,
        );
        // No wrap-around for a valid run: every timestamp fits in an i64, so the
        // interval does too whenever there is more than one sample.
        let step = sample_interval_ns as i64;
        self.timestamps.extend(
            (0..count as i64).map(|k| first_timestamp_unix_ns.wrapping_add(k.wrapping_mul(step))),
        );
        let last = first_timestamp_unix_ns.wrapping_add((count as i64 - 1).wrapping_mul(step));
        self.last_timestamp_unix_ns = self.last_timestamp_unix_ns.max(Some(last));
        self.values.extend(values.take(count));
        if self.timestamps.len() >= self.max_rows {
            self.flush()?;
        }
        Ok(count)
    }

    /// Returns whether a sample belongs in this file.
    ///
    /// It does when it has the file's UTC date and [`Self::should_rotate_before`] is
    /// `false`.
    fn accepts(&self, timestamp_unix_ns: i64, rotate_secs: u64) -> bool {
        self.date == timestamp_ns_to_utc_date(timestamp_unix_ns)
            && !self.should_rotate_before(timestamp_unix_ns, rotate_secs)
    }

    /// Counts how many samples of a run can be written to this file in one go.
    ///
    /// The run starts at `timestamp_unix_ns`, which this file must accept (see
    /// [`Self::accepts`]), and rises by `sample_interval_ns` per sample. The file's
    /// first timestamp must already be recorded. Timestamps only rise, and the file
    /// accepts every timestamp from its first one up to the end of its rotation window
    /// or UTC date, so the accepted samples are a prefix of the run. The count is also
    /// capped at the rows left before the row group is full, so a flush (which can make
    /// [`Self::should_rotate_before`] change its answer) always ends a run.
    ///
    /// Checks the last sample first, which settles the common case of a whole message
    /// inside one window, and otherwise binary searches for the first rejected sample.
    ///
    /// # Arguments
    ///
    /// * `timestamp_unix_ns` - Time of the run's first sample.
    /// * `sample_interval_ns` - Time between samples.
    /// * `max_len` - Samples left in the run. Every one of their timestamps must fit
    ///   in an `i64`.
    /// * `rotate_secs` - Rotation window length in seconds.
    ///
    /// # Returns
    ///
    /// A count between 1 and `max_len`, or 0 when `max_len` is 0.
    fn run_len(
        &self,
        timestamp_unix_ns: i64,
        sample_interval_ns: u64,
        max_len: usize,
        rotate_secs: u64,
    ) -> usize {
        let room = self.max_rows.saturating_sub(self.timestamps.len()).max(1);
        let max_len = max_len.min(room);
        let step = sample_interval_ns as i64;
        let at = |k: usize| timestamp_unix_ns.wrapping_add((k as i64).wrapping_mul(step));
        if max_len <= 1 || self.accepts(at(max_len - 1), rotate_secs) {
            return max_len;
        }
        // Sample `lo` is accepted and sample `hi` is not.
        let (mut lo, mut hi) = (0, max_len - 1);
        while hi - lo > 1 {
            let mid = lo + (hi - lo) / 2;
            if self.accepts(at(mid), rotate_secs) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        hi
    }

    /// Writes the current buffer as a Parquet row group.
    ///
    /// Does nothing when the buffer is empty. Otherwise writes the timestamp and value
    /// columns, closes the row group and clears the buffer. The data is not synced to
    /// disk here; that happens in [`Self::close`].
    ///
    /// # Errors
    ///
    /// Returns an error if the Parquet writer fails to start, write or close the row
    /// group or one of its columns. The buffer is left as it was, and the file should
    /// be treated as broken.
    fn flush(&mut self) -> Result<(), DynError> {
        if self.timestamps.is_empty() {
            return Ok(());
        }
        let mut rg = self.writer.next_row_group()?;

        // column 0: timestamps
        {
            let mut scw = rg.next_column()?.ok_or("missing timestamp column")?;
            let mut cw = scw.untyped();
            if let ColumnWriter::Int64ColumnWriter(typed) = &mut cw {
                typed.write_batch(&self.timestamps, None, None)?;
            }
            scw.close()?;
        }

        // column 1: values
        {
            let mut scw = rg.next_column()?.ok_or("missing value column")?;
            let mut cw = scw.untyped();
            if let ColumnWriter::DoubleColumnWriter(typed) = &mut cw {
                typed.write_batch(&self.values, None, None)?;
            }
            scw.close()?;
        }

        rg.close()?;
        self.row_groups_written += 1;
        self.timestamps.clear();
        self.values.clear();
        Ok(())
    }

    /// Returns whether the next source sample belongs in a new file.
    ///
    /// Files cover aligned windows of source time (see [`rotation_window`]).
    /// Using source time rather than wall-clock time keeps backlog replay
    /// correct: several hours of samples can be consumed in a few seconds.
    ///
    /// # Arguments
    ///
    /// * `timestamp_unix_ns` - Time of the next sample, in Unix nanoseconds.
    /// * `rotate_secs` - Rotation window length in seconds.
    ///
    /// # Returns
    ///
    /// `true` if the file already has [`MAX_ROW_GROUPS_PER_FILE`] row groups, if the
    /// sample is earlier than the file's first sample, or if it falls in a different
    /// rotation window. `false` for an empty file otherwise.
    fn should_rotate_before(&self, timestamp_unix_ns: i64, rotate_secs: u64) -> bool {
        if self.row_groups_written >= MAX_ROW_GROUPS_PER_FILE {
            return true;
        }

        let Some(first_timestamp_unix_ns) = self.first_timestamp_unix_ns else {
            return false;
        };
        if timestamp_unix_ns < first_timestamp_unix_ns {
            return true;
        }

        rotation_window(timestamp_unix_ns, rotate_secs)
            != rotation_window(first_timestamp_unix_ns, rotate_secs)
    }

    /// Flushes buffered rows, writes the footer, syncs, and publishes the file.
    ///
    /// The data and the rename are both flushed to disk before returning, so a
    /// caller that acks JetStream messages afterwards cannot lose them to a
    /// power cut. The steps are: write remaining rows, write the footer, fsync the
    /// file, rename `.parquet.inprogress` to `.parquet`, then fsync the directory.
    ///
    /// A failed directory fsync is logged but does not fail the close; see
    /// [`sync_directory_after_publish`] for why.
    ///
    /// # Returns
    ///
    /// The final `.parquet` path.
    ///
    /// # Errors
    ///
    /// Returns an error if writing the remaining rows or the footer, syncing the file,
    /// or renaming it fails. The file then keeps its `.inprogress` name, so it is never
    /// read and is quarantined at the next start.
    fn close(mut self) -> Result<PathBuf, DynError> {
        self.flush()?;
        let file = self.writer.into_inner()?;
        file.sync_all()?;
        drop(file);
        fs::rename(&self.inprogress_path, &self.final_path)?;
        if let Some(dir) = self.final_path.parent() {
            sync_directory_after_publish(dir);
        }
        Ok(self.final_path)
    }
}

/// Fsyncs the directory of a file that has just been renamed into place.
///
/// A failure is logged and otherwise ignored. By the time this runs the file's
/// contents, footer included, have been fsynced and the rename has succeeded, so
/// readers already see a complete `.parquet` file. Reporting the close as failed at
/// this point would leave its messages unacked, and JetStream would redeliver them
/// into a second file, duplicating every sample in the archive. Treating it as a
/// success risks less: the rename can only be lost if power fails before the
/// filesystem commits it on its own (a few seconds on ext4), and even then the
/// complete file survives under its `.inprogress` name and is kept by
/// [`quarantine_incomplete_files`] rather than deleted.
///
/// # Arguments
///
/// * `dir` - Directory holding the published file.
///
/// # Returns
///
/// `true` if the directory was synced, `false` if opening or syncing it failed.
fn sync_directory_after_publish(dir: &Path) -> bool {
    match fs::File::open(dir).and_then(|d| d.sync_all()) {
        Ok(()) => true,
        Err(err) => {
            eprintln!(
                "[logger] Published file in {} but failed to fsync the directory: {err}",
                dir.display()
            );
            false
        }
    }
}

/// Renames unfinished writer files under `root` so they are kept but never read.
///
/// A crash or power loss can leave a `.parquet.inprogress` file without a Parquet
/// footer. Every such file, in any subdirectory, is renamed to
/// `<name>.unfinished.quarantined-<unix_ms>-<n>`. The original bytes are preserved for
/// diagnosis. The quarantined name still starts with `part-<NNNN>`, so
/// [`next_file_index`] skips that index and later data goes to a new part. The samples
/// themselves come back through JetStream redelivery, because their messages were
/// never acked. Completed `.parquet` files are not opened or checked.
///
/// # Arguments
///
/// * `root` - Parquet output root. A missing directory is not an error.
///
/// # Returns
///
/// The new paths of the quarantined files.
///
/// # Errors
///
/// Returns an error if a directory cannot be read, a file type cannot be determined,
/// or a rename fails. Files renamed before the error stay renamed.
fn quarantine_incomplete_files(root: &Path) -> io::Result<Vec<PathBuf>> {
    // Walks `dir` recursively, renaming unfinished files and appending their new paths.
    fn visit(dir: &Path, quarantined: &mut Vec<PathBuf>, stamp: u128) -> io::Result<()> {
        if !dir.exists() {
            return Ok(());
        }

        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if entry.file_type()?.is_dir() {
                visit(&path, quarantined, stamp)?;
                continue;
            }

            let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            if !name.ends_with(".parquet.inprogress") {
                continue;
            }

            let quarantine_name = format!(
                "{name}.unfinished.quarantined-{stamp}-{}",
                quarantined.len()
            );
            let quarantine_path = path.with_file_name(quarantine_name);
            fs::rename(&path, &quarantine_path)?;
            quarantined.push(quarantine_path);
        }
        Ok(())
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let mut quarantined = Vec::new();
    visit(root, &mut quarantined, stamp)?;
    Ok(quarantined)
}

/// Scans a channel/day directory to find the next available Parquet file index.
///
/// Every entry whose name starts with `part-<number>` counts, including
/// `.inprogress` and quarantined files, so a new file never reuses their index. The
/// directory is created if it does not exist.
///
/// # Arguments
///
/// * `parquet_root` - Root output directory.
/// * `asset` - Asset number for the `asset<NNN>` directory.
/// * `channel` - LabJack channel for the `ch<NN>` directory.
/// * `date` - UTC date for the date directory.
///
/// # Returns
///
/// One more than the highest existing part index, or `1` for an empty directory.
///
/// # Panics
///
/// Panics if the directory cannot be created or read.
fn next_file_index(parquet_root: &Path, asset: u32, channel: u8, date: NaiveDate) -> usize {
    let dir = parquet_root
        .join(format!("asset{:03}", asset))
        .join(date.format("%Y-%m-%d").to_string())
        .join(format!("ch{:02}", channel));

    std::fs::create_dir_all(&dir).unwrap();
    let mut max_idx = 0;
    for entry in std::fs::read_dir(&dir).unwrap().flatten() {
        if let Some(num) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.strip_prefix("part-"))
            .and_then(|name| name.split('.').next())
            .and_then(|value| value.parse::<usize>().ok())
        {
            max_idx = max_idx.max(num);
        }
    }
    max_idx + 1
}

/// Converts source identity text into a durable consumer-name token.
///
/// ASCII letters and digits are lowercased and kept, as are `-` and `_`. Whitespace,
/// `.` and `/` become `-`. Every other character is dropped. Leading and trailing `-`
/// are trimmed.
///
/// # Arguments
///
/// * `raw` - Identity text such as a box ID or source ID.
///
/// # Returns
///
/// The token, or `unknown` if nothing is left.
///
/// # Examples
///
/// ```text
/// sanitize_consumer_token("MU1 Box.A") == "mu1-box-a"
/// sanitize_consumer_token(" ..! ")     == "unknown"
/// ```
fn sanitize_consumer_token(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else if ch.is_whitespace() || ch == '.' || ch == '/' {
            out.push('-');
        }
    }

    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        "unknown".to_string()
    } else {
        out
    }
}

/// Builds the durable JetStream consumer name for one archived channel.
///
/// The name is `archiver-<box>-<source_type>-<source_id>-<channel>-current`, with each
/// part passed through [`sanitize_consumer_token`]. Missing values default to
/// `unknown-box`, `labjack` and the LabJack name. The channel number is not
/// zero-padded.
///
/// # Arguments
///
/// * `cfg` - Archiver config supplying the identity fields.
/// * `channel` - LabJack channel number.
///
/// # Examples
///
/// ```text
/// box_id = "box-01", source_type = None, source_id = "MU1", channel = 8
///   -> "archiver-box-01-labjack-mu1-8-current"
/// ```
fn archiver_consumer_name(cfg: &SampleConfig, channel: u8) -> String {
    format!(
        "archiver-{}-{}-{}-{}-current",
        sanitize_consumer_token(cfg.box_id.as_deref().unwrap_or("unknown-box")),
        sanitize_consumer_token(cfg.source_type.as_deref().unwrap_or("labjack")),
        sanitize_consumer_token(
            cfg.source_id
                .as_deref()
                .unwrap_or(cfg.labjack_name.as_str())
        ),
        channel
    )
}

/// Files closed while handling one payload.
///
/// The writer task uses it to decide whether pending messages can be acked (a file
/// closed) or must be left for redelivery (a close failed).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct CloseOutcome {
    /// Files closed and published successfully.
    closed: usize,
    /// Files whose close failed.
    failed: usize,
    /// Latest sample time (Unix nanoseconds) in the files closed successfully.
    newest_closed_ns: Option<i64>,
}

impl CloseOutcome {
    /// Closes a file with [`ParquetLogger::close`] and counts the result with
    /// [`Self::record`], keeping its latest sample time when the close succeeds.
    ///
    /// # Arguments
    ///
    /// * `logger` - File to close.
    /// * `channel` - Channel of the file, for the log message.
    /// * `file_index` - Part index of the file, for the log message.
    fn close(&mut self, logger: ParquetLogger, channel: u8, file_index: usize) {
        let newest = logger.last_timestamp_unix_ns;
        let closed_before = self.closed;
        self.record(logger.close(), channel, file_index);
        if self.closed > closed_before {
            self.newest_closed_ns = self.newest_closed_ns.max(newest);
        }
    }

    /// Counts and logs the result of one [`ParquetLogger::close`] call.
    ///
    /// # Arguments
    ///
    /// * `result` - Result returned by the close.
    /// * `channel` - Channel of the file, for the log message.
    /// * `file_index` - Part index of the file, for the log message.
    fn record(&mut self, result: Result<PathBuf, DynError>, channel: u8, file_index: usize) {
        match result {
            Ok(path) => {
                self.closed += 1;
                println!("[logger] Closed {}", path.display());
            }
            Err(err) => {
                self.failed += 1;
                eprintln!(
                    "[logger] Failed to finalize channel {channel:02} part {file_index}: {err}"
                );
            }
        }
    }
}

/// Decodes one FlatBuffer scan payload and writes its samples to Parquet.
///
/// The payload contains the first sample timestamp plus a fixed interval, so
/// this function reconstructs each sample timestamp and rotates files at
/// aligned source-time windows and UTC date changes. The returned outcome tells
/// the caller which buffered JetStream messages are now safe to ack.
///
/// Before each sample, the open file is closed and a new one opened (with the next
/// free part index) when there is no open file, when the sample's UTC date differs
/// from the file's, or when [`ParquetLogger::should_rotate_before`] says so. A single
/// payload can therefore close a file part way through. The check is made once per run
/// of samples rather than once per sample: [`ParquetLogger::write_run`] buffers, in one
/// go, as many of the following samples as the open file accepts. The files and row
/// groups are the same as with a check per sample.
///
/// Sequence gaps and resets are logged but do not stop the write. A payload that is
/// not a valid FlatBuffer `Scan` is logged and writes nothing. If a sample timestamp
/// overflows, the rest of that payload is dropped. If closing a file or writing a row
/// group fails, the failure is counted in the outcome and the rest of the payload is
/// skipped, since the message will be redelivered.
///
/// # Arguments
///
/// * `payload` - FlatBuffer `Scan` bytes from one JetStream message.
/// * `channel` - LabJack channel the payload belongs to.
/// * `asset` - Asset number for output paths.
/// * `parquet_root` - Root output directory.
/// * `active_calibration` - Calibration stored in any file opened here.
/// * `rotate_secs` - Rotation window length in seconds.
/// * `logger` - Open file of the channel, if any; replaced when the file rotates.
/// * `file_index` - Part index of the open file; updated when a new file is opened.
/// * `last_sequence` - Sequence number of the previous scan, for gap detection;
///   updated to this scan's sequence.
///
/// # Returns
///
/// How many files were closed and how many closes failed while writing this payload.
///
/// # Panics
///
/// Panics if a new file cannot be created (see [`ParquetLogger::new`] and
/// [`next_file_index`]).
fn process_scan_payload(
    payload: &[u8],
    channel: u8,
    asset: u32,
    parquet_root: &Path,
    active_calibration: &CalibrationSpec,
    rotate_secs: u64,
    logger: &mut Option<ParquetLogger>,
    file_index: &mut usize,
    last_sequence: &mut Option<u64>,
) -> CloseOutcome {
    let mut outcome = CloseOutcome::default();
    if let Ok(scan) = flatbuffers::root::<sampler::Scan>(payload) {
        let sequence = scan.sequence();
        match *last_sequence {
            Some(previous) if sequence == previous + 1 => {}
            Some(previous) if sequence > previous + 1 => {
                eprintln!(
                    "[logger] Channel {channel:02} sequence gap: expected {}, got {}",
                    previous + 1,
                    sequence
                );
            }
            Some(previous) if sequence <= previous => {
                println!(
                    "[logger] Channel {channel:02} sequence reset/new run: previous {}, current {}",
                    previous, sequence
                );
            }
            _ => {}
        }
        *last_sequence = Some(sequence);

        if let Some(vals) = scan.values() {
            let first_sample_unix_ns = scan.first_sample_unix_ns();
            let sample_interval_ns = scan.sample_interval_ns();
            let representable =
                representable_samples(first_sample_unix_ns, sample_interval_ns, vals.len());

            let mut index = 0;
            while index < vals.len() {
                let timestamp_unix_ns = match sample_timestamp_ns(
                    first_sample_unix_ns,
                    sample_interval_ns,
                    index,
                ) {
                    Ok(ts) => ts,
                    Err(err) => {
                        eprintln!(
                            "[logger] Channel {channel:02} timestamp overflow at sequence {} sample {}: {}",
                            sequence, index, err
                        );
                        break;
                    }
                };

                if !logger
                    .as_ref()
                    .is_some_and(|l| l.accepts(timestamp_unix_ns, rotate_secs))
                {
                    let sample_date = timestamp_ns_to_utc_date(timestamp_unix_ns);
                    if let Some(l) = logger.take() {
                        outcome.close(l, channel, *file_index);
                        if outcome.failed > 0 {
                            // This message stays unacked and is redelivered whole,
                            // so writing the rest of it now would store those
                            // samples twice.
                            return outcome;
                        }
                    }
                    *file_index = next_file_index(parquet_root, asset, channel, sample_date);
                    *logger = Some(ParquetLogger::new(
                        asset,
                        channel,
                        *file_index,
                        sample_date,
                        active_calibration.clone(),
                        parquet_root,
                    ));
                }

                let Some(log) = logger.as_mut() else {
                    break;
                };
                // Sample `index` fitted, so `representable` is above it; the run
                // stops before the first timestamp that would overflow.
                let run = representable.saturating_sub(index).max(1);
                let written = log.write_run(
                    timestamp_unix_ns,
                    sample_interval_ns,
                    rotate_secs,
                    vals.iter().skip(index).take(run),
                );
                let len = match written {
                    Ok(len) => len,
                    Err(err) => {
                        // The half-written file is dropped without a footer. It keeps
                        // its `.inprogress` name, is quarantined at the next start, and
                        // its samples come back through redelivery.
                        outcome.record(Err(err), channel, *file_index);
                        *logger = None;
                        return outcome;
                    }
                };
                index += len;
            }
        }
    } else {
        eprintln!("[logger] Channel {channel:02} received invalid FlatBuffer payload");
    }
    outcome
}

/// Acks messages whose samples are all inside closed, synced Parquet files.
///
/// Drains `pending`. A failed ack is counted and logged, not retried; JetStream
/// redelivers that message after `ack_wait`, so its samples are written a second time
/// into a later file.
///
/// # Arguments
///
/// * `pending` - Messages to ack; empty on return.
/// * `channel` - Channel number, for the log message.
async fn ack_messages(pending: &mut Vec<jetstream::Message>, channel: u8) {
    let mut failures = 0usize;
    for msg in pending.drain(..) {
        if msg.ack().await.is_err() {
            failures += 1;
        }
    }
    if failures > 0 {
        eprintln!(
            "[logger] Failed to ack {failures} JetStream message(s) for channel {channel:02}; they will be redelivered"
        );
    }
}

/// Closes the open file (if any) and settles the messages it holds.
///
/// On success the pending messages are acked. On failure they are dropped
/// without an ack, so JetStream redelivers them after `ack_wait` and they are
/// written again into a new file. With no open file, the pending messages are acked.
///
/// # Arguments
///
/// * `logger` - Open file of the channel; `None` on return.
/// * `pending` - Messages whose samples are in the open file; empty on return.
/// * `channel` - Channel number, for log messages.
/// * `file_index` - Part index of the open file, for log messages.
async fn close_and_settle(
    logger: &mut Option<ParquetLogger>,
    pending: &mut Vec<jetstream::Message>,
    channel: u8,
    file_index: usize,
) -> CloseOutcome {
    let mut outcome = CloseOutcome::default();
    if let Some(l) = logger.take() {
        outcome.close(l, channel, file_index);
    }
    if outcome.failed > 0 {
        eprintln!(
            "[logger] Leaving {} message(s) for channel {channel:02} unacked for redelivery",
            pending.len()
        );
        pending.clear();
    } else {
        ack_messages(pending, channel).await;
    }
    outcome
}

/// How a channel writer answers flush requests (see [`spawn_channel_logger`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FlushPolicy {
    /// An open file younger than this is left open by a flush, so repeated requests
    /// cannot cut the archive into tiny files. The reply then reports the coverage
    /// of the files closed before it.
    min_file_age: Duration,
    /// Longest wait for samples up to the requested time, still on their way
    /// through JetStream, before the file is closed anyway.
    catch_up: Duration,
}

impl Default for FlushPolicy {
    /// [`FLUSH_MIN_FILE_AGE`] and [`FLUSH_CATCH_UP`].
    fn default() -> Self {
        Self {
            min_file_age: FLUSH_MIN_FILE_AGE,
            catch_up: FLUSH_CATCH_UP,
        }
    }
}

/// Minimum age of an open file before a flush closes it (5 s).
const FLUSH_MIN_FILE_AGE: Duration = Duration::from_secs(5);
/// Longest wait for samples up to a flush's time to arrive (5 s).
const FLUSH_CATCH_UP: Duration = Duration::from_secs(5);
/// Longest wait for every channel writer to answer one flush request (8 s). The
/// exporter waits 10 s for the reply.
const FLUSH_REPLY_TIMEOUT: Duration = Duration::from_secs(8);

/// One flush request handed to a channel's writer task.
struct FlushCommand {
    /// Time (Unix nanoseconds) the export needs data up to.
    until_ns: i64,
    /// Where the writer sends its report.
    reply: oneshot::Sender<ChannelFlushReport>,
}

/// A flush request waiting in a writer task for its samples to arrive.
struct FlushWaiter {
    /// Time (Unix nanoseconds) the export needs data up to.
    until_ns: i64,
    /// When the writer stops waiting and flushes anyway.
    deadline: tokio::time::Instant,
    /// Where the writer sends its report.
    reply: oneshot::Sender<ChannelFlushReport>,
}

/// Closes a channel's open file for a flush request, exactly as a rotation does.
///
/// The file is closed with [`close_and_settle`]: footer written, fsynced, renamed to
/// `.parquet` and its messages acked. The next sample opens a new file with the next
/// part index in the same rotation window, and that file closes at the window's end
/// as usual, so the rotation schedule is unchanged. A file younger than
/// `min_file_age` is left open.
///
/// # Arguments
///
/// * `logger` - Open file of the channel, if any; `None` on return when closed.
/// * `pending` - Messages whose samples are in the open file.
/// * `channel` - Channel number, for log messages.
/// * `file_index` - Part index of the open file.
/// * `min_file_age` - Minimum age of a file to close.
/// * `closed_through` - Latest sample time in the channel's closed files; raised
///   when the file is closed.
///
/// # Returns
///
/// What happened to the open file.
async fn flush_open_file(
    logger: &mut Option<ParquetLogger>,
    pending: &mut Vec<jetstream::Message>,
    channel: u8,
    file_index: usize,
    min_file_age: Duration,
    closed_through: &mut Option<i64>,
) -> FlushOutcome {
    match logger.as_ref() {
        None => FlushOutcome::NoOpenFile,
        Some(open) if open.opened_at.elapsed() < min_file_age => FlushOutcome::YoungFile,
        Some(_) => {
            let outcome = close_and_settle(logger, pending, channel, file_index).await;
            *closed_through = (*closed_through).max(outcome.newest_closed_ns);
            if outcome.failed > 0 {
                FlushOutcome::CloseFailed
            } else {
                FlushOutcome::Closed
            }
        }
    }
}

/// Asks the given channel writers to flush and collects their reports.
///
/// Every writer is asked at once. A channel without a writer is reported as
/// [`FlushOutcome::NoWriter`], and one that does not answer within `timeout` as
/// [`FlushOutcome::Timeout`], both without coverage.
///
/// # Arguments
///
/// * `asset` - Asset of the archiver, for the reply.
/// * `writers` - Requested channels, each with its writer's flush sender if it runs.
/// * `until_ns` - Time (Unix nanoseconds) the export needs data up to.
/// * `timeout` - Longest wait for all writers.
async fn gather_flush(
    asset: u32,
    writers: Vec<(u8, Option<mpsc::Sender<FlushCommand>>)>,
    until_ns: i64,
    timeout: Duration,
) -> FlushReply {
    let reports = writers.into_iter().map(|(channel, sender)| async move {
        let lost = |outcome| ChannelFlushReport {
            channel,
            covered_until_ns: None,
            outcome,
        };
        let Some(sender) = sender else {
            return lost(FlushOutcome::NoWriter);
        };
        let (reply, answer) = oneshot::channel();
        let asked = async {
            sender
                .send(FlushCommand { until_ns, reply })
                .await
                .map_err(|_| ())?;
            answer.await.map_err(|_| ())
        };
        match tokio::time::timeout(timeout, asked).await {
            Ok(Ok(report)) => report,
            Ok(Err(())) => lost(FlushOutcome::NoWriter),
            Err(_) => lost(FlushOutcome::Timeout),
        }
    });
    FlushReply::from_channels(asset, futures_util::future::join_all(reports).await)
}

/// Answers one flush request from the exporter.
///
/// The request is refused when it is not valid JSON or names another asset.
/// Otherwise the requested channels (all configured ones when it names none) are
/// flushed with [`gather_flush`], with the requested time capped at now, and the
/// reply is sent once every writer has answered or [`FLUSH_REPLY_TIMEOUT`] has passed.
/// Runs in its own task, so the main loop keeps serving config changes meanwhile.
///
/// # Arguments
///
/// * `payload` - JSON [`FlushRequest`].
/// * `cfg` - Current archiver configuration.
/// * `active` - Running channel writers.
///
/// # Returns
///
/// A future that yields the reply to send.
fn start_flush(
    payload: &[u8],
    cfg: &SampleConfig,
    active: &HashMap<u8, ChannelLogger>,
) -> impl std::future::Future<Output = FlushReply> + Send + 'static {
    let asset = cfg.asset_number;
    let request = serde_json::from_slice::<FlushRequest>(payload);
    let refused = match &request {
        Err(err) => Some(format!("invalid flush request: {err}")),
        Ok(req) if req.asset.is_some_and(|a| a != asset) => Some(format!(
            "this archiver writes asset {asset}, not {}",
            req.asset.unwrap_or_default()
        )),
        Ok(_) => None,
    };
    let now_ns = Utc::now().timestamp_nanos_opt().unwrap_or(i64::MAX);
    let (writers, until_ns) = match request {
        Ok(req) if refused.is_none() => {
            let channels = if req.channels.is_empty() {
                cfg.channels.clone()
            } else {
                req.channels
            };
            let writers = channels
                .into_iter()
                .map(|channel| {
                    let sender = active
                        .get(&channel)
                        .filter(|logger| !logger.handle.is_finished())
                        .map(|logger| logger.flush_tx.clone());
                    (channel, sender)
                })
                .collect();
            (writers, req.until_ns.unwrap_or(now_ns).min(now_ns))
        }
        _ => (Vec::new(), now_ns),
    };
    async move {
        match refused {
            Some(error) => FlushReply::refused(asset, error),
            None => gather_flush(asset, writers, until_ns, FLUSH_REPLY_TIMEOUT).await,
        }
    }
}

/// Builds the flush request subject for a configuration (see
/// [`subjects::archive_flush_subject`]).
fn flush_subject(cfg: &SampleConfig) -> String {
    subjects::archive_flush_subject(
        &cfg.nats_subject,
        Some(cfg.asset_number),
        cfg.site_id.as_deref(),
        cfg.box_id.as_deref(),
        Some(&cfg.labjack_name),
        cfg.source_type.as_deref(),
        cfg.source_id.as_deref(),
    )
}

/// Subscribes to a flush subject, logging instead of failing.
///
/// Without the subscription the archiver still archives; exports then only see
/// closed files.
async fn subscribe_flush(
    client: &async_nats::Client,
    subject: &str,
) -> Option<async_nats::Subscriber> {
    match client.subscribe(subject.to_string()).await {
        Ok(sub) => {
            println!("[logger] Listening for flush requests on {subject}");
            Some(sub)
        }
        Err(err) => {
            eprintln!("[logger] Cannot subscribe to flush requests on {subject}: {err}");
            None
        }
    }
}

/// How often each writer task saves its replay-guard checkpoint (60 s).
const CHECKPOINT_INTERVAL: Duration = Duration::from_secs(60);

/// Skipped messages between two progress lines while the replay guard is skipping.
const SKIP_LOG_EVERY: u64 = 10_000;

/// Reads the replay-guard settings.
///
/// `ARCHIVER_REPLAY_GUARD=off` (also `0`, `false` or `no`) turns the guard off.
/// Otherwise checkpoints live in `ARCHIVER_STATE_DIR`, or in `.archiver-state` under
/// the Parquet root when that is not set.
///
/// # Arguments
///
/// * `parquet_root` - Root output directory.
///
/// # Returns
///
/// The checkpoint directory, or `None` when the guard is off.
fn replay_state_dir_from_env(parquet_root: &Path) -> Option<PathBuf> {
    replay_state_dir(
        env_nonempty("ARCHIVER_REPLAY_GUARD").as_deref(),
        env_nonempty("ARCHIVER_STATE_DIR").as_deref(),
        parquet_root,
    )
}

/// Pure part of [`replay_state_dir_from_env`].
fn replay_state_dir(
    guard: Option<&str>,
    dir: Option<&str>,
    parquet_root: &Path,
) -> Option<PathBuf> {
    if guard.is_some_and(|v| {
        matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "off" | "0" | "false" | "no"
        )
    }) {
        return None;
    }
    Some(
        dir.map(PathBuf::from)
            .unwrap_or_else(|| parquet_root.join(".archiver-state")),
    )
}

/// Durable consumer name used when the base consumer filters on another subject.
///
/// The base name gets `-f` and an FNV-1a hash of the subject, so each subject gets
/// its own stable consumer and no consumer's filter is ever changed in place.
///
/// # Examples
///
/// ```text
/// filtered_consumer_name("archiver-mu1-labjack-lj2-8-current", "avenars.i69.mu1.lj2.live.ch08")
///     -> "archiver-mu1-labjack-lj2-8-current-f<8 hex digits>"
/// ```
fn filtered_consumer_name(base: &str, subject: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in subject.bytes() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{base}-f{hash:08x}")
}

/// Replay protection for one channel writer.
///
/// JetStream can lose a durable consumer's progress (an empty or missing consumer state
/// file after a power cut) and then deliver the whole stream again. This keeps the
/// archiver's own checkpoint of the consumer's ack floor per stream and subject (see
/// [`replay_guard`]) and acks messages at or below it without writing them.
struct ReplayState {
    /// Skips messages at or below the trusted checkpoint.
    guard: ReplayGuard,
    /// Checkpoint file; `None` when the guard is off.
    path: Option<PathBuf>,
    /// Stream name, stored in the checkpoint.
    stream: String,
    /// Stream creation time in Unix nanoseconds, stored in the checkpoint.
    stream_created_unix_ns: i64,
    /// Channel subject, stored in the checkpoint.
    subject: String,
    /// Floor last written to the checkpoint file.
    saved: u64,
    /// When the checkpoint was last refreshed.
    last_refresh: Instant,
}

impl ReplayState {
    /// Loads the checkpoint for a channel and compares it with the consumer.
    ///
    /// A checkpoint that does not match the stream as it is now is ignored with a log
    /// line (see [`replay_guard::trusted_floor`]). If the consumer's ack floor is below a
    /// trusted checkpoint, JetStream has lost the consumer's progress; that is logged
    /// and the messages up to the checkpoint will be skipped.
    ///
    /// # Arguments
    ///
    /// * `state_dir` - Checkpoint directory, or `None` when the guard is off.
    /// * `stream` - Stream info as fetched when the channel started.
    /// * `subject` - Channel subject.
    /// * `consumer_name` - Durable consumer name, for log lines.
    /// * `consumer_ack_floor` - The consumer's ack floor stream sequence.
    fn attach(
        state_dir: Option<&Path>,
        stream: &jetstream::stream::Info,
        subject: &str,
        consumer_name: &str,
        consumer_ack_floor: u64,
    ) -> Self {
        let stream_created_unix_ns = stream.created.unix_timestamp_nanos() as i64;
        let mut state = Self {
            guard: ReplayGuard::new(0),
            path: state_dir
                .map(|dir| replay_guard::checkpoint_path(dir, &stream.config.name, subject)),
            stream: stream.config.name.clone(),
            stream_created_unix_ns,
            subject: subject.to_string(),
            saved: 0,
            last_refresh: Instant::now(),
        };
        let Some(path) = state.path.as_deref() else {
            return state;
        };
        match replay_guard::load(path) {
            Ok(None) => {}
            Ok(Some(checkpoint)) => match replay_guard::trusted_floor(
                &checkpoint,
                &state.stream,
                stream_created_unix_ns,
                stream.state.last_sequence,
                subject,
            ) {
                Ok(floor) => {
                    state.saved = floor;
                    state.guard = ReplayGuard::new(floor);
                    if consumer_ack_floor < floor {
                        eprintln!(
                            "[logger] Consumer '{consumer_name}' ack floor {consumer_ack_floor} is behind the archiver checkpoint {floor} for {subject}: JetStream lost the consumer's progress. Messages up to stream sequence {floor} are already archived and will be acked without writing."
                        );
                    }
                }
                Err(reason) => eprintln!(
                    "[logger] Ignoring replay checkpoint {}: {reason}",
                    path.display()
                ),
            },
            Err(err) => eprintln!(
                "[logger] Ignoring unreadable replay checkpoint {}: {err}",
                path.display()
            ),
        }
        state
    }

    /// Logs the first skipped message of a run and then every [`SKIP_LOG_EVERY`].
    fn note_skip(&self, channel: u8, stream_seq: u64) {
        let skipped = self.guard.skipped_in_run();
        if skipped == 1 {
            eprintln!(
                "[logger] Channel {channel:02}: stream sequence {stream_seq} is at or below the archiver checkpoint {}; acking already-archived messages without writing them",
                self.guard.floor()
            );
        } else if skipped.is_multiple_of(SKIP_LOG_EVERY) {
            eprintln!(
                "[logger] Channel {channel:02}: skipped {skipped} already-archived message(s) so far"
            );
        }
    }

    /// Logs the end of a run of skipped messages, if one was in progress.
    fn end_skip_run(&mut self, channel: u8) {
        if let Some(run) = self.guard.take_run() {
            eprintln!(
                "[logger] Channel {channel:02}: skipped {} already-archived message(s), stream sequences {}..={}",
                run.count, run.first, run.last
            );
        }
    }

    /// Saves the consumer's ack floor as the new checkpoint if it has moved up.
    ///
    /// Without `force` this runs at most once per [`CHECKPOINT_INTERVAL`]. Failures are
    /// logged; the old checkpoint stays valid, only less recent.
    ///
    /// # Arguments
    ///
    /// * `consumer` - The channel's durable consumer.
    /// * `channel` - Channel number, for log lines.
    /// * `force` - Refresh now, regardless of the interval.
    async fn checkpoint(
        &mut self,
        consumer: &mut jetstream::consumer::PullConsumer,
        channel: u8,
        force: bool,
    ) {
        if self.path.is_none() || (!force && self.last_refresh.elapsed() < CHECKPOINT_INTERVAL) {
            return;
        }
        self.last_refresh = Instant::now();
        let floor = match consumer.info().await {
            Ok(info) => info.ack_floor.stream_sequence,
            Err(err) => {
                eprintln!(
                    "[logger] Channel {channel:02}: cannot read consumer info for the replay checkpoint: {err}"
                );
                return;
            }
        };
        if floor <= self.saved {
            return;
        }
        let Some(path) = self.path.clone() else {
            return;
        };
        let checkpoint = replay_guard::Checkpoint {
            stream: self.stream.clone(),
            stream_created_unix_ns: self.stream_created_unix_ns,
            subject: self.subject.clone(),
            archived_through_seq: floor,
        };
        match tokio::task::spawn_blocking(move || replay_guard::save(&path, &checkpoint)).await {
            Ok(Ok(())) => {
                self.saved = floor;
                self.guard.raise(floor);
            }
            Ok(Err(err)) => {
                eprintln!("[logger] Channel {channel:02}: cannot save the replay checkpoint: {err}")
            }
            Err(err) => {
                eprintln!("[logger] Channel {channel:02}: replay checkpoint task failed: {err}")
            }
        }
    }
}

/// Consumer settings that let acks wait until a file is closed.
///
/// `ack_wait` must outlast one full rotation window plus the idle-close delay,
/// or JetStream would redeliver messages that are still waiting in an open file. It is
/// set to three rotation windows plus [`IDLE_CLOSE_AFTER`] plus 120 seconds of margin
/// (18 minutes for a 300 second window). The consumer uses explicit acks and
/// [`CONSUMER_MAX_ACK_PENDING`].
///
/// # Arguments
///
/// * `consumer_name` - Durable consumer name.
/// * `subject` - Subject the consumer filters on.
/// * `rotate_secs` - Rotation window length in seconds.
fn archiver_consumer_config(consumer_name: &str, subject: &str, rotate_secs: u64) -> pull::Config {
    pull::Config {
        durable_name: Some(consumer_name.to_string()),
        filter_subject: subject.to_string(),
        ack_policy: jetstream::consumer::AckPolicy::Explicit,
        ack_wait: Duration::from_secs(rotate_secs.saturating_mul(3))
            + IDLE_CLOSE_AFTER
            + Duration::from_secs(120),
        max_ack_pending: CONSUMER_MAX_ACK_PENDING,
        ..Default::default()
    }
}

/// Starts the durable pull consumer and writer task for one channel.
///
/// The returned [`ChannelLogger`] lets the config watcher update calibration
/// metadata or gracefully stop and respawn the task when identity changes.
///
/// The consumer is created with [`archiver_consumer_config`] if it does not exist. An
/// existing consumer whose `ack_wait` or `max_ack_pending` differs is updated in place.
/// An existing consumer that filters on a different subject is left alone, and the
/// consumer named by [`filtered_consumer_name`] is used instead.
///
/// Messages at or below the replay-guard checkpoint are acked without being written
/// (see [`ReplayState`]), and the checkpoint is refreshed from the consumer's ack floor
/// every [`CHECKPOINT_INTERVAL`] and when the task ends.
///
/// The spawned task reads messages and writes them with [`process_scan_payload`],
/// holding each message unacked until its file is closed. It closes the open file and
/// settles its messages (see [`close_and_settle`]) when:
///
/// * [`MAX_PENDING_ACKS_PER_FILE`] messages are waiting,
/// * no data has arrived for [`IDLE_CLOSE_AFTER`] (checked every
///   [`IDLE_CHECK_INTERVAL`]),
/// * a different calibration arrives, so the next file carries the new metadata,
/// * the task ends because of a stop request, a consumer error, the end of the
///   message stream, or the calibration sender being dropped,
/// * a flush request arrives (see [`FlushCommand`] and [`flush_open_file`]). The
///   writer first waits, up to `flush_policy.catch_up`, until it has written a sample
///   at or after the requested time, so samples still in flight on JetStream are
///   included. It does not wait when no data has arrived for [`IDLE_CLOSE_AFTER`]. A
///   file younger than `flush_policy.min_file_age` is left open. The report carries
///   the latest sample time in the files this task has closed.
///
/// If attaching the message stream fails, the task logs the error and ends at once. A
/// panic inside the task (for example an output directory that cannot be created) also
/// ends it. In both cases `main` sees the task as finished and restarts the channel on
/// its next health check.
///
/// # Arguments
///
/// * `js` - Local JetStream context.
/// * `stream_name` - Stream that holds the channel subject.
/// * `consumer_name` - Durable consumer name, from [`archiver_consumer_name`].
/// * `subject` - Channel subject to filter on.
/// * `asset` - Asset number for output paths.
/// * `channel` - LabJack channel number.
/// * `rotate_secs` - Rotation window length in seconds.
/// * `calibration` - Initial calibration for the channel.
/// * `parquet_root` - Root output directory.
/// * `state_dir` - Directory for replay-guard checkpoints (see [`ReplayState`]);
///   `None` turns the guard off.
/// * `flush_policy` - How flush requests are answered.
///
/// # Errors
///
/// Returns an error if the stream cannot be found, or the consumer cannot be created,
/// fetched or updated.
async fn spawn_channel_logger(
    js: jetstream::Context,
    stream_name: String,
    consumer_name: String,
    subject: String,
    asset: u32,
    channel: u8,
    rotate_secs: u64,
    calibration: CalibrationSpec,
    parquet_root: PathBuf,
    state_dir: Option<PathBuf>,
    flush_policy: FlushPolicy,
) -> Result<ChannelLogger, DynError> {
    let stream = js.get_stream(stream_name.as_str()).await?;
    let mut durable_name = consumer_name.clone();
    let mut consumer: jetstream::consumer::PullConsumer = stream
        .get_or_create_consumer(
            durable_name.as_str(),
            archiver_consumer_config(&durable_name, &subject, rotate_secs),
        )
        .await?;
    // A durable consumer's filter is never changed in place. Updating it keeps the
    // old delivery position, so messages on the new subject below that position would
    // be skipped, and not updating it would leave the channel reading the old subject.
    // A consumer named after the new subject starts cleanly instead.
    let existing_filter = consumer.cached_info().config.filter_subject.clone();
    if existing_filter != subject {
        durable_name = filtered_consumer_name(&consumer_name, &subject);
        eprintln!(
            "[logger] Consumer '{}' filters on '{}', not {}; using consumer '{}' for the new subject",
            consumer_name, existing_filter, subject, durable_name
        );
        consumer = stream
            .get_or_create_consumer(
                durable_name.as_str(),
                archiver_consumer_config(&durable_name, &subject, rotate_secs),
            )
            .await?;
    }
    let desired = archiver_consumer_config(&durable_name, &subject, rotate_secs);
    // Durable consumers created by earlier versions keep their old ack_wait
    // and max_ack_pending. Both are editable in place, and the delivery
    // position is untouched, so no data is replayed or skipped.
    let existing = consumer.cached_info().config.clone();
    if existing.ack_wait != desired.ack_wait || existing.max_ack_pending != desired.max_ack_pending
    {
        consumer = stream.update_consumer(desired.clone()).await?;
        println!(
            "[logger] Updated consumer '{}': ack_wait {:?} -> {:?}, max_ack_pending {} -> {}",
            durable_name,
            existing.ack_wait,
            desired.ack_wait,
            existing.max_ack_pending,
            desired.max_ack_pending
        );
    }

    let mut replay = ReplayState::attach(
        state_dir.as_deref(),
        stream.cached_info(),
        &subject,
        &durable_name,
        consumer.cached_info().ack_floor.stream_sequence,
    );

    let logger_subject = subject.clone();
    let logger_consumer_name = durable_name.clone();
    let (calibration_tx, mut calibration_rx) = watch::channel(calibration.clone());
    let (stop_tx, mut stop_rx) = oneshot::channel();
    let (flush_tx, mut flush_rx) = mpsc::channel::<FlushCommand>(16);
    let calibration_for_task = calibration.clone();
    let handle = tokio::spawn(async move {
        let mut consumer = consumer;
        let mut messages = match consumer.messages().await {
            Ok(messages) => messages,
            Err(err) => {
                eprintln!(
                    "[logger] Failed to attach JetStream consumer '{}' for {}: {}",
                    logger_consumer_name, logger_subject, err
                );
                return;
            }
        };
        println!(
            "[logger] Attached JetStream consumer '{}' to {}",
            logger_consumer_name, logger_subject
        );

        // Files are opened by data and rotated by source time. This ticker only
        // closes a file that has stopped receiving data; it never opens one,
        // so it cannot race the source-time rotation or leave empty parts.
        let mut idle_check = tokio::time::interval(IDLE_CHECK_INTERVAL);
        idle_check.tick().await;
        let mut logger: Option<ParquetLogger> = None;
        let mut file_index =
            next_file_index(&parquet_root, asset, channel, Utc::now().date_naive());
        let mut active_calibration = calibration_for_task;
        let mut last_sequence: Option<u64> = None;
        // Messages whose samples are in the open file, with their payloads dropped.
        let mut pending: Vec<jetstream::Message> = Vec::new();
        let mut last_data = Instant::now();
        // Latest sample time in the files this task has closed.
        let mut closed_through: Option<i64> = None;
        let mut flush_waiters: Vec<FlushWaiter> = Vec::new();

        loop {
            if !flush_waiters.is_empty() {
                let written =
                    closed_through.max(logger.as_ref().and_then(|l| l.last_timestamp_unix_ns));
                let now = tokio::time::Instant::now();
                let ready = last_data.elapsed() >= IDLE_CLOSE_AFTER
                    || flush_waiters
                        .iter()
                        .any(|w| written >= Some(w.until_ns) || now >= w.deadline);
                if ready {
                    let outcome = flush_open_file(
                        &mut logger,
                        &mut pending,
                        channel,
                        file_index,
                        flush_policy.min_file_age,
                        &mut closed_through,
                    )
                    .await;
                    println!(
                        "[logger] Flush on channel {channel:02}: {outcome:?}, data on disk up to {}",
                        closed_through
                            .map_or("nothing yet".to_string(), archive_flush::ns_to_rfc3339)
                    );
                    for waiter in flush_waiters.drain(..) {
                        let _ = waiter.reply.send(ChannelFlushReport {
                            channel,
                            covered_until_ns: closed_through,
                            outcome,
                        });
                    }
                }
            }
            let next_deadline = flush_waiters
                .iter()
                .map(|w| w.deadline)
                .min()
                .unwrap_or_else(|| tokio::time::Instant::now() + Duration::from_secs(3600));

            tokio::select! {
                maybe = messages.next() => {
                    match maybe {
                        Some(Ok(msg)) => {
                            let stream_seq = msg.info().map(|info| info.stream_sequence).unwrap_or(0);
                            if replay.guard.is_archived(stream_seq) {
                                replay.note_skip(channel, stream_seq);
                                // A failed ack only means the message comes back and
                                // is skipped again.
                                let _ = msg.ack().await;
                                continue;
                            }
                            replay.end_skip_run(channel);
                            last_data = Instant::now();
                            let outcome = process_scan_payload(
                                &msg.payload,
                                channel,
                                asset,
                                &parquet_root,
                                &active_calibration,
                                rotate_secs,
                                &mut logger,
                                &mut file_index,
                                &mut last_sequence,
                            );
                            closed_through = closed_through.max(outcome.newest_closed_ns);
                            if outcome.failed > 0 {
                                // Let JetStream redeliver everything that was in
                                // the failed file, including this message.
                                eprintln!(
                                    "[logger] Leaving {} message(s) for channel {channel:02} unacked for redelivery",
                                    pending.len() + 1
                                );
                                pending.clear();
                            } else {
                                if outcome.closed > 0 {
                                    // Earlier messages are entirely inside the
                                    // closed file. This one may have samples in
                                    // the new file too, so it waits.
                                    ack_messages(&mut pending, channel).await;
                                }
                                // Only the reply subject is needed to ack. The payload
                                // is a slice of the connection's shared read buffer, so
                                // holding it until the file closes would keep a
                                // window's worth of raw messages in memory next to
                                // the decoded samples.
                                let mut msg = msg;
                                msg.message.payload = Default::default();
                                pending.push(msg);
                            }
                            if pending.len() >= MAX_PENDING_ACKS_PER_FILE {
                                let outcome = close_and_settle(&mut logger, &mut pending, channel, file_index).await;
                                closed_through = closed_through.max(outcome.newest_closed_ns);
                            }
                        }
                        Some(Err(err)) => {
                            eprintln!(
                                "[logger] JetStream consumer '{}' error on {}: {}",
                                logger_consumer_name, logger_subject, err
                            );
                            break;
                        }
                        None => {
                            eprintln!(
                                "[logger] JetStream consumer '{}' ended for {}",
                                logger_consumer_name, logger_subject
                            );
                            break;
                        }
                    }
                }
                _ = idle_check.tick() => {
                    replay.checkpoint(&mut consumer, channel, false).await;
                    if logger.is_some() && last_data.elapsed() >= IDLE_CLOSE_AFTER {
                        println!(
                            "[logger] No data on channel {channel:02} for {}s; closing the open file.",
                            IDLE_CLOSE_AFTER.as_secs()
                        );
                        let outcome = close_and_settle(&mut logger, &mut pending, channel, file_index).await;
                        closed_through = closed_through.max(outcome.newest_closed_ns);
                    }
                }
                Some(command) = flush_rx.recv() => {
                    flush_waiters.push(FlushWaiter {
                        until_ns: command.until_ns,
                        deadline: tokio::time::Instant::now() + flush_policy.catch_up,
                        reply: command.reply,
                    });
                }
                _ = tokio::time::sleep_until(next_deadline), if !flush_waiters.is_empty() => {}
                changed = calibration_rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                    let updated = calibration_rx.borrow().clone();
                    if updated != active_calibration {
                        // The next sample opens a new file carrying the new
                        // calibration metadata.
                        let outcome = close_and_settle(&mut logger, &mut pending, channel, file_index).await;
                        closed_through = closed_through.max(outcome.newest_closed_ns);
                        println!(
                            "[logger] Calibration updated for channel {channel:02}; rotating file."
                        );
                        active_calibration = updated;
                    }
                }
                _ = &mut stop_rx => {
                    println!("[logger] Graceful stop requested for channel {channel:02}");
                    break;
                }
            }
        }

        let outcome = close_and_settle(&mut logger, &mut pending, channel, file_index).await;
        closed_through = closed_through.max(outcome.newest_closed_ns);
        for waiter in flush_waiters.drain(..) {
            let _ = waiter.reply.send(ChannelFlushReport {
                channel,
                covered_until_ns: closed_through,
                outcome: if outcome.failed > 0 {
                    FlushOutcome::CloseFailed
                } else {
                    FlushOutcome::Closed
                },
            });
        }
        replay.end_skip_run(channel);
        replay.checkpoint(&mut consumer, channel, true).await;
    });

    Ok(ChannelLogger {
        handle,
        stop_tx: Some(stop_tx),
        calibration_tx,
        flush_tx,
        calibration,
        subject,
        stream_name,
        consumer_name,
        asset,
        rotate_secs,
    })
}

/// Computes the Unix timestamp for a sample index within a FlatBuffer scan.
///
/// # Arguments
///
/// * `first_sample_unix_ns` - Time of the scan's first sample, in Unix nanoseconds.
/// * `sample_interval_ns` - Time between samples, in nanoseconds.
/// * `index` - Zero-based sample index within the scan.
///
/// # Returns
///
/// `first_sample_unix_ns + sample_interval_ns * index`, in Unix nanoseconds.
///
/// # Errors
///
/// Returns an error if the result does not fit in an `i64`.
///
/// # Examples
///
/// ```text
/// sample_timestamp_ns(1_000, 500_000, 3) == Ok(1_501_000)
/// ```
fn sample_timestamp_ns(
    first_sample_unix_ns: u64,
    sample_interval_ns: u64,
    index: usize,
) -> Result<i64, String> {
    let timestamp = (first_sample_unix_ns as u128)
        .checked_add((sample_interval_ns as u128).saturating_mul(index as u128))
        .ok_or_else(|| "sample timestamp overflowed u128".to_string())?;
    i64::try_from(timestamp).map_err(|_| "sample timestamp exceeds i64 range".to_string())
}

/// Counts the leading samples of a scan whose timestamps fit in an `i64`.
///
/// These are exactly the indices for which [`sample_timestamp_ns`] succeeds.
///
/// # Arguments
///
/// * `first_sample_unix_ns` - Time of the scan's first sample, in Unix nanoseconds.
/// * `sample_interval_ns` - Time between samples, in nanoseconds.
/// * `count` - Number of samples in the scan.
fn representable_samples(
    first_sample_unix_ns: u64,
    sample_interval_ns: u64,
    count: usize,
) -> usize {
    let Some(headroom) = (i64::MAX as u64).checked_sub(first_sample_unix_ns) else {
        return 0;
    };
    if sample_interval_ns == 0 {
        return count;
    }
    let last_index = headroom / sample_interval_ns;
    usize::try_from(last_index).map_or(count, |last| count.min(last.saturating_add(1)))
}

/// Converts a Unix nanosecond timestamp to its UTC calendar date.
///
/// # Arguments
///
/// * `timestamp_unix_ns` - Time in Unix nanoseconds.
///
/// # Examples
///
/// ```text
/// timestamp_ns_to_utc_date(1_754_395_200_000_000_000) == 2025-08-05
/// ```
fn timestamp_ns_to_utc_date(timestamp_unix_ns: i64) -> NaiveDate {
    DateTime::<Utc>::from_timestamp_nanos(timestamp_unix_ns).date_naive()
}

#[tokio::main]
/// Starts the archiver service and reacts to configuration updates.
///
/// Startup, in order:
///
/// 1. Quarantines unfinished files under `PARQUET_DIR` (see
///    [`quarantine_incomplete_files`]).
/// 2. Connects to local NATS with `NATS_CREDS_FILE` and opens (or creates) the config KV
///    bucket.
/// 3. If central mirroring is configured, copies the central config once (a failure is
///    logged, not fatal) and later starts [`run_central_kv_sync`] in the background.
/// 4. Loads the config from `CFG_KEY` and starts one writer per enabled channel with
///    [`spawn_channel_logger`].
///
/// It then loops until Ctrl-C or the end of the KV watch:
///
/// * Every 5 seconds it restarts any channel whose writer task has finished or is
///   missing (for example after a consumer error or a failed start).
/// * On a KV put it parses the new config (invalid values are logged and ignored),
///   stops writers for removed channels, restarts writers whose subject, stream,
///   consumer name, asset or `rotate_secs` changed, sends calibration-only changes to
///   the running writer, and starts writers for new channels. Delete and purge events
///   are ignored.
///
/// On exit it stops every writer, which closes its file and acks its messages.
///
/// # Errors
///
/// Returns an error if `NATS_SERVERS` is invalid, if quarantining fails, if the
/// credentials cannot be loaded or the NATS connection fails, if the KV bucket cannot
/// be opened or created, if the central server list is invalid, if the config key is
/// missing or does not parse, if the KV watch cannot be started, if any initial channel
/// writer fails to start, or if listening for Ctrl-C fails.
async fn main() -> Result<(), DynError> {
    let servers = nats_config::servers_from_env()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let parquet_root =
        PathBuf::from(std::env::var("PARQUET_DIR").unwrap_or_else(|_| "parquet".into()));
    for path in quarantine_incomplete_files(&parquet_root)? {
        eprintln!(
            "[logger] Quarantined unfinished Parquet writer file: {}",
            path.display()
        );
    }
    let state_dir = replay_state_dir_from_env(&parquet_root);
    match &state_dir {
        Some(dir) => println!("[logger] Replay guard checkpoints in {}", dir.display()),
        None => println!("[logger] Replay guard is off (ARCHIVER_REPLAY_GUARD)"),
    }

    let creds_path = std::env::var("NATS_CREDS_FILE").unwrap_or_else(|_| "apt.creds".into());
    let sample_opts = ConnectOptions::with_credentials_file(creds_path.clone())
        .await
        .map_err(|e| format!("Failed to load creds: {}", e))?;

    let nc = sample_opts
        .connect(servers)
        .await
        .map_err(|e| format!("NATS connect failed: {}", e))?;

    println!("Connected to sample NATS via creds!");
    let client = nc.clone();
    let js = nats_config::jetstream_context(nc);

    // Load the config from local KV, mirroring it from central NATS first if configured.
    let bucket = std::env::var("CFG_BUCKET").unwrap_or_else(|_| "avenabox".into());
    let key = std::env::var("CFG_KEY").unwrap_or_else(|_| "labjackd.config.macbook".into());
    let store = ensure_kv_bucket(&js, bucket.as_str()).await?;
    let central_sync_cfg = central_kv_sync_config_from_env(&creds_path)?;
    if let Some(sync_cfg) = central_sync_cfg.as_ref() {
        if let Err(err) = mirror_central_kv_once(sync_cfg, &store, &key).await {
            eprintln!("[logger] Initial central-to-local KV mirror failed: {err}");
        }
    }
    let entry = store.entry(key.as_str()).await?.ok_or("KV key not found")?;

    let nested = serde_json::from_slice::<NestedConfig>(&entry.value)?;
    let mut cfg: SampleConfig = sample_config_from_nested(nested);

    println!("[logger] Loaded config: {:?}", cfg);

    // Create channel loggers and watch KV changes in the main task so
    // shutdown can wait for every active Parquet writer to close.
    let mut watch = store.watch(key.as_str()).await?;
    let mut active: HashMap<u8, ChannelLogger> = HashMap::new();
    if let Some(sync_cfg) = central_sync_cfg {
        tokio::spawn(run_central_kv_sync(sync_cfg, store.clone(), key.clone()));
    }

    // initial subscriptions
    for ch in &cfg.channels {
        let subject = subjects::live_labjack_channel_subject(
            &cfg.nats_subject,
            cfg.asset_number,
            *ch,
            cfg.site_id.as_deref(),
            cfg.box_id.as_deref(),
            Some(&cfg.labjack_name),
            cfg.source_type.as_deref(),
            cfg.source_id.as_deref(),
        );
        let calibration = cfg.calibrations.get(ch).cloned().unwrap_or_default();
        let consumer_name = archiver_consumer_name(&cfg, *ch);
        let h = spawn_channel_logger(
            js.clone(),
            cfg.nats_stream.clone(),
            consumer_name,
            subject,
            cfg.asset_number,
            *ch,
            cfg.rotate_secs,
            calibration,
            parquet_root.clone(),
            state_dir.clone(),
            FlushPolicy::default(),
        )
        .await?;
        active.insert(*ch, h);
    }

    let mut flush_subject_name = flush_subject(&cfg);
    let mut flush_sub = subscribe_flush(&client, &flush_subject_name).await;

    println!("[logger] Watching KV for config changes...");
    let shutdown = tokio::signal::ctrl_c();
    tokio::pin!(shutdown);
    let mut health_check = tokio::time::interval(Duration::from_secs(5));
    // Skip the immediate first tick; initial channel setup just completed.
    health_check.tick().await;

    loop {
        let entry = tokio::select! {
            signal = &mut shutdown => {
                signal?;
                println!("[logger] Shutdown signal received.");
                break;
            }
            request = async {
                match flush_sub.as_mut() {
                    Some(sub) => sub.next().await,
                    None => std::future::pending().await,
                }
            } => {
                let Some(request) = request else {
                    eprintln!("[logger] Flush subscription ended; resubscribing.");
                    flush_sub = subscribe_flush(&client, &flush_subject_name).await;
                    continue;
                };
                let Some(reply_to) = request.reply.clone() else {
                    eprintln!("[logger] Ignoring flush request without a reply subject");
                    continue;
                };
                let reply = start_flush(&request.payload, &cfg, &active);
                let client = client.clone();
                tokio::spawn(async move {
                    let reply = reply.await;
                    match serde_json::to_vec(&reply) {
                        Ok(body) => {
                            if let Err(err) = client.publish(reply_to, body.into()).await {
                                eprintln!("[logger] Failed to send flush reply: {err}");
                            }
                        }
                        Err(err) => eprintln!("[logger] Failed to encode flush reply: {err}"),
                    }
                });
                continue;
            }
            event = watch.next() => {
                match event {
                    Some(Ok(entry)) => entry,
                    Some(Err(err)) => {
                        eprintln!("[logger] KV watch error: {err}");
                        continue;
                    }
                    None => {
                        eprintln!("[logger] KV watch ended; shutting down writers.");
                        break;
                    }
                }
            }
            _ = health_check.tick() => {
                let restart_channels: Vec<u8> = cfg
                    .channels
                    .iter()
                    .copied()
                    .filter(|channel| {
                        active
                            .get(channel)
                            .map(|logger| logger.handle.is_finished())
                            .unwrap_or(true)
                    })
                    .collect();

                for channel in restart_channels {
                    if let Some(logger) = active.remove(&channel) {
                        eprintln!(
                            "[logger] Channel {channel:02} writer ended; restarting it."
                        );
                        logger.stop().await;
                    } else {
                        eprintln!(
                            "[logger] Channel {channel:02} writer is missing; starting it."
                        );
                    }

                    let subject = subjects::live_labjack_channel_subject(
                        &cfg.nats_subject,
                        cfg.asset_number,
                        channel,
                        cfg.site_id.as_deref(),
                        cfg.box_id.as_deref(),
                        Some(&cfg.labjack_name),
                        cfg.source_type.as_deref(),
                        cfg.source_id.as_deref(),
                    );
                    let consumer_name = archiver_consumer_name(&cfg, channel);
                    let calibration = cfg
                        .calibrations
                        .get(&channel)
                        .cloned()
                        .unwrap_or_default();
                    match spawn_channel_logger(
                        js.clone(),
                        cfg.nats_stream.clone(),
                        consumer_name,
                        subject,
                        cfg.asset_number,
                        channel,
                        cfg.rotate_secs,
                        calibration,
                        parquet_root.clone(),
                        state_dir.clone(),
                        FlushPolicy::default(),
                    )
                    .await
                    {
                        Ok(logger) => {
                            active.insert(channel, logger);
                        }
                        Err(err) => {
                            eprintln!(
                                "[logger] Failed to restart channel {channel:02}: {err}"
                            );
                        }
                    }
                }
                continue;
            }
        };

        if entry.operation != Operation::Put {
            continue;
        }
        let new_cfg = match serde_json::from_slice::<NestedConfig>(&entry.value)
            .map(sample_config_from_nested)
        {
            Ok(config) => config,
            Err(err) => {
                eprintln!("[logger] Ignoring invalid KV config update: {err}");
                continue;
            }
        };
        println!("[logger] KV config update detected: {:?}", new_cfg);

        let removed_channels: Vec<u8> = active
            .keys()
            .copied()
            .filter(|channel| !new_cfg.channels.contains(channel))
            .collect();
        for channel in removed_channels {
            if let Some(logger) = active.remove(&channel) {
                println!("[logger] Gracefully removing channel {channel}");
                logger.stop().await;
            }
        }

        for channel in &new_cfg.channels {
            let subject = subjects::live_labjack_channel_subject(
                &new_cfg.nats_subject,
                new_cfg.asset_number,
                *channel,
                new_cfg.site_id.as_deref(),
                new_cfg.box_id.as_deref(),
                Some(&new_cfg.labjack_name),
                new_cfg.source_type.as_deref(),
                new_cfg.source_id.as_deref(),
            );
            let consumer_name = archiver_consumer_name(&new_cfg, *channel);
            let calibration = new_cfg
                .calibrations
                .get(channel)
                .cloned()
                .unwrap_or_default();

            let mut needs_respawn = !active.contains_key(channel);
            if let Some(logger) = active.get_mut(channel) {
                needs_respawn = logger.subject != subject
                    || logger.stream_name != new_cfg.nats_stream
                    || logger.consumer_name != consumer_name
                    || logger.asset != new_cfg.asset_number
                    || logger.rotate_secs != new_cfg.rotate_secs;
                if logger.calibration != calibration && !needs_respawn {
                    if logger.calibration_tx.send(calibration.clone()).is_ok() {
                        logger.calibration = calibration.clone();
                    } else {
                        needs_respawn = true;
                    }
                }
            }

            if !needs_respawn {
                continue;
            }
            if let Some(logger) = active.remove(channel) {
                println!("[logger] Gracefully restarting channel {channel}");
                logger.stop().await;
            } else {
                println!("[logger] Adding channel {channel}");
            }

            match spawn_channel_logger(
                js.clone(),
                new_cfg.nats_stream.clone(),
                consumer_name,
                subject,
                new_cfg.asset_number,
                *channel,
                new_cfg.rotate_secs,
                calibration,
                parquet_root.clone(),
                state_dir.clone(),
                FlushPolicy::default(),
            )
            .await
            {
                Ok(logger) => {
                    active.insert(*channel, logger);
                }
                Err(err) => {
                    eprintln!("[logger] Failed to start channel {channel}: {err}");
                }
            }
        }
        cfg = new_cfg;
        let subject = flush_subject(&cfg);
        if subject != flush_subject_name {
            if let Some(mut old) = flush_sub.take() {
                let _ = old.unsubscribe().await;
            }
            flush_subject_name = subject;
            flush_sub = subscribe_flush(&client, &flush_subject_name).await;
        }
    }

    println!("[logger] Closing {} channel writer(s)...", active.len());
    for (_, logger) in active {
        logger.stop().await;
    }
    println!("[logger] Shutdown complete.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_nats::TestNats;
    use parquet::file::reader::{FileReader, SerializedFileReader};
    use uuid::Uuid;

    impl ParquetLogger {
        /// Buffers one timestamped value and flushes when the row group is full:
        /// [`ParquetLogger::write_run`] with a single sample.
        fn write_row(&mut self, timestamp_unix_ns: i64, val: f64) -> Result<(), DynError> {
            self.write_run(timestamp_unix_ns, 0, 1, std::iter::once(val))
                .map(|_| ())
        }
    }

    /// Returns a unique, not yet created directory under the system temp directory.
    fn temporary_parquet_root(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("rust-ljm-{name}-{}", Uuid::new_v4()))
    }

    /// A closed file is renamed to `.parquet` and reads back with its one row.
    #[test]
    fn completed_writer_is_atomically_published_and_readable() {
        let root = temporary_parquet_root("finalize");
        let date = NaiveDate::from_ymd_opt(2026, 8, 5).expect("valid date");
        let mut logger = ParquetLogger::new(1001, 11, 1, date, CalibrationSpec::default(), &root);
        logger
            .write_row(1_754_395_200_000_000_000, 1.25)
            .expect("row should buffer");

        let final_path = logger.close().expect("writer should finalize");
        assert!(final_path.exists());
        assert!(!final_path.with_extension("parquet.inprogress").exists());

        let file = fs::File::open(&final_path).expect("final file should open");
        let reader = SerializedFileReader::new(file).expect("final file should be readable");
        assert_eq!(reader.metadata().file_metadata().num_rows(), 1);
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// A writer failure during close is returned as an error instead of panicking, and
    /// the file is not published.
    #[test]
    fn failed_close_returns_error_and_leaves_file_unpublished() {
        let root = temporary_parquet_root("failed-close");
        let date = NaiveDate::from_ymd_opt(2026, 8, 5).expect("valid date");
        let mut logger = ParquetLogger::new(1001, 11, 1, date, CalibrationSpec::default(), &root);
        logger
            .write_row(1_754_395_200_000_000_000, 1.25)
            .expect("row should buffer");
        // Finishing the writer early makes the buffered row group fail to write.
        logger.writer.finish().expect("footer should write");
        let inprogress_path = logger.inprogress_path.clone();
        let final_path = logger.final_path.clone();

        let mut outcome = CloseOutcome::default();
        outcome.record(logger.close(), 11, 1);
        assert_eq!(
            outcome,
            CloseOutcome {
                closed: 0,
                failed: 1,
                newest_closed_ns: None
            }
        );
        assert!(inprogress_path.exists());
        assert!(!final_path.exists());
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// A failed row group write mid-payload is counted as a failure, drops the broken
    /// file and skips the rest of the payload.
    #[test]
    fn failed_row_group_write_is_reported_and_stops_the_payload() {
        let root = temporary_parquet_root("failed-flush");
        let first_ns = 1_754_395_200_000_000_000_u64;
        let date = timestamp_ns_to_utc_date(first_ns as i64);
        let mut logger = ParquetLogger::new(1001, 3, 1, date, CalibrationSpec::default(), &root);
        logger
            .write_row(first_ns as i64, 0.5)
            .expect("row should buffer");
        logger.max_rows = 2;
        logger.writer.finish().expect("footer should write");
        let mut logger = Some(logger);
        let mut file_index = 1;
        let mut last_sequence = None;

        let payload = scan_payload(first_ns + 1_000, 1_000, 7, &[1.0, 2.0, 3.0]);
        let outcome = process_scan_payload(
            &payload,
            3,
            1001,
            &root,
            &CalibrationSpec::default(),
            300,
            &mut logger,
            &mut file_index,
            &mut last_sequence,
        );
        assert_eq!(
            outcome,
            CloseOutcome {
                closed: 0,
                failed: 1,
                newest_closed_ns: None
            }
        );
        assert!(logger.is_none());
        assert_eq!(
            file_index, 1,
            "no new file should be opened for the rest of the payload"
        );
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// A directory that cannot be synced is reported but does not panic.
    #[test]
    fn directory_sync_failure_is_reported_without_failing() {
        let root = temporary_parquet_root("dir-sync");
        fs::create_dir_all(&root).expect("temporary directory should be creatable");
        assert!(sync_directory_after_publish(&root));
        assert!(!sync_directory_after_publish(&root.join("missing")));
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// Rotation happens at aligned window edges, on backwards time and at the row group cap.
    #[test]
    fn writer_rotates_at_aligned_source_windows_and_before_row_group_limit() {
        let root = temporary_parquet_root("source-rotation");
        let date = NaiveDate::from_ymd_opt(2026, 8, 18).expect("valid date");
        // 2026-08-18 00:05:00 UTC is a five-minute boundary.
        let window_start = 1_787_011_500_000_000_000_i64;
        assert_eq!(window_start % 300_000_000_000, 0);
        let start = window_start + 10_000_000_000;
        let mut logger = ParquetLogger::new(1001, 0, 1, date, CalibrationSpec::default(), &root);
        logger.write_row(start, 1.0).expect("row should buffer");

        // Same window: no rotation, even 289.999 s after the first sample.
        assert!(!logger.should_rotate_before(window_start + 299_999_999_999, 300));
        // Next aligned window starts only 290 s after the first sample.
        assert!(logger.should_rotate_before(window_start + 300_000_000_000, 300));
        // Time going backwards always starts a new file.
        assert!(logger.should_rotate_before(start - 1, 300));

        logger.row_groups_written = MAX_ROW_GROUPS_PER_FILE;
        assert!(logger.should_rotate_before(start + 1, 300));

        let _ = logger.close().expect("writer should finalize");
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// Window indices are floor multiples of the period since the epoch.
    #[test]
    fn rotation_windows_align_to_epoch_multiples() {
        assert_eq!(rotation_window(0, 300), 0);
        assert_eq!(rotation_window(299_999_999_999, 300), 0);
        assert_eq!(rotation_window(300_000_000_000, 300), 1);
        assert_eq!(rotation_window(-1, 300), -1);
        // A zero period must not divide by zero.
        assert_eq!(rotation_window(5_000_000_000, 0), 5);
    }

    /// A zstd, delta-encoded file holds one row group and reads back exactly.
    #[test]
    fn compressed_file_round_trips_exactly_through_the_exporter_reader() {
        use parquet::basic::{Compression, Encoding};
        use parquet::record::RowAccessor;

        let root = temporary_parquet_root("round-trip");
        let date = NaiveDate::from_ymd_opt(2026, 9, 14).expect("valid date");
        let mut logger = ParquetLogger::new(1001, 8, 1, date, CalibrationSpec::default(), &root);
        let start = 1_789_401_600_000_000_000_i64;
        let rows = 60_000; // 30 s at 2 kHz
        let expected: Vec<(i64, f64)> = (0..rows)
            .map(|i| {
                // 16-bit ADC steps around 3.72 V, like the live pressure channels.
                let counts = (i * 7919 % 97) as f64;
                (start + i as i64 * 500_000, 3.70 + counts * 0.000_315_6)
            })
            .collect();
        for (ts, v) in &expected {
            logger.write_row(*ts, *v).expect("row should buffer");
        }
        let path = logger.close().expect("writer should finalize");

        let reader = SerializedFileReader::new(fs::File::open(&path).expect("open"))
            .expect("compressed file should be readable");
        let meta = reader.metadata();
        assert_eq!(meta.num_row_groups(), 1);
        let rg = meta.row_group(0);
        assert!(matches!(rg.column(0).compression(), Compression::ZSTD(_)));
        assert!(
            rg.column(0)
                .encodings()
                .contains(&Encoding::DELTA_BINARY_PACKED)
        );
        assert!(rg.column(1).encodings().contains(&Encoding::RLE_DICTIONARY));

        // Read back exactly as the exporter does.
        let actual: Vec<(i64, f64)> = reader
            .get_row_iter(None)
            .expect("row iterator")
            .map(|row| {
                let row = row.expect("row");
                (
                    row.get_long(0).expect("ts"),
                    row.get_double(1).expect("value"),
                )
            })
            .collect();
        assert_eq!(actual, expected);
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// Builds a FlatBuffer scan payload like the streamer publishes.
    fn scan_payload(first_ns: u64, interval_ns: u64, sequence: u64, values: &[f64]) -> Vec<u8> {
        let mut builder = flatbuffers::FlatBufferBuilder::new();
        let values = builder.create_vector(values);
        let scan = sampler::Scan::create(
            &mut builder,
            &sampler::ScanArgs {
                first_sample_unix_ns: first_ns,
                sample_interval_ns: interval_ns,
                actual_scan_rate_hz: 1e9 / interval_ns as f64,
                sequence,
                values: Some(values),
            },
        );
        builder.finish(scan, None);
        builder.finished_data().to_vec()
    }

    /// One test scan: first timestamp, interval and values.
    type TestScan = (u64, u64, Vec<f64>);
    /// Rows of one archived file: timestamp and value.
    type TestRows = Vec<(i64, f64)>;

    /// Groups samples into files with one rotation check per sample, the way the
    /// archiver did before it checked once per run.
    fn files_by_per_sample_check(scans: &[TestScan], rotate_secs: u64) -> Vec<TestRows> {
        let mut files: Vec<(NaiveDate, i64, TestRows)> = Vec::new();
        for (first, interval, values) in scans {
            for (index, v) in values.iter().enumerate() {
                let Ok(ts) = sample_timestamp_ns(*first, *interval, index) else {
                    break;
                };
                let date = timestamp_ns_to_utc_date(ts);
                let rotate = files.last().is_none_or(|(d, start, _)| {
                    *d != date
                        || ts < *start
                        || rotation_window(ts, rotate_secs) != rotation_window(*start, rotate_secs)
                });
                if rotate {
                    files.push((date, ts, Vec::new()));
                }
                files.last_mut().expect("file").2.push((ts, *v));
            }
        }
        files.into_iter().map(|(_, _, rows)| rows).collect()
    }

    /// Rows of every archived file under `root`, in date and part order.
    fn archived_rows(root: &Path) -> Vec<TestRows> {
        use parquet::record::RowAccessor;
        let mut paths = archived_files(root);
        paths.sort();
        paths
            .iter()
            .map(|path| {
                SerializedFileReader::new(fs::File::open(path).expect("open"))
                    .expect("readable")
                    .get_row_iter(None)
                    .expect("row iterator")
                    .map(|row| {
                        let row = row.expect("row");
                        (row.get_long(0).expect("ts"), row.get_double(1).expect("v"))
                    })
                    .collect()
            })
            .collect()
    }

    /// Writing a run at a time splits samples into exactly the files a check per
    /// sample does: across window edges inside a message, a UTC midnight that is not
    /// a window edge, time going backwards, a zero interval and a timestamp overflow.
    #[test]
    fn runs_rotate_exactly_like_a_check_per_sample() {
        let root = temporary_parquet_root("runs");
        // 7 s windows do not divide a day, so midnight falls inside a window.
        let rotate_secs = 7;
        let midnight = 1_789_430_400_000_000_000_u64; // 2026-09-15 00:00:00 UTC
        assert_eq!(midnight % 86_400_000_000_000, 0);
        let mut scans: Vec<TestScan> = Vec::new();
        // 3.7 s messages from 30 s before midnight, crossing several windows each.
        for k in 0..20_u64 {
            let first = midnight - 30_000_000_000 + k * 3_700_000_000;
            let values = (0..100).map(|i| (k * 100 + i) as f64).collect();
            scans.push((first, 37_000_000, values));
        }
        // Time goes backwards, then a message with every sample at one time.
        scans.push((midnight + 1_000_000_000, 450_000_000, vec![-1.0; 40]));
        scans.push((midnight + 30_000_000_000, 0, vec![-2.0; 10]));
        // An empty message, then one whose last two timestamps do not fit in an i64.
        scans.push((midnight + 40_000_000_000, 1_000, Vec::new()));
        scans.push((
            i64::MAX as u64 - 2_500,
            1_000,
            vec![-3.0, -4.0, -5.0, -6.0, -7.0],
        ));

        let mut logger = None;
        let mut file_index = 0;
        let mut last_sequence = None;
        for (sequence, (first, interval, values)) in scans.iter().enumerate() {
            let outcome = process_scan_payload(
                &scan_payload(*first, *interval, sequence as u64, values),
                8,
                1001,
                &root,
                &CalibrationSpec::default(),
                rotate_secs,
                &mut logger,
                &mut file_index,
                &mut last_sequence,
            );
            assert_eq!(outcome.failed, 0);
        }
        logger.take().expect("open file").close().expect("close");

        let expected = files_by_per_sample_check(&scans, rotate_secs);
        assert!(expected.len() > 10, "the scans cross many files");
        assert_eq!(expected.last().expect("file").len(), 3);
        assert_eq!(archived_rows(&root), expected);
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// A run that fills the row group is split there, so row groups keep their size.
    #[test]
    fn runs_split_at_the_row_group_limit() {
        let root = temporary_parquet_root("run-row-groups");
        let first_ns = 1_754_395_200_000_000_000_u64;
        let date = timestamp_ns_to_utc_date(first_ns as i64);
        let mut logger = ParquetLogger::new(1001, 3, 1, date, CalibrationSpec::default(), &root);
        logger.max_rows = 4;
        logger.write_row(first_ns as i64, 0.0).expect("row");
        let mut logger = Some(logger);
        let mut file_index = 1;
        let mut last_sequence = None;
        let values: Vec<f64> = (1..=10).map(f64::from).collect();
        let payload = scan_payload(first_ns + 1_000, 1_000, 0, &values);
        let outcome = process_scan_payload(
            &payload,
            3,
            1001,
            &root,
            &CalibrationSpec::default(),
            300,
            &mut logger,
            &mut file_index,
            &mut last_sequence,
        );
        assert_eq!(outcome, CloseOutcome::default());
        let path = logger.take().expect("open file").close().expect("close");
        let reader =
            SerializedFileReader::new(fs::File::open(&path).expect("open")).expect("readable");
        let sizes: Vec<i64> = reader
            .metadata()
            .row_groups()
            .iter()
            .map(|rg| rg.num_rows())
            .collect();
        assert_eq!(sizes, vec![4, 4, 3]);
        let rows = archived_rows(&root);
        let expected: Vec<(i64, f64)> = (0..=10)
            .map(|i| (first_ns as i64 + i * 1_000, i as f64))
            .collect();
        assert_eq!(rows, vec![expected]);
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// The count of representable samples matches where `sample_timestamp_ns` fails.
    #[test]
    fn representable_samples_matches_timestamp_overflow() {
        let max = i64::MAX as u64;
        for (first, interval, count) in [
            (0, 1_000, 10),
            (max - 2_500, 1_000, 5),
            (max, 1, 3),
            (max, 0, 3),
            (max + 1, 0, 3),
            (0, u64::MAX, 3),
        ] {
            let fitting = (0..count)
                .take_while(|&i| sample_timestamp_ns(first, interval, i).is_ok())
                .count();
            assert_eq!(
                representable_samples(first, interval, count),
                fitting,
                "first {first} interval {interval}"
            );
        }
    }

    /// End-to-end check against a real NATS server:
    /// an existing consumer with the old settings is updated in place, messages
    /// stay unacked until their file is closed, and files split at aligned
    /// windows. Run with `AVENA_TEST_NATS_URL=nats://127.0.0.1:4222`.
    #[tokio::test]
    #[ignore = "needs a JetStream-enabled nats-server; set AVENA_TEST_NATS_URL"]
    async fn archiver_defers_acks_until_file_close_on_real_nats() {
        let Ok(url) = std::env::var("AVENA_TEST_NATS_URL") else {
            return;
        };
        let client = async_nats::connect(url)
            .await
            .expect("connect to test NATS");
        let js = jetstream::new(client);
        let stream_name = format!("test-{}", Uuid::new_v4().simple());
        let subject = format!("{stream_name}.ch08");
        let stream = js
            .create_stream(jetstream::stream::Config {
                name: stream_name.clone(),
                subjects: vec![format!("{stream_name}.>")],
                ..Default::default()
            })
            .await
            .expect("create stream");

        // A durable consumer as created by the currently deployed archiver.
        let consumer_name = "archiver-test-current".to_string();
        stream
            .create_consumer(pull::Config {
                durable_name: Some(consumer_name.clone()),
                filter_subject: subject.clone(),
                ack_policy: jetstream::consumer::AckPolicy::Explicit,
                ack_wait: Duration::from_secs(30),
                ..Default::default()
            })
            .await
            .expect("create old-style consumer");

        let root = temporary_parquet_root("nats-integration");
        let logger = spawn_channel_logger(
            js.clone(),
            stream_name.clone(),
            consumer_name.clone(),
            subject.clone(),
            1001,
            8,
            300,
            CalibrationSpec::default(),
            root.clone(),
            None,
            FlushPolicy::default(),
        )
        .await
        .expect("spawn channel logger");

        let mut info_stream = js.get_stream(&stream_name).await.expect("stream");
        let info = info_stream
            .consumer_info(&consumer_name)
            .await
            .expect("consumer info");
        let expected = archiver_consumer_config(&consumer_name, &subject, 300);
        assert_eq!(
            info.config.ack_wait, expected.ack_wait,
            "ack_wait updated in place"
        );
        assert_eq!(info.config.max_ack_pending, CONSUMER_MAX_ACK_PENDING);

        // Five 1 s messages at 100 Hz, all inside one aligned window.
        let interval = 10_000_000_u64;
        let window = 1_790_000_100_u64 / 300 * 300; // an aligned five-minute boundary, in seconds
        let base = (window + 100) * 1_000_000_000;
        let values = vec![3.72; 100];
        for k in 0..5_u64 {
            js.publish(
                subject.clone(),
                scan_payload(base + k * 1_000_000_000, interval, k, &values).into(),
            )
            .await
            .expect("publish")
            .await
            .expect("stored");
        }

        async fn pending_of(s: &mut jetstream::stream::Stream, name: &str) -> (usize, u64) {
            let info = s.consumer_info(name).await.expect("consumer info");
            (info.num_ack_pending, info.num_pending)
        }
        let mut waited = 0;
        while pending_of(&mut info_stream, &consumer_name).await != (5, 0) && waited < 50 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            waited += 1;
        }
        assert_eq!(
            pending_of(&mut info_stream, &consumer_name).await,
            (5, 0),
            "open file holds its acks"
        );

        // A message in the next window closes the first file and acks its five
        // messages; the new message waits for its own file.
        let next = (window + 300) * 1_000_000_000;
        js.publish(
            subject.clone(),
            scan_payload(next, interval, 5, &values).into(),
        )
        .await
        .expect("publish")
        .await
        .expect("stored");
        waited = 0;
        while pending_of(&mut info_stream, &consumer_name).await != (1, 0) && waited < 50 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            waited += 1;
        }
        assert_eq!(
            pending_of(&mut info_stream, &consumer_name).await,
            (1, 0),
            "closed file's messages acked"
        );

        // Graceful stop closes the second file and acks the rest.
        logger.stop().await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            pending_of(&mut info_stream, &consumer_name).await,
            (0, 0),
            "stop settles every message"
        );

        let mut files: Vec<PathBuf> = Vec::new();
        for day in fs::read_dir(root.join("asset1001")).expect("asset dir") {
            for f in fs::read_dir(day.expect("day").path().join("ch08")).expect("channel dir") {
                files.push(f.expect("file").path());
            }
        }
        files.sort();
        assert_eq!(files.len(), 2, "one file per aligned window: {files:?}");
        let rows: Vec<i64> = files
            .iter()
            .map(|p| {
                SerializedFileReader::new(fs::File::open(p).expect("open"))
                    .expect("readable")
                    .metadata()
                    .file_metadata()
                    .num_rows()
            })
            .collect();
        assert_eq!(rows.iter().sum::<i64>(), 600);

        js.delete_stream(&stream_name).await.expect("delete stream");
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// Every archived Parquet file under `root`, sorted.
    fn archived_files(root: &Path) -> Vec<PathBuf> {
        let mut files = Vec::new();
        let Ok(assets) = fs::read_dir(root) else {
            return files;
        };
        for asset in assets.flatten() {
            if !asset.file_name().to_string_lossy().starts_with("asset") {
                continue;
            }
            for day in fs::read_dir(asset.path()).expect("asset dir").flatten() {
                for ch in fs::read_dir(day.path()).expect("day dir").flatten() {
                    for f in fs::read_dir(ch.path()).expect("channel dir").flatten() {
                        if f.path().extension().is_some_and(|e| e == "parquet") {
                            files.push(f.path());
                        }
                    }
                }
            }
        }
        files.sort();
        files
    }

    /// Polls a consumer until `done` accepts its info, for up to five seconds.
    async fn wait_for_consumer(
        js: &jetstream::Context,
        stream: &str,
        consumer: &str,
        done: impl Fn(&jetstream::consumer::Info) -> bool,
    ) -> jetstream::consumer::Info {
        let s = js.get_stream(stream).await.expect("stream");
        for _ in 0..100 {
            if let Ok(info) = s.consumer_info(consumer).await
                && done(&info)
            {
                return info;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        s.consumer_info(consumer).await.expect("consumer info")
    }

    /// Publishes one 1 s scan of 100 samples starting `offset_s` into an aligned window.
    async fn publish_scan(js: &jetstream::Context, subject: &str, offset_s: u64, seq: u64) {
        let window = 1_790_000_100_u64 / 300 * 300;
        js.publish(
            subject.to_string(),
            scan_payload(
                (window + offset_s) * 1_000_000_000,
                10_000_000,
                seq,
                &[1.5; 100],
            )
            .into(),
        )
        .await
        .expect("publish")
        .await
        .expect("stored");
    }

    /// Reproduces the field replay: after JetStream loses a durable consumer's
    /// progress (here the consumer is deleted and recreated with deliver policy all,
    /// which is what an empty `o.dat` after a power cut amounts to), the whole
    /// stream is delivered again. With the replay guard the old messages are acked
    /// without writing; without it they are archived a second time.
    #[tokio::test]
    async fn replay_guard_skips_already_archived_messages_after_consumer_state_loss() {
        let Some(server) = TestNats::start("replay_guard") else {
            return;
        };
        let js = server.jetstream().await;
        let stream_name = "replay";
        let subject = "avenars.s.b.src.live.ch08";
        js.create_stream(jetstream::stream::Config {
            name: stream_name.into(),
            subjects: vec!["avenars.s.b.src.live.*".into()],
            ..Default::default()
        })
        .await
        .expect("create stream");
        let root = temporary_parquet_root("replay-guard");
        let state_dir = root.join(".archiver-state");
        let consumer = "archiver-test-8-current";
        let spawn = |state: Option<PathBuf>| {
            spawn_channel_logger(
                js.clone(),
                stream_name.into(),
                consumer.into(),
                subject.into(),
                1001,
                8,
                300,
                CalibrationSpec::default(),
                root.clone(),
                state,
                FlushPolicy::default(),
            )
        };

        // First run archives three messages into one file.
        for k in 0..3 {
            publish_scan(&js, subject, 10 + k, k).await;
        }
        let logger = spawn(Some(state_dir.clone())).await.expect("spawn");
        wait_for_consumer(&js, stream_name, consumer, |i| i.num_ack_pending == 3).await;
        logger.stop().await;
        let info = wait_for_consumer(&js, stream_name, consumer, |i| {
            i.ack_floor.stream_sequence == 3
        })
        .await;
        assert_eq!(info.ack_floor.stream_sequence, 3);
        assert_eq!(archived_files(&root).len(), 1);
        // A quick restart saves the checkpoint at the consumer's ack floor.
        spawn(Some(state_dir.clone()))
            .await
            .expect("spawn")
            .stop()
            .await;
        let path = replay_guard::checkpoint_path(&state_dir, stream_name, subject);
        let saved = replay_guard::load(&path).expect("readable").expect("saved");
        assert_eq!(saved.archived_through_seq, 3);

        // JetStream loses the consumer's progress; new data arrives meanwhile.
        js.get_stream(stream_name)
            .await
            .expect("stream")
            .delete_consumer(consumer)
            .await
            .expect("delete consumer");
        publish_scan(&js, subject, 310, 3).await;

        let logger = spawn(Some(state_dir.clone())).await.expect("spawn");
        wait_for_consumer(&js, stream_name, consumer, |i| {
            i.ack_floor.stream_sequence == 3 && i.num_ack_pending == 1
        })
        .await;
        logger.stop().await;
        let info = wait_for_consumer(&js, stream_name, consumer, |i| {
            i.ack_floor.stream_sequence == 4
        })
        .await;
        assert_eq!(
            (info.ack_floor.stream_sequence, info.num_ack_pending),
            (4, 0)
        );
        let files = archived_files(&root);
        assert_eq!(files.len(), 2, "only the new message is written: {files:?}");

        // The same loss without the guard archives every old message again.
        js.get_stream(stream_name)
            .await
            .expect("stream")
            .delete_consumer(consumer)
            .await
            .expect("delete consumer");
        let logger = spawn(None).await.expect("spawn");
        wait_for_consumer(&js, stream_name, consumer, |i| i.num_ack_pending == 1).await;
        logger.stop().await;
        assert_eq!(
            archived_files(&root).len(),
            4,
            "without the guard the backlog is written again"
        );
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// A subject change never edits an existing consumer's filter; the channel moves
    /// to a consumer named after the new subject and archives its messages.
    #[tokio::test]
    async fn subject_change_uses_a_new_consumer_instead_of_editing_the_filter() {
        let Some(server) = TestNats::start("subject_change") else {
            return;
        };
        let js = server.jetstream().await;
        let old_subject = "avenars.v1.b.src.ch08";
        let new_subject = "avenars.s.b.src.live.ch08";
        let stream = js
            .create_stream(jetstream::stream::Config {
                name: "rename".into(),
                subjects: vec!["avenars.v1.b.src.*".into(), "avenars.s.b.src.live.*".into()],
                ..Default::default()
            })
            .await
            .expect("create stream");
        let base = "archiver-test-8-current";
        stream
            .create_consumer(archiver_consumer_config(base, old_subject, 300))
            .await
            .expect("old consumer");
        publish_scan(&js, new_subject, 10, 0).await;

        let root = temporary_parquet_root("subject-change");
        let logger = spawn_channel_logger(
            js.clone(),
            "rename".into(),
            base.into(),
            new_subject.into(),
            1001,
            8,
            300,
            CalibrationSpec::default(),
            root.clone(),
            None,
            FlushPolicy::default(),
        )
        .await
        .expect("spawn");
        let alt = filtered_consumer_name(base, new_subject);
        wait_for_consumer(&js, "rename", &alt, |i| i.num_ack_pending == 1).await;
        logger.stop().await;
        let info = wait_for_consumer(&js, "rename", &alt, |i| i.num_ack_pending == 0).await;
        assert_eq!(info.config.filter_subject, new_subject);
        assert_eq!(info.ack_floor.stream_sequence, 1);
        let s = js.get_stream("rename").await.expect("stream");
        let old = s.consumer_info(base).await.expect("old consumer");
        assert_eq!(
            old.config.filter_subject, old_subject,
            "old filter untouched"
        );
        assert_eq!(archived_files(&root).len(), 1);
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    #[test]
    fn filtered_consumer_names_are_stable_and_distinct() {
        let a = filtered_consumer_name("archiver-x-8-current", "avenars.a.ch08");
        assert_eq!(
            a,
            filtered_consumer_name("archiver-x-8-current", "avenars.a.ch08")
        );
        assert_ne!(
            a,
            filtered_consumer_name("archiver-x-8-current", "avenars.b.ch08")
        );
        assert!(a.starts_with("archiver-x-8-current-f"));
        assert_eq!(a.len(), "archiver-x-8-current-f".len() + 8);
    }

    #[test]
    fn replay_guard_directory_defaults_and_can_be_turned_off() {
        let root = Path::new("/data/parquet");
        assert_eq!(
            replay_state_dir(None, None, root),
            Some(PathBuf::from("/data/parquet/.archiver-state"))
        );
        assert_eq!(
            replay_state_dir(Some("on"), Some("/var/lib/avena"), root),
            Some(PathBuf::from("/var/lib/avena"))
        );
        for off in ["off", "0", "false", "No"] {
            assert_eq!(replay_state_dir(Some(off), None, root), None);
        }
    }

    /// The consumer's `ack_wait` and `max_ack_pending` leave room for an open file.
    #[test]
    fn consumer_ack_wait_outlasts_a_file_and_pending_limit_has_headroom() {
        let cfg = archiver_consumer_config("archiver-test", "avenars.test.ch08", 300);
        assert_eq!(cfg.durable_name.as_deref(), Some("archiver-test"));
        assert_eq!(cfg.filter_subject, "avenars.test.ch08");
        assert!(cfg.ack_wait > Duration::from_secs(300) + IDLE_CLOSE_AFTER + IDLE_CHECK_INTERVAL);
        assert!(cfg.max_ack_pending > MAX_PENDING_ACKS_PER_FILE as i64);
    }

    /// Startup renames `.inprogress` files and leaves completed `.parquet` files alone.
    #[test]
    fn startup_quarantines_unfinished_without_scanning_completed_parquet() {
        let root = temporary_parquet_root("quarantine");
        let channel_dir = root.join("asset1001/2026-08-05/ch11");
        fs::create_dir_all(&channel_dir).expect("channel directory should be created");
        fs::write(channel_dir.join("part-0001.parquet.inprogress"), b"partial")
            .expect("unfinished file should be written");
        fs::write(channel_dir.join("part-0002.parquet"), b"not parquet")
            .expect("corrupt file should be written");

        let quarantined = quarantine_incomplete_files(&root).expect("quarantine should succeed");
        assert_eq!(quarantined.len(), 1);
        assert!(quarantined.iter().all(|path| path.exists()));
        assert!(!channel_dir.join("part-0001.parquet.inprogress").exists());
        assert!(channel_dir.join("part-0002.parquet").exists());
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// Rows of every closed file under `root`, keyed by file name, in name order.
    fn rows_by_file(root: &Path) -> Vec<(String, TestRows)> {
        let mut paths = archived_files(root);
        paths.sort();
        let rows = archived_rows(root);
        paths
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .zip(rows)
            .collect()
    }

    /// A flush closes the open file exactly like a rotation: complete, readable,
    /// named `part-NNNN.parquet`, coverage at its last sample. A young file is left
    /// open. Later samples of the same window go to the next part, and the window
    /// still ends where it always does.
    #[tokio::test]
    async fn flush_closes_the_open_file_like_a_rotation() {
        let root = temporary_parquet_root("flush-unit");
        let window_ns = 1_790_000_100_i64 / 300 * 300 * 1_000_000_000;
        let interval = 10_000_000_u64;
        let mut logger = None;
        let mut file_index = 0;
        let mut last_sequence = None;
        let mut pending = Vec::new();
        let mut closed_through = None;
        let mut write = |logger: &mut Option<ParquetLogger>,
                         file_index: &mut usize,
                         offset_s: i64,
                         seq: u64| {
            process_scan_payload(
                &scan_payload(
                    (window_ns + offset_s * 1_000_000_000) as u64,
                    interval,
                    seq,
                    &[2.5; 100],
                ),
                8,
                1001,
                &root,
                &CalibrationSpec::default(),
                300,
                logger,
                file_index,
                &mut last_sequence,
            )
        };

        assert_eq!(
            flush_open_file(
                &mut logger,
                &mut pending,
                8,
                file_index,
                Duration::ZERO,
                &mut closed_through
            )
            .await,
            FlushOutcome::NoOpenFile
        );
        write(&mut logger, &mut file_index, 10, 0);
        write(&mut logger, &mut file_index, 11, 1);
        let last = window_ns + 11_000_000_000 + 99 * interval as i64;
        assert_eq!(
            flush_open_file(
                &mut logger,
                &mut pending,
                8,
                file_index,
                Duration::from_secs(3600),
                &mut closed_through
            )
            .await,
            FlushOutcome::YoungFile
        );
        assert!(logger.is_some() && closed_through.is_none());
        assert!(archived_files(&root).is_empty());

        assert_eq!(
            flush_open_file(
                &mut logger,
                &mut pending,
                8,
                file_index,
                Duration::ZERO,
                &mut closed_through
            )
            .await,
            FlushOutcome::Closed
        );
        assert!(logger.is_none());
        assert_eq!(closed_through, Some(last));
        let files = rows_by_file(&root);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].0, "part-0001.parquet");
        assert_eq!(files[0].1.len(), 200);
        assert_eq!(files[0].1.last().unwrap().0, last);

        // Same window: a new part. Next window: the normal rotation closes it.
        write(&mut logger, &mut file_index, 12, 2);
        let outcome = write(&mut logger, &mut file_index, 300, 3);
        assert_eq!(outcome.closed, 1);
        assert_eq!(
            outcome.newest_closed_ns,
            Some(window_ns + 12_000_000_000 + 99 * interval as i64)
        );
        logger.take().unwrap().close().unwrap();
        let files = rows_by_file(&root);
        let names: Vec<_> = files.iter().map(|f| f.0.as_str()).collect();
        assert_eq!(
            names,
            [
                "part-0001.parquet",
                "part-0002.parquet",
                "part-0003.parquet"
            ]
        );
        assert_eq!(files[1].1.len(), 100);
        assert_eq!(
            rotation_window(files[1].1[0].0, 300),
            rotation_window(window_ns, 300)
        );
        assert_eq!(
            rotation_window(files[2].1[0].0, 300),
            rotation_window(window_ns, 300) + 1
        );
        assert!(
            !root
                .join("asset1001")
                .read_dir()
                .unwrap()
                .flatten()
                .any(|d| {
                    d.path().read_dir().unwrap().flatten().any(|c| {
                        c.path()
                            .read_dir()
                            .unwrap()
                            .flatten()
                            .any(|f| f.file_name().to_string_lossy().ends_with(".inprogress"))
                    })
                })
        );
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }

    /// Bad requests are refused without touching any writer, and a channel without
    /// a writer is reported as such.
    #[tokio::test]
    async fn flush_requests_are_validated() {
        let nested: NestedConfig = serde_json::from_value(serde_json::json!({
            "labjack_name": "lj", "asset_number": 1001, "max_channels": 14,
            "nats_subject": "avenars", "nats_stream": "s", "rotate_secs": 300,
            "sensor_settings": {"scans_per_read": 1, "scan_rate_hz": 1.0, "channels_enabled": [3, 4],
                "gains": 1, "data_formats": [], "measurement_units": [], "labjack_on_off": true}
        }))
        .unwrap();
        let cfg = sample_config_from_nested(nested);
        let active = HashMap::new();
        let wrong = start_flush(br#"{"asset":7}"#, &cfg, &active).await;
        assert!(wrong.error.unwrap().contains("asset 1001"));
        assert!(start_flush(b"nope", &cfg, &active).await.error.is_some());
        let reply = start_flush(br#"{"asset":1001}"#, &cfg, &active).await;
        assert_eq!(reply.error, None);
        assert_eq!(
            reply.channels.len(),
            2,
            "no channels named: all configured ones"
        );
        assert!(
            reply
                .channels
                .iter()
                .all(|c| c.outcome == FlushOutcome::NoWriter)
        );
        assert_eq!(reply.covered_until_ns, None);
        assert_eq!(
            flush_subject(&cfg),
            "avenars.unknown-site.unknown-box.lj.archive.flush"
        );
    }

    /// Against a real JetStream: a flush closes the file, acks its messages and
    /// reports the newest sample written; it waits for samples up to the requested
    /// time that are still on their way; and with nothing open it reports the same
    /// coverage after the catch-up wait. No sample is lost or written twice.
    #[tokio::test]
    async fn flush_request_closes_files_and_reports_coverage_on_real_nats() {
        let Some(server) = TestNats::start("flush") else {
            return;
        };
        let js = server.jetstream().await;
        let stream_name = "flush";
        let subject = "avenars.s.b.src.live.ch08";
        js.create_stream(jetstream::stream::Config {
            name: stream_name.into(),
            subjects: vec!["avenars.s.b.src.live.*".into()],
            ..Default::default()
        })
        .await
        .expect("create stream");
        let root = temporary_parquet_root("flush-nats");
        let consumer = "archiver-test-flush-8";
        let policy = FlushPolicy {
            min_file_age: Duration::ZERO,
            catch_up: Duration::from_secs(2),
        };
        let logger = spawn_channel_logger(
            js.clone(),
            stream_name.into(),
            consumer.into(),
            subject.into(),
            1001,
            8,
            300,
            CalibrationSpec::default(),
            root.clone(),
            None,
            policy,
        )
        .await
        .expect("spawn");
        let window_ns = (1_790_000_100_i64 / 300 * 300) * 1_000_000_000;
        let sample = |offset_s: i64, k: i64| window_ns + offset_s * 1_000_000_000 + k * 10_000_000;
        let flush = |until_ns: i64| {
            gather_flush(
                1001,
                vec![(8, Some(logger.flush_tx.clone())), (9, None)],
                until_ns,
                Duration::from_secs(5),
            )
        };

        for k in 0..3 {
            publish_scan(&js, subject, 10 + k, k).await;
        }
        wait_for_consumer(&js, stream_name, consumer, |i| i.num_ack_pending == 3).await;
        let reply = flush(sample(12, 99)).await;
        assert_eq!(reply.channel_coverage(8), Some(sample(12, 99)));
        assert_eq!(reply.channels[0].outcome, FlushOutcome::Closed);
        assert_eq!(reply.channels[1].outcome, FlushOutcome::NoWriter);
        assert_eq!(reply.covered_until_ns, Some(sample(12, 99)));
        assert_eq!(archived_files(&root).len(), 1);
        let info = wait_for_consumer(&js, stream_name, consumer, |i| i.num_ack_pending == 0).await;
        assert_eq!(
            info.num_ack_pending, 0,
            "messages in the closed file are acked"
        );

        // The scan holding the requested time arrives after the request.
        let waiting = tokio::spawn(flush(sample(13, 50)));
        tokio::time::sleep(Duration::from_millis(300)).await;
        publish_scan(&js, subject, 13, 3).await;
        let reply = waiting.await.unwrap();
        assert_eq!(reply.channel_coverage(8), Some(sample(13, 99)));
        assert_eq!(archived_files(&root).len(), 2);

        // Nothing newer exists: the writer gives up after the catch-up wait.
        let started = Instant::now();
        let reply = flush(sample(20, 0)).await;
        assert!(started.elapsed() >= Duration::from_millis(1900));
        assert_eq!(reply.channels[0].outcome, FlushOutcome::NoOpenFile);
        assert_eq!(reply.channel_coverage(8), Some(sample(13, 99)));

        publish_scan(&js, subject, 14, 4).await;
        wait_for_consumer(&js, stream_name, consumer, |i| i.num_ack_pending == 1).await;
        logger.stop().await;
        let files = rows_by_file(&root);
        let names: Vec<_> = files.iter().map(|f| f.0.as_str()).collect();
        assert_eq!(
            names,
            [
                "part-0001.parquet",
                "part-0002.parquet",
                "part-0003.parquet"
            ]
        );
        let all: Vec<i64> = files.iter().flat_map(|f| f.1.iter().map(|r| r.0)).collect();
        let expected: Vec<i64> = (10..15)
            .flat_map(|s| (0..100).map(move |k| sample(s, k)))
            .collect();
        assert_eq!(all, expected);
        fs::remove_dir_all(root).expect("temporary directory should be removable");
    }
}
