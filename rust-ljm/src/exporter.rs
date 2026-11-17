//! Serves archived Parquet sample files as streamed CSV exports.
//!
//! The streamer publishes LabJack samples to the local NATS JetStream, and the
//! archiver writes them to Parquet files under
//! `<PARQUET_DIR>/assetNNN/YYYY-MM-DD/chNN/*.parquet`. This binary reads those files
//! back for a requested asset, channel list and time range, applies the calibration
//! stored in each file's metadata, and sends the rows as CSV with the columns
//! `timestamp,channel,raw_value,calibrated_value,calibration_id`. A request that
//! names noise filters for a channel ([`ExportRequest::filters`]) gets a sixth
//! column, `filtered_value`, computed by the zero-phase pipeline in [`filters`] over
//! the range plus margins; the archive itself is never changed.
//!
//! It runs in one of two modes that share the request format ([`ExportRequest`])
//! and the scanning logic:
//!
//! * Worker mode (the default and the normal edge-box setup) subscribes to the core
//!   NATS subject `<NATS_SUBJECT>.<site>.<box>.<source_id>.export.request` and
//!   answers each request on its reply subject. Every reply message carries the
//!   header `Avena-Export-Frame` naming the frame: `meta`, then one or more
//!   `chunk` frames with raw CSV bytes (about 512 KiB each, the last one smaller),
//!   then `summary` and `complete`. Failures produce an `error` frame. See
//!   [`process_nats_request`] and [`NatsCsvStreamer`] for the exact payloads, the
//!   ack-subject backpressure and the cancel message a client can send there.
//! * Direct mode serves the same export over a WebSocket at `ws://<EXPORTER_ADDR>/export`.
//!   The client sends one JSON request as a text message and receives the same
//!   frames as JSON text messages, with CSV chunks (about 128 KiB) as binary
//!   messages. See [`process_socket`].
//!
//! # Configuration
//!
//! * `EXPORTER_MODE` - `worker`, or `direct` (alias `local`). Trimmed and
//!   case-insensitive; any other value is a startup error. Default: `worker`.
//! * `EXPORTER_ADDR` - TCP listen address for the WebSocket server in direct mode.
//!   Default: `0.0.0.0:9001`.
//! * `PARQUET_DIR` - Root of the Parquet archive. A missing directory only logs a
//!   warning at startup. Default: `parquet`.
//! * `NATS_SERVERS` - Worker mode. Comma-separated NATS server URLs. Default:
//!   `nats://127.0.0.1:4222`.
//! * `NATS_CREDS_FILE` - Worker mode. NATS credentials file. Default: `apt.creds`.
//! * `NATS_SUBJECT` - Worker mode. Root token of the request subject. Default:
//!   `avenars`.
//! * `SITE_ID` - Worker mode. Site token of the request subject. Default:
//!   `unknown-site`.
//! * `EXPORT_BOX_ID` - Worker mode. Box token of the request subject; falls back to
//!   `BOX_ID`. One of the two is required in worker mode.
//! * `BOX_ID` - Worker mode. Used when `EXPORT_BOX_ID` is unset.
//! * `SOURCE_ID` - Worker mode. Source token of the request subject. When it is
//!   unset or empty the token falls back to `LABJACK_NAME`, then `asset<ASSET_NUMBER>`,
//!   then `unknown-source`, the same order the streamer and the webapp use (see
//!   `subjects::archive_export_request_subject`).
//! * `LABJACK_NAME` - Worker mode. The source's LabJack name, used only when
//!   `SOURCE_ID` is not set.
//! * `ASSET_NUMBER` - Worker mode. The source's asset number, used only when neither
//!   `SOURCE_ID` nor `LABJACK_NAME` is set.
//! * `SOURCE_TYPE` - Worker mode. Read and passed to the subject builder, which
//!   currently ignores it. Default: `labjack`.
//! * `EXPORT_FLUSH_TIMEOUT_SECS` - Worker mode. How long to wait for the archiver's
//!   reply to a flush request (see below), in seconds. `0` never asks. Default: `10`.
//!
//! # Design
//!
//! * **Recent data.** The archiver keeps the newest samples of each channel in an open
//!   file until its five-minute window ends, and only closed files are read. Before
//!   reading, the exporter finds the newest sample on disk of each requested channel
//!   ([`ensure_coverage`]). When that is before the end of the range (or before now,
//!   for an end in the future), worker mode sends a flush request to
//!   `<root>.<site>.<box>.<source>.archive.flush` and waits up to
//!   `EXPORT_FLUSH_TIMEOUT_SECS` for the archiver to close its open files and reply
//!   (see the `archive_flush` module). On no responder, timeout or refusal it carries
//!   on with what is on disk. Either way the `meta` frame says how far the data
//!   reaches (`coverageComplete`, `coveredUntil`) and what the flush did
//!   (`archiveFlush`). Direct mode never asks.
//! * **Size estimate.** The `meta` frame carries `estimatedRows` and `estimatedBytes`,
//!   from the row counts in the footers of the files in range, scaled for files only
//!   partly inside it ([`estimate_rows`]), so a client can show real progress.
//! * Worker mode exists so the webapp needs only its existing WebSocket connection
//!   to central NATS. The browser publishes a request with a reply inbox, the NATS
//!   leaf routes it to the worker on the box that holds the Parquet files, and the
//!   CSV comes back the same way. Direct mode requires the client to reach the box
//!   itself. Core NATS has no flow control, so the worker waits for client acks
//!   on `ack_subject` every 8 chunks instead of flooding a slow browser.
//! * Each Parquet row group stores min/max statistics for the timestamp column.
//!   [`read_matching_rows`] skips row groups whose range lies outside the request
//!   without decoding them, and reads the two columns with typed readers rather than
//!   building a row object per sample.
//! * The archive can hold more than one copy of a sample: an archiver fed the same
//!   JetStream messages again writes them into new part files, sometimes with other
//!   window boundaries or another calibration. Each channel-day's files are grouped
//!   by overlapping time spans ([`overlapping_file_groups`]), found from the footer
//!   statistics. A file that overlaps nothing is read in one pass, as before.
//!   Overlapping files are read together in five-minute slices so memory stays
//!   bounded by one slice rather than a day. Either way the rows are sorted by time
//!   and each exact `(timestamp, raw value)` pair is sent once ([`read_merged_rows`]);
//!   a clean file in time order comes out exactly as stored. Rows with the same
//!   timestamp but different values are all kept.
//! * Each export runs as a three-stage pipeline ([`spawn_csv`]): a reader thread
//!   lists and decodes the files (and runs the filters) one merge slice ahead, a CSV
//!   thread formats the rows into chunks, and the request's async task sends the
//!   chunks and handles acks. Decoding, formatting and sending overlap, and no file
//!   reading or formatting blocks the async runtime; the bytes and their order are
//!   the same as reading, formatting and sending one after another.
//! * Formatting a row is the main CPU cost of an export, so [`CsvRowWriter`] avoids
//!   most of it while writing the same bytes as `writeln!`: rows are sent in time
//!   order, so [`Rfc3339Formatter`] builds the date and time up to the second with
//!   chrono once per second and writes only the fractional digits per row (identical
//!   text to chrono's `to_rfc3339`), and [`ValueTextCache`] reuses the
//!   `raw,calibrated` text of raw values seen before, which with a 16-bit converter
//!   is nearly every row.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context, Result, anyhow};
use async_nats::{ConnectOptions, HeaderMap};
use async_trait::async_trait;
use axum::{
    Router,
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    response::IntoResponse,
    routing::get,
};
use chrono::{DateTime, Duration as ChronoDuration, NaiveDate, Utc};
use futures_util::StreamExt;
use parquet::{
    column::reader::get_typed_column_reader,
    data_type::{DataType, DoubleType, Int64Type},
    file::{
        metadata::RowGroupMetaData,
        reader::{FileReader, RowGroupReader, SerializedFileReader},
        statistics::Statistics,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io::Write as _;
mod archive_flush;
mod calibration;
mod filters;
mod nats_config;
mod subjects;
#[cfg(test)]
mod test_nats;

use archive_flush::{FlushReply, FlushRequest};
use calibration::{CalibrationFormula, CalibrationSpec};
use filters::{ChannelFilterSettings, ExportFilter};

/// NATS header whose value names the frame type of each worker-mode reply message.
const EXPORT_FRAME_HEADER: &str = "Avena-Export-Frame";
/// Frame name for the metadata frame (`fileName`, `contentType`) sent before any CSV.
const EXPORT_FRAME_META: &str = "meta";
/// Frame name for a CSV payload chunk (raw bytes, not JSON).
const EXPORT_FRAME_CHUNK: &str = "chunk";
/// Frame name for the final byte count and missing-channel list.
const EXPORT_FRAME_SUMMARY: &str = "summary";
/// Frame name marking the end of a successful export.
const EXPORT_FRAME_COMPLETE: &str = "complete";
/// Frame name for request validation or processing errors (`message`).
const EXPORT_FRAME_ERROR: &str = "error";
/// Frame name a client sends on its `ack_subject` to stop an export.
const EXPORT_FRAME_CANCEL: &str = "cancel";

/// Error returned when the client cancels a worker-mode export.
///
/// [`run_worker`] logs it and sends no `error` frame, since the client has stopped
/// listening.
#[derive(Debug)]
struct ExportCancelled {
    /// `chunk` frames published before the cancel was seen.
    chunks_sent: usize,
    /// CSV bytes published before the cancel was seen.
    bytes_sent: usize,
}

impl std::fmt::Display for ExportCancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "export cancelled by the client after {} chunk(s), {} bytes",
            self.chunks_sent, self.bytes_sent
        )
    }
}

impl std::error::Error for ExportCancelled {}

/// Tells whether a message on the ack subject is a cancel request.
///
/// A cancel carries the header `Avena-Export-Frame: cancel`, or a JSON body whose
/// `type` is `cancel` for clients that cannot set headers. Every other message,
/// including the empty acks, is an ack.
fn is_cancel_message(message: &async_nats::Message) -> bool {
    if message
        .headers
        .as_ref()
        .and_then(|h| h.get(EXPORT_FRAME_HEADER))
        .is_some_and(|v| v.as_str() == EXPORT_FRAME_CANCEL)
    {
        return true;
    }
    !message.payload.is_empty()
        && serde_json::from_slice::<serde_json::Value>(&message.payload)
            .ok()
            .and_then(|v| v.get("type").and_then(|t| t.as_str()).map(str::to_owned))
            .is_some_and(|t| t == EXPORT_FRAME_CANCEL)
}
/// Runtime mode used when `EXPORTER_MODE` is unset.
const DEFAULT_EXPORTER_MODE: &str = "worker";
/// WebSocket listen address used in direct mode when `EXPORTER_ADDR` is unset.
const DEFAULT_EXPORTER_ADDR: &str = "0.0.0.0:9001";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
/// Metadata frame sent before CSV chunks, in both modes.
///
/// Serializes as `{"type":"meta","fileName":...,"contentType":...,
/// "estimatedRows":N,"estimatedBytes":N,"coverageComplete":bool,
/// "coveredUntil":"<RFC 3339>"|null,"archiveFlush":"<status>"}`. Exporters before
/// these fields sent only the first three; clients treat the rest as optional.
struct MetaFrame<'a> {
    /// Always [`EXPORT_FRAME_META`]; serialized as `type`.
    #[serde(rename = "type")]
    frame_type: &'static str,
    /// Suggested download file name; serialized as `fileName`.
    file_name: &'a str,
    /// MIME type of the payload (`text/csv`); serialized as `contentType`.
    content_type: &'a str,
    /// Rows the export is expected to hold (see [`estimate_rows`]).
    estimated_rows: u64,
    /// CSV bytes the export is expected to hold, header included: an estimate for a
    /// progress bar, not a promise. The real size can differ either way.
    estimated_bytes: u64,
    /// Whether every channel with data has it on disk up to the end of the range
    /// (or up to the request time, for an end in the future).
    coverage_complete: bool,
    /// Latest time up to which every channel with data has it on disk, RFC 3339,
    /// or `null` when no channel has any.
    covered_until: Option<String>,
    /// What came of asking the archiver to flush (see [`FlushStatus`]).
    archive_flush: FlushStatus,
}

impl<'a> MetaFrame<'a> {
    /// Builds the frame for an export.
    fn new(file_name: &'a str, plan: &ExportPlan) -> Self {
        Self {
            frame_type: EXPORT_FRAME_META,
            file_name,
            content_type: "text/csv",
            estimated_rows: plan.estimated_rows,
            estimated_bytes: plan.estimated_bytes,
            coverage_complete: plan.coverage.complete,
            covered_until: plan
                .coverage
                .covered_until_ns
                .map(archive_flush::ns_to_rfc3339),
            archive_flush: plan.coverage.flush,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
/// Direct-mode summary frame sent after all CSV chunks are delivered.
///
/// Serializes as `{"type":"summary","bytesSent":...,"missingChannels":[...]}`.
struct SummaryFrame<'a> {
    /// Always [`EXPORT_FRAME_SUMMARY`]; serialized as `type`.
    #[serde(rename = "type")]
    frame_type: &'static str,
    /// Total CSV bytes sent, including the header line; serialized as `bytesSent`.
    bytes_sent: usize,
    /// Requested channels that produced no rows; serialized as `missingChannels`.
    missing_channels: &'a [u8],
}

#[derive(Serialize)]
/// Direct-mode error frame sent when an export request cannot be served.
///
/// Serializes as `{"type":"error","message":...}`.
struct ErrorFrame<'a> {
    /// Always [`EXPORT_FRAME_ERROR`]; serialized as `type`.
    #[serde(rename = "type")]
    frame_type: &'static str,
    /// Human-readable error text.
    message: &'a str,
}

#[derive(Clone)]
/// State shared by the Axum WebSocket handler and the NATS worker tasks.
struct AppState {
    /// Mode the process was started in.
    mode: ExporterMode,
    /// Root of the Parquet archive (`PARQUET_DIR`).
    parquet_root: Arc<PathBuf>,
    /// Asks the archiver to close its open files before an export of recent data.
    /// `None` in direct mode, which has no NATS connection, and when
    /// `EXPORT_FLUSH_TIMEOUT_SECS` is `0`.
    flusher: Option<Arc<dyn ArchiveFlusher>>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// Exporter runtime mode.
enum ExporterMode {
    /// Serve export requests directly over a local WebSocket endpoint.
    Direct,
    /// Subscribe to NATS export request subjects and reply with framed chunks.
    Worker,
}

impl ExporterMode {
    /// Reads and validates `EXPORTER_MODE`.
    ///
    /// The value is trimmed and lowercased. `direct` and `local` select
    /// [`ExporterMode::Direct`], `worker` selects [`ExporterMode::Worker`], and an
    /// unset variable falls back to [`DEFAULT_EXPORTER_MODE`].
    ///
    /// # Errors
    ///
    /// Returns an error if the variable is set to any other value.
    fn from_env() -> Result<Self> {
        match std::env::var("EXPORTER_MODE")
            .unwrap_or_else(|_| DEFAULT_EXPORTER_MODE.to_string())
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "direct" | "local" => Ok(Self::Direct),
            "worker" => Ok(Self::Worker),
            other => Err(anyhow!(
                "invalid EXPORTER_MODE '{other}', expected direct or worker"
            )),
        }
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(rename_all = "lowercase")]
/// Requested export format, written in JSON as `"csv"` or `"parquet"`.
enum ExportFormat {
    /// Stream a generated CSV file.
    Csv,
    /// Placeholder for future Parquet passthrough support. Requests with this
    /// format are rejected with the error `parquet streaming not yet supported`.
    Parquet,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
/// Export request accepted by both WebSocket and NATS worker modes.
///
/// Sent as a JSON object with snake_case field names, for example:
///
/// ```text
/// {"asset":1,"channels":[0,1],"start":"2026-09-21T14:00:00Z",
///  "end":"2026-09-21T15:00:00Z","format":"csv",
///  "download_name":"run.csv","ack_subject":"_INBOX.abc.ack"}
/// ```
///
/// Validation (in [`process_nats_request`] and [`serve_export_request`]) rejects an
/// empty channel list, unparseable timestamps, `end` before `start`, and any format
/// other than CSV.
struct ExportRequest {
    /// Asset number; selects the `assetNNN` directory under the Parquet root.
    asset: u32,
    /// LabJack channel numbers to export. Sorted and deduplicated before use, and
    /// exported one channel after another in that order. Must not be empty.
    channels: Vec<u8>,
    /// Start of the range, RFC 3339 (any offset, converted to UTC). Inclusive.
    start: String,
    /// End of the range, RFC 3339 (any offset, converted to UTC). Inclusive, and
    /// may equal `start`.
    end: String,
    /// Output format. Default: `csv`.
    #[serde(default = "default_format")]
    format: ExportFormat,
    /// File name reported in the `meta` frame. Default:
    /// `labjack_asset<NNN>_<start>_<end>.csv` with times as `%Y%m%dT%H%M%S` in UTC.
    download_name: Option<String>,
    /// Worker mode only. Subject on which the client publishes one message per
    /// received chunk; the worker subscribes to it and pauses every 8 chunks until
    /// the acks arrive. Missing or blank disables backpressure. Ignored in direct
    /// mode.
    ack_subject: Option<String>,
    /// Noise filters per channel, keyed by channel number as a string, in the shape
    /// of the config's `sensor_settings.filters` (see [`filters`]). When a requested
    /// channel has any filter on, every row gets a `filtered_value` column. Absent,
    /// empty or all off: the CSV is exactly as without this field.
    #[serde(default)]
    filters: Option<serde_json::Value>,
}

/// CSV header of an export without filters.
const CSV_HEADER: &[u8] = b"timestamp,channel,raw_value,calibrated_value,calibration_id\n";
/// CSV header of an export with filters.
const CSV_HEADER_FILTERED: &[u8] =
    b"timestamp,channel,raw_value,calibrated_value,calibration_id,filtered_value\n";

/// Filters asked for by an export request, per channel.
#[derive(Debug, Clone, Default)]
struct ExportFilters {
    /// Active settings of the requested channels that have any filter on.
    by_channel: std::collections::HashMap<u8, ChannelFilterSettings>,
}

impl ExportFilters {
    /// Reads the request's `filters` for its channels.
    ///
    /// # Returns
    ///
    /// `None` when no requested channel has a filter on (the export is then exactly
    /// as without filters). Keys that are not channel numbers, entries that are not
    /// objects and switches that are not `true` are ignored.
    fn from_request(req: &ExportRequest) -> Option<Self> {
        let map = req.filters.as_ref()?.as_object()?;
        let by_channel: std::collections::HashMap<u8, ChannelFilterSettings> = map
            .iter()
            .filter_map(|(key, value)| {
                let channel = key.trim().parse::<u8>().ok()?;
                let settings = ChannelFilterSettings::from_value(value);
                (req.channels.contains(&channel) && settings.is_active())
                    .then_some((channel, settings))
            })
            .collect();
        (!by_channel.is_empty()).then_some(Self { by_channel })
    }

    /// The channel's settings when it has any filter on.
    fn for_channel(&self, channel: u8) -> Option<&ChannelFilterSettings> {
        self.by_channel.get(&channel)
    }
}

/// Calibrations and CSV calibration ids of a filtered channel, each once, in the
/// order first seen. Shared with the CSV thread, which reads a batch's rows with it.
type CalibrationTable = Arc<Vec<(CalibrationSpec, String)>>;

/// One row of a filtered export.
struct FilterInputRow {
    timestamp_unix_ns: i64,
    raw_value: f64,
    /// Index of the row's calibration in the channel's [`CalibrationTable`].
    calibration: usize,
}

/// Seconds read before the export range so the templates have learnt the
/// interference by the first exported row (their memory).
const FILTER_LEAD_IN_S: f64 = filters::TEMPLATE_MEMORY_S;

/// Reads one channel over the export range plus lead-in and settling margins and
/// runs it through the zero-phase filter pipeline, one merge slice at a time.
///
/// Rows come out in time order through [`Self::next_batch`], only those inside the
/// export range, each with its filtered calibrated value. Memory stays bounded by
/// one slice plus the filter's backward-pass block (see [`filters::ExportFilter`]),
/// and the batch handed back.
struct FilteredChannelRows {
    /// File groups of the channel's day folders, in time order.
    groups: Vec<Vec<FileSpan>>,
    /// `(group index, from_ns, to_ns)` slices still to read.
    slices: std::collections::VecDeque<(usize, i64, i64)>,
    /// Calibrations of the rows read so far. Rows refer to them by index rather
    /// than each holding a reference count, which the reader and CSV threads would
    /// otherwise update for every row.
    calibrations: CalibrationTable,
    filter: ExportFilter<FilterInputRow>,
    start_ns: i64,
    end_ns: i64,
    finished: bool,
}

impl FilteredChannelRows {
    /// Lists the slices to read.
    ///
    /// # Errors
    ///
    /// Returns an error if an existing day folder cannot be listed.
    fn new(
        root: &Path,
        asset: u32,
        channel: u8,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
        settings: &ChannelFilterSettings,
    ) -> Result<Self> {
        let start_ns = datetime_to_unix_ns(start);
        let end_ns = datetime_to_unix_ns(end);
        let lead_in = ChronoDuration::milliseconds((FILTER_LEAD_IN_S * 1000.0) as i64);
        let settle = ChronoDuration::milliseconds(
            ((filters::settle_seconds(settings) + 0.1) * 1000.0).ceil() as i64,
        );
        let (from, to) = (start - lead_in, end + settle);
        let (from_ns, to_ns) = (datetime_to_unix_ns(from), datetime_to_unix_ns(to));
        let mut groups = Vec::new();
        let mut slices = std::collections::VecDeque::new();
        for day in date_range(from.date_naive(), to.date_naive()) {
            let day_dir = root
                .join(format!("asset{asset:03}"))
                .join(day.format("%Y-%m-%d").to_string())
                .join(format!("ch{channel:02}"));
            if !day_dir.exists() {
                continue;
            }
            for group in overlapping_file_groups(&day_dir, from_ns, to_ns)? {
                for (a, b) in merge_slices(&group, from_ns, to_ns) {
                    slices.push_back((groups.len(), a, b));
                }
                groups.push(group);
            }
        }
        Ok(Self {
            groups,
            slices,
            calibrations: Arc::new(Vec::new()),
            filter: ExportFilter::new(settings.clone()),
            start_ns,
            end_ns,
            finished: false,
        })
    }

    /// Reads the next slice and returns the rows it completes; `None` when done.
    ///
    /// # Returns
    ///
    /// The rows, and the table their calibration indices refer to.
    fn next_batch(
        &mut self,
    ) -> Option<(Vec<filters::FilteredRow<FilterInputRow>>, CalibrationTable)> {
        let mut out = Vec::new();
        if let Some((group, from_ns, to_ns)) = self.slices.pop_front() {
            let merged = read_merged_rows(&self.groups[group], from_ns, to_ns);
            // Index in the channel's table of each of the slice's calibrations. Only
            // the formula (bit for bit) and the id reach the CSV.
            let indices: Vec<usize> = merged
                .calibrations
                .into_iter()
                .map(|entry| {
                    let known = self.calibrations.iter().position(|(spec, id)| {
                        *id == entry.1 && same_formula(&spec.formula, &entry.0.formula)
                    });
                    known.unwrap_or_else(|| {
                        let table = Arc::make_mut(&mut self.calibrations);
                        table.push(entry);
                        table.len() - 1
                    })
                })
                .collect();
            let table = &self.calibrations;
            let calibrate =
                |row: &FilterInputRow, value: f64| table[row.calibration].0.apply(value);
            for (timestamp_unix_ns, raw_value, calibration) in merged.rows {
                let row = FilterInputRow {
                    timestamp_unix_ns,
                    raw_value,
                    calibration: indices[calibration],
                };
                self.filter
                    .push(timestamp_unix_ns, raw_value, row, &calibrate, &mut out);
            }
        } else if !self.finished {
            self.finished = true;
            let table = &self.calibrations;
            let calibrate =
                |row: &FilterInputRow, value: f64| table[row.calibration].0.apply(value);
            self.filter.finish(&calibrate, &mut out);
        } else {
            return None;
        }
        let (start_ns, end_ns) = (self.start_ns, self.end_ns);
        out.retain(|r| (start_ns..=end_ns).contains(&r.row.timestamp_unix_ns));
        Some((out, Arc::clone(&self.calibrations)))
    }
}

/// Default export format used when a request omits `format`.
fn default_format() -> ExportFormat {
    ExportFormat::Csv
}

#[tokio::main]
/// Starts the exporter in direct WebSocket mode or NATS worker mode.
///
/// Reads `EXPORTER_MODE`, `EXPORTER_ADDR` and `PARQUET_DIR`, and prints a warning if
/// the Parquet directory does not exist. Worker mode then hands off to
/// [`run_worker`]. Direct mode binds `EXPORTER_ADDR` and serves the `/export`
/// WebSocket route with [`handle_ws`] until the server stops.
///
/// # Errors
///
/// Returns an error if `EXPORTER_MODE` is invalid, if the listen address cannot be
/// bound or the server fails (direct mode), or if [`run_worker`] fails.
async fn main() -> Result<()> {
    let mode = ExporterMode::from_env()?;
    let listen_addr =
        std::env::var("EXPORTER_ADDR").unwrap_or_else(|_| DEFAULT_EXPORTER_ADDR.into());
    let parquet_root = std::env::var("PARQUET_DIR").unwrap_or_else(|_| "parquet".into());
    let root_path = PathBuf::from(parquet_root);

    if matches!(mode, ExporterMode::Direct | ExporterMode::Worker) && !root_path.exists() {
        println!(
            "[exporter] Warning: parquet directory '{}' does not exist.",
            root_path.display()
        );
    }

    match mode {
        ExporterMode::Worker => run_worker(root_path).await,
        ExporterMode::Direct => {
            let state = AppState {
                mode,
                parquet_root: Arc::new(root_path),
                flusher: None,
            };

            let app = Router::new()
                .route("/export", get(handle_ws))
                .with_state(state);

            println!(
                "[exporter] mode={} listening on ws://{listen_addr}/export",
                match mode {
                    ExporterMode::Direct => "direct",
                    ExporterMode::Worker => "worker",
                }
            );

            let listener = tokio::net::TcpListener::bind(&listen_addr).await?;
            axum::serve(listener, app).await?;
            Ok(())
        }
    }
}

/// Connects to NATS using the standard credentials and server environment.
///
/// Loads the credentials file named by `NATS_CREDS_FILE` (default `apt.creds`) and
/// connects to the servers listed in `NATS_SERVERS` (see
/// [`nats_config::servers_from_env`]).
///
/// # Errors
///
/// Returns an error if the credentials file cannot be loaded, if `NATS_SERVERS`
/// is invalid or empty, or if the connection fails.
async fn connect_nats_from_env() -> Result<async_nats::Client> {
    let creds_path = std::env::var("NATS_CREDS_FILE").unwrap_or_else(|_| "apt.creds".into());
    let opts = ConnectOptions::with_credentials_file(creds_path)
        .await
        .map_err(|e| anyhow!("failed to load NATS creds: {e}"))?;
    let servers = nats_config::servers_from_env().map_err(|e| anyhow!("{e}"))?;
    let client = opts
        .connect(servers)
        .await
        .map_err(|e| anyhow!("NATS connect failed: {e}"))?;
    Ok(client)
}

/// Reads the box identifier required to construct the worker request subject.
///
/// Uses `EXPORT_BOX_ID`, falling back to `BOX_ID`, and passes the value through
/// [`sanitize_token`].
///
/// # Errors
///
/// Returns an error if neither variable is set (or both hold invalid Unicode).
fn worker_box_id_from_env() -> Result<String> {
    std::env::var("EXPORT_BOX_ID")
        .or_else(|_| std::env::var("BOX_ID"))
        .map(|value| sanitize_token(&value))
        .map_err(|_| anyhow!("worker mode requires EXPORT_BOX_ID or BOX_ID"))
}

/// Normalizes namespace text into a subject-safe token.
///
/// Trims the input, lowercases ASCII letters, keeps ASCII digits, `-` and `_`,
/// turns whitespace, `.` and `/` into `-`, and drops every other character. Leading
/// and trailing `-` are removed.
///
/// # Arguments
///
/// * `raw` - Text to normalize, such as a box id.
///
/// # Returns
///
/// The normalized token, or `unknown` if nothing is left.
///
/// # Examples
///
/// ```text
/// sanitize_token(" MU1.Box ") == "mu1-box"
/// sanitize_token("***")       == "unknown"
/// ```
fn sanitize_token(raw: &str) -> String {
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

/// Runs exporter worker mode by subscribing to one NATS request subject.
///
/// Connects with [`connect_nats_from_env`] and subscribes to
/// `<NATS_SUBJECT>.<SITE_ID>.<box>.<source>.export.request` built by
/// [`subjects::archive_export_request_subject`]. Each incoming request is handled in
/// its own Tokio task, with no limit on concurrent exports, and answered on the
/// message's reply subject by [`process_nats_request`]. Requests without a reply
/// subject are logged and dropped. If a request fails, the error is logged and a
/// best-effort `error` frame (`{"type":"error","message":...}`) is published to the
/// reply subject, possibly after `meta` and some `chunk` frames were already sent.
///
/// # Arguments
///
/// * `parquet_root` - Root of the Parquet archive.
///
/// # Returns
///
/// `Ok(())` when the subscription ends.
///
/// # Errors
///
/// Returns an error if the NATS connection fails, if neither `EXPORT_BOX_ID` nor
/// `BOX_ID` is set, or if the subscription cannot be created.
async fn run_worker(parquet_root: PathBuf) -> Result<()> {
    let client = connect_nats_from_env().await?;
    let nats_subject = std::env::var("NATS_SUBJECT").unwrap_or_else(|_| "avenars".to_string());
    let site_id = std::env::var("SITE_ID").unwrap_or_else(|_| "unknown-site".to_string());
    let box_id = worker_box_id_from_env()?;
    let source_type = std::env::var("SOURCE_TYPE").unwrap_or_else(|_| "labjack".to_string());
    let source_id = std::env::var("SOURCE_ID").ok();
    let labjack_name = std::env::var("LABJACK_NAME").ok();
    let asset = std::env::var("ASSET_NUMBER")
        .ok()
        .and_then(|raw| raw.trim().parse::<u32>().ok());
    let subject = subjects::archive_export_request_subject(
        &nats_subject,
        asset,
        Some(&site_id),
        Some(&box_id),
        labjack_name.as_deref(),
        Some(&source_type),
        source_id.as_deref(),
    );
    let flush_subject = subjects::archive_flush_subject(
        &nats_subject,
        asset,
        Some(&site_id),
        Some(&box_id),
        labjack_name.as_deref(),
        Some(&source_type),
        source_id.as_deref(),
    );
    let flush_timeout = flush_timeout_from_env()?;
    let flusher: Option<Arc<dyn ArchiveFlusher>> = flush_timeout.map(|timeout| {
        println!(
            "[exporter] flushing the archiver on '{flush_subject}' before exports of recent data (timeout {}s)",
            timeout.as_secs_f64()
        );
        Arc::new(NatsFlusher {
            client: client.clone(),
            subject: flush_subject.clone(),
            timeout,
        }) as Arc<dyn ArchiveFlusher>
    });
    let state = AppState {
        mode: ExporterMode::Worker,
        parquet_root: Arc::new(parquet_root),
        flusher,
    };
    let mut subscriber = client
        .subscribe(subject.clone())
        .await
        .map_err(|e| anyhow!("failed to subscribe to export worker subject '{subject}': {e}"))?;

    println!("[exporter] worker listening on NATS subject '{subject}'");

    while let Some(message) = subscriber.next().await {
        let client = client.clone();
        let state = state.clone();
        tokio::spawn(async move {
            let Some(reply) = message.reply.clone() else {
                eprintln!("[exporter] ignoring NATS export request without reply subject");
                return;
            };
            if let Err(err) = process_nats_request(
                client.clone(),
                reply.clone(),
                message.payload.to_vec(),
                state,
            )
            .await
            {
                if let Some(cancelled) = err.downcast_ref::<ExportCancelled>() {
                    println!("[exporter] {cancelled}; stopped the export on {reply}");
                    return;
                }
                eprintln!("[exporter] worker request failed: {err:#}");
                let _ = publish_nats_json(
                    &client,
                    reply,
                    EXPORT_FRAME_ERROR,
                    &json!({"type":"error","message": err.to_string()}),
                )
                .await;
            }
        });
    }

    Ok(())
}

/// Validates and serves one NATS export request payload.
///
/// Every frame is published to `reply` with the header `Avena-Export-Frame` set to
/// the frame name. The sequence is:
///
/// 1. `meta`: JSON [`MetaFrame`], `{"type":"meta","fileName":...,"contentType":"text/csv",
///    "estimatedRows":N,"estimatedBytes":N,"coverageComplete":bool,"coveredUntil":...,
///    "archiveFlush":...}`, sent after [`plan_export`] (which may first wait for the
///    archiver's flush reply).
/// 2. `chunk` (one or more): raw CSV bytes, not JSON. The first chunk starts with
///    the header line. See [`NatsCsvStreamer`] for sizes and acks.
/// 3. `summary`: JSON `{"type":"summary","bytesSent":N,"missingChannels":[...]}`.
/// 4. `complete`: JSON `{"type":"complete"}`.
///
/// Validation failures (no channels, `end` before `start`, non-CSV format) publish
/// only an `error` frame (`{"type":"error","message":...}`) and return `Ok`, with
/// no `complete` frame. If `ack_subject` is set and not blank, the function
/// subscribes to it before streaming. A cancel message on that subject stops the
/// export before the next chunk with an [`ExportCancelled`] error.
///
/// # Arguments
///
/// * `nc` - Connected NATS client.
/// * `reply` - Reply subject of the request message.
/// * `payload` - JSON-encoded [`ExportRequest`].
/// * `state` - Shared state holding the Parquet root.
///
/// # Errors
///
/// Returns an error if the payload is not a valid [`ExportRequest`], if `start` or
/// `end` is not RFC 3339, if a publish, flush or the ack subscription fails, if an
/// ack does not arrive in time, or if a channel's day directory cannot be listed.
/// The caller ([`run_worker`]) turns these into an `error` frame, except
/// [`ExportCancelled`], which it only logs.
async fn process_nats_request(
    nc: async_nats::Client,
    reply: async_nats::Subject,
    payload: Vec<u8>,
    state: AppState,
) -> Result<()> {
    let mut req: ExportRequest =
        serde_json::from_slice(&payload).map_err(|e| anyhow!("invalid request payload: {e}"))?;

    if req.channels.is_empty() {
        publish_nats_json(
            &nc,
            reply,
            EXPORT_FRAME_ERROR,
            &json!({"type":"error","message":"no channels requested"}),
        )
        .await?;
        return Ok(());
    }
    req.channels.sort_unstable();
    req.channels.dedup();

    let (start, end) = parse_range(&req.start, &req.end)?;
    if end < start {
        publish_nats_json(
            &nc,
            reply,
            EXPORT_FRAME_ERROR,
            &json!({"type":"error","message":"end must be after start"}),
        )
        .await?;
        return Ok(());
    }

    if !matches!(req.format, ExportFormat::Csv) {
        publish_nats_json(
            &nc,
            reply,
            EXPORT_FRAME_ERROR,
            &json!({"type":"error","message":"parquet streaming not yet supported"}),
        )
        .await?;
        return Ok(());
    }

    let file_name = req.download_name.clone().unwrap_or_else(|| {
        format!(
            "labjack_asset{:03}_{}_{}.csv",
            req.asset,
            start.format("%Y%m%dT%H%M%S"),
            end.format("%Y%m%dT%H%M%S"),
        )
    });

    let plan = plan_export(
        &state.parquet_root,
        state.flusher.as_deref(),
        req.asset,
        &req.channels,
        start,
        end,
        ExportFilters::from_request(&req).is_some(),
    )
    .await;
    publish_nats_json(
        &nc,
        reply.clone(),
        EXPORT_FRAME_META,
        &serde_json::to_value(MetaFrame::new(&file_name, &plan))?,
    )
    .await?;

    let ack_sub = match req.ack_subject.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(subject) => Some(nc.subscribe(subject.to_string()).await?),
        None => None,
    };
    let mut stream = NatsCsvStreamer::new(nc, reply, ack_sub, req.asset, start, end)
        .with_filters(ExportFilters::from_request(&req));
    let missing = stream
        .stream_channels(&state.parquet_root, &req.channels)
        .await?;
    stream.finish(missing).await?;
    Ok(())
}

/// Publishes a JSON export control frame on a NATS reply subject.
///
/// # Arguments
///
/// * `nc` - Connected NATS client.
/// * `reply` - Subject to publish to.
/// * `frame` - Frame name written to the `Avena-Export-Frame` header.
/// * `value` - JSON body of the message.
///
/// # Errors
///
/// Returns an error if `value` cannot be serialized or the publish fails.
async fn publish_nats_json(
    nc: &async_nats::Client,
    reply: async_nats::Subject,
    frame: &str,
    value: &serde_json::Value,
) -> Result<()> {
    let mut headers = HeaderMap::new();
    headers.insert(EXPORT_FRAME_HEADER, frame);
    nc.publish_with_headers(reply, headers, serde_json::to_vec(value)?.into())
        .await?;
    Ok(())
}

/// Upgrades an HTTP request into a WebSocket export session.
///
/// The session runs [`process_socket`]; its errors are logged, not returned.
///
/// # Arguments
///
/// * `ws` - Axum WebSocket upgrade extractor.
/// * `state` - Shared exporter state.
async fn handle_ws(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| async move {
        if let Err(err) = process_socket(socket, state).await {
            eprintln!("[exporter] websocket error: {err:#}");
        }
    })
}

/// Handles one direct-mode WebSocket export session.
///
/// Reads the request with [`read_export_request`] and serves it with
/// [`serve_export_request`]. If serving fails, it sends an `error` frame, a
/// `complete` frame and a close frame, ignoring send failures. On success the
/// socket is dropped after the `complete` frame without an explicit close frame.
///
/// # Arguments
///
/// * `socket` - Upgraded WebSocket connection.
/// * `state` - Shared exporter state.
///
/// # Errors
///
/// Returns an error if the request cannot be read or parsed, or if the process is
/// in worker mode (not reached in practice, since worker mode starts no WebSocket
/// server).
async fn process_socket(mut socket: WebSocket, state: AppState) -> Result<()> {
    let request = read_export_request(&mut socket).await?;

    match state.mode {
        ExporterMode::Direct => {
            let mut sink = WebSocketSink::new(socket);
            if let Err(err) = serve_export_request(&state.parquet_root, &mut sink, &request).await {
                sink.send_error(&err.to_string()).await.ok();
                sink.send_complete().await.ok();
                sink.send_close().await.ok();
            }
        }
        ExporterMode::Worker => {
            return Err(anyhow!("worker mode does not serve websocket exports"));
        }
    }

    Ok(())
}

/// Reads the initial JSON export request from a WebSocket.
///
/// The first message must be a text message holding an [`ExportRequest`]. If it
/// is any other message type, an `error` frame with `expected JSON request` is
/// sent first.
///
/// # Arguments
///
/// * `socket` - WebSocket to read from.
///
/// # Errors
///
/// Returns an error if the socket closes or fails before a message arrives, if the
/// first message is not text, or if the text is not a valid [`ExportRequest`].
async fn read_export_request(socket: &mut WebSocket) -> Result<ExportRequest> {
    let Some(msg) = socket.next().await else {
        return Err(anyhow!("websocket closed before export request"));
    };

    let Message::Text(text) = msg? else {
        socket
            .send(Message::Text(
                json!({"type":"error","message":"expected JSON request"}).to_string(),
            ))
            .await
            .ok();
        return Err(anyhow!("expected JSON request"));
    };

    let req: ExportRequest =
        serde_json::from_str(&text).map_err(|e| anyhow!("invalid request payload: {e}"))?;
    Ok(req)
}

/// Validates a request and streams its CSV response through an export sink.
///
/// Sorts and deduplicates the channels, checks the range and format, sends the
/// `meta` frame, then streams every channel with [`CsvStreamer`] and finishes with
/// `summary` and `complete`. Unlike [`process_nats_request`], validation failures
/// are returned as errors for the caller to report.
///
/// # Arguments
///
/// * `parquet_root` - Root of the Parquet archive.
/// * `sink` - Transport that receives the frames.
/// * `req` - Export request; cloned before normalization.
///
/// # Errors
///
/// Returns an error if no channels are requested, if `start` or `end` is not RFC
/// 3339, if `end` is before `start`, if the format is not CSV, if a channel's day
/// directory cannot be listed, or if the sink fails to send.
async fn serve_export_request<S: ExportSink + Send>(
    parquet_root: &Path,
    sink: &mut S,
    req: &ExportRequest,
) -> Result<()> {
    let mut req = req.clone();

    if req.channels.is_empty() {
        return Err(anyhow!("no channels requested"));
    }
    req.channels.sort_unstable();
    req.channels.dedup();

    let (start, end) = parse_range(&req.start, &req.end)?;
    if end < start {
        return Err(anyhow!("end must be after start"));
    }

    if !matches!(req.format, ExportFormat::Csv) {
        return Err(anyhow!("parquet streaming not yet supported"));
    }

    let file_name = req.download_name.clone().unwrap_or_else(|| {
        format!(
            "labjack_asset{:03}_{}_{}.csv",
            req.asset,
            start.format("%Y%m%dT%H%M%S"),
            end.format("%Y%m%dT%H%M%S"),
        )
    });

    let plan = plan_export(
        parquet_root,
        None,
        req.asset,
        &req.channels,
        start,
        end,
        ExportFilters::from_request(&req).is_some(),
    )
    .await;
    sink.send_meta(&MetaFrame::new(&file_name, &plan)).await?;

    let mut stream = CsvStreamer::new(sink, req.asset, start, end)
        .with_filters(ExportFilters::from_request(&req));
    let missing = stream.stream_channels(parquet_root, &req.channels).await?;
    stream.finish(missing).await?;
    Ok(())
}

#[async_trait]
/// Transport abstraction for framed export responses.
///
/// Used by [`CsvStreamer`] in direct mode. Worker mode publishes to NATS directly
/// through [`NatsCsvStreamer`] and [`publish_nats_json`] instead. Every method
/// returns an error if the underlying transport fails to send.
trait ExportSink {
    /// Sends the file metadata frame.
    ///
    /// # Arguments
    ///
    /// * `meta` - File name, content type, size estimate and coverage.
    async fn send_meta(&mut self, meta: &MetaFrame<'_>) -> Result<()>;
    /// Sends one CSV payload chunk.
    ///
    /// # Arguments
    ///
    /// * `data` - Raw CSV bytes.
    async fn send_chunk(&mut self, data: Vec<u8>) -> Result<()>;
    /// Sends the final export summary.
    ///
    /// # Arguments
    ///
    /// * `bytes_sent` - Total CSV bytes sent in chunks, including the header line.
    /// * `missing_channels` - Requested channels that produced no rows.
    async fn send_summary(&mut self, bytes_sent: usize, missing_channels: &[u8]) -> Result<()>;
    /// Sends the completion frame.
    async fn send_complete(&mut self) -> Result<()>;
    /// Sends an error frame.
    ///
    /// # Arguments
    ///
    /// * `message` - Human-readable error text.
    async fn send_error(&mut self, message: &str) -> Result<()>;
}

/// WebSocket implementation of [`ExportSink`].
///
/// Control frames go out as JSON text messages and CSV chunks as binary messages.
struct WebSocketSink {
    /// Upgraded client connection.
    socket: WebSocket,
}

impl WebSocketSink {
    /// Wraps a WebSocket as an export sink.
    ///
    /// # Arguments
    ///
    /// * `socket` - Upgraded client connection.
    fn new(socket: WebSocket) -> Self {
        Self { socket }
    }

    /// Sends a WebSocket close frame.
    ///
    /// # Errors
    ///
    /// Returns an error if the send fails.
    async fn send_close(&mut self) -> Result<()> {
        self.socket.send(Message::Close(None)).await?;
        Ok(())
    }
}

#[async_trait]
impl ExportSink for WebSocketSink {
    /// Sends metadata as a text JSON WebSocket message ([`MetaFrame`]).
    async fn send_meta(&mut self, meta: &MetaFrame<'_>) -> Result<()> {
        self.socket
            .send(Message::Text(serde_json::to_string(meta)?))
            .await?;
        Ok(())
    }

    /// Sends a CSV chunk as a binary WebSocket message.
    async fn send_chunk(&mut self, data: Vec<u8>) -> Result<()> {
        self.socket.send(Message::Binary(data)).await?;
        Ok(())
    }

    /// Sends byte count and missing channels as a text JSON message ([`SummaryFrame`]).
    async fn send_summary(&mut self, bytes_sent: usize, missing_channels: &[u8]) -> Result<()> {
        self.socket
            .send(Message::Text(serde_json::to_string(&SummaryFrame {
                frame_type: EXPORT_FRAME_SUMMARY,
                bytes_sent,
                missing_channels,
            })?))
            .await?;
        Ok(())
    }

    /// Sends `{"type":"complete"}` as a text message.
    async fn send_complete(&mut self) -> Result<()> {
        self.socket
            .send(Message::Text(json!({"type":"complete"}).to_string()))
            .await?;
        Ok(())
    }

    /// Sends a text JSON error message ([`ErrorFrame`]).
    async fn send_error(&mut self, message: &str) -> Result<()> {
        self.socket
            .send(Message::Text(serde_json::to_string(&ErrorFrame {
                frame_type: EXPORT_FRAME_ERROR,
                message,
            })?))
            .await?;
        Ok(())
    }
}

/// Bytes reserved in a chunk buffer beyond its chunk size, so the row that crosses
/// the size normally fits without the buffer being reallocated and copied.
const CHUNK_SLACK: usize = 4096;
/// Finished chunks the CSV thread may hold ready while the previous ones are sent.
const CSV_CHUNKS_AHEAD: usize = 2;

/// What an export reads, handed to its CSV thread ([`spawn_csv`]).
struct CsvJob {
    /// Root of the Parquet archive.
    root: PathBuf,
    /// Asset number used to locate the Parquet partitions.
    asset: u32,
    /// Inclusive start of the export range.
    start: DateTime<Utc>,
    /// Inclusive end of the export range.
    end: DateTime<Utc>,
    /// Filters asked for; `None` for a plain export.
    filters: Option<ExportFilters>,
    /// Channels to export, in order.
    channels: Vec<u8>,
}

/// Starts building an export's CSV on a blocking thread.
///
/// The CSV thread formats the rows that a reader thread ([`read_rows`]) reads one
/// merge slice ahead, so decoding the next file overlaps formatting the current
/// one, also across channels. The channels come one after another, in the given
/// order, and the CSV is cut into chunks: the first starts with the header line,
/// and every chunk except the last is at least `chunk_size` bytes, exceeding it by
/// less than one row. The chunks are sent in order on the returned receiver, up to
/// [`CSV_CHUNKS_AHEAD`] ahead of the caller, so building the next chunks overlaps
/// sending the current one and waiting for acks, and none of it blocks the async
/// runtime. Memory stays bounded by two merge slices (one being formatted, one read
/// ahead) and, besides the chunk being sent, [`CSV_CHUNKS_AHEAD`] ready chunks and
/// the one being built. The caller stops both threads by dropping the receiver:
/// each ends at its next hand-over, the reader after the slice it is reading.
///
/// # Returns
///
/// The chunk receiver, and the CSV thread's handle, which yields the channels that
/// produced no rows in the range, in request order, once every chunk is sent. On
/// the first error from listing a channel's day folder, the handle yields it,
/// prefixed with `channel NN:`, after the chunks completed before it.
fn spawn_csv(
    job: CsvJob,
    chunk_size: usize,
) -> (
    tokio::sync::mpsc::Receiver<Vec<u8>>,
    tokio::task::JoinHandle<Result<Vec<u8>>>,
) {
    let (tx, rx) = tokio::sync::mpsc::channel(CSV_CHUNKS_AHEAD);
    let handle = tokio::task::spawn_blocking(move || {
        let filtered = job.filters.is_some();
        let (read_tx, read_rx) = std::sync::mpsc::sync_channel(0);
        std::thread::Builder::new()
            .name("export-reader".into())
            .spawn(move || read_rows(&job, &read_tx))
            .context("failed to start the export reader thread")?;
        CsvBuilder::new(filtered, chunk_size, tx).run(read_rx)
    });
    (rx, handle)
}

/// Rows of an export in CSV order, from [`read_rows`] to [`CsvBuilder`].
enum ReadItem {
    /// The following rows belong to this channel.
    Channel(u8),
    /// Rows of one merge slice of a channel without filters.
    Plain(MergedRows),
    /// Rows of a channel with filters, with their filtered values, and the table
    /// their calibration indices refer to.
    Filtered(Vec<filters::FilteredRow<FilterInputRow>>, CalibrationTable),
    /// The current channel's day folders could not be listed; nothing follows.
    Failed(anyhow::Error),
    /// Every channel was read.
    Done,
}

/// Reads the rows of every channel of an export, in order, and hands them over.
///
/// A channel with filters goes through [`FilteredChannelRows`]. Otherwise, for each
/// UTC date from the start date to the end date inclusive, groups the `.parquet`
/// files in `<root>/assetNNN/YYYY-MM-DD/chNN/` (skipping days whose directory does
/// not exist) with [`overlapping_file_groups`], and hands over each group's rows,
/// one merge slice at a time, in time order with every exact duplicate sample once
/// (see [`read_merged_rows`]). For an archive without overlapping files this is the
/// same as each file's rows in turn. A file that fails to read is logged and
/// skipped, and the export continues; a day folder that cannot be listed ends it
/// with [`ReadItem::Failed`].
///
/// `tx` is a rendezvous channel, so this runs one item ahead of the formatter and
/// returns as soon as the formatter has gone.
fn read_rows(job: &CsvJob, tx: &std::sync::mpsc::SyncSender<ReadItem>) {
    let start_ns = datetime_to_unix_ns(job.start);
    let end_ns = datetime_to_unix_ns(job.end);
    let send = |item| tx.send(item).is_ok();
    for &channel in &job.channels {
        if !send(ReadItem::Channel(channel)) {
            return;
        }
        if let Some(settings) = job.filters.as_ref().and_then(|f| f.for_channel(channel)) {
            let mut rows = match FilteredChannelRows::new(
                &job.root, job.asset, channel, job.start, job.end, settings,
            ) {
                Ok(rows) => rows,
                Err(err) => {
                    send(ReadItem::Failed(err));
                    return;
                }
            };
            while let Some((batch, calibrations)) = rows.next_batch() {
                if !send(ReadItem::Filtered(batch, calibrations)) {
                    return;
                }
            }
            continue;
        }
        for day in date_range(job.start.date_naive(), job.end.date_naive()) {
            let day_dir = job
                .root
                .join(format!("asset{:03}", job.asset))
                .join(day.format("%Y-%m-%d").to_string())
                .join(format!("ch{channel:02}"));
            if !day_dir.exists() {
                continue;
            }
            let groups = match overlapping_file_groups(&day_dir, start_ns, end_ns) {
                Ok(groups) => groups,
                Err(err) => {
                    send(ReadItem::Failed(err));
                    return;
                }
            };
            for group in groups {
                for (from_ns, to_ns) in merge_slices(&group, start_ns, end_ns) {
                    if !send(ReadItem::Plain(read_merged_rows(&group, from_ns, to_ns))) {
                        return;
                    }
                }
            }
        }
    }
    send(ReadItem::Done);
}

/// Formats an export's rows into CSV chunks on its CSV thread; see [`spawn_csv`].
struct CsvBuilder {
    /// Whether the export has a `filtered_value` column.
    filtered: bool,
    /// Buffer size in bytes at which a chunk is sent.
    chunk_size: usize,
    /// CSV bytes not yet sent; starts with the header line.
    chunk: Vec<u8>,
    /// Row formatter.
    rows: CsvRowWriter,
    /// Where finished chunks go.
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
}

impl CsvBuilder {
    /// Creates a builder and writes the CSV header (with `filtered_value` when
    /// `filtered`) into the first chunk.
    fn new(filtered: bool, chunk_size: usize, tx: tokio::sync::mpsc::Sender<Vec<u8>>) -> Self {
        let mut chunk = Vec::with_capacity(chunk_size + CHUNK_SLACK);
        chunk.extend_from_slice(if filtered {
            CSV_HEADER_FILTERED
        } else {
            CSV_HEADER
        });
        Self {
            filtered,
            chunk_size,
            chunk,
            rows: CsvRowWriter::new(),
            tx,
        }
    }

    /// Writes every row from the reader, sends the last chunk and returns the
    /// channels without rows.
    ///
    /// Each row's calibration is applied to its raw value. In a filtered export, a
    /// channel without filters gets its calibrated value as its filtered value.
    ///
    /// # Errors
    ///
    /// Returns the reader's channel error, prefixed with `channel NN:`, an error if
    /// the reader stopped early, or an error if the chunk receiver was dropped.
    fn run(mut self, items: std::sync::mpsc::Receiver<ReadItem>) -> Result<Vec<u8>> {
        let plain = if self.filtered {
            FilteredColumn::Calibrated
        } else {
            FilteredColumn::Absent
        };
        let mut missing = Vec::new();
        let mut current: Option<(u8, bool)> = None;
        loop {
            let item = items
                .recv()
                .map_err(|_| anyhow!("export reader stopped unexpectedly"))?;
            match item {
                ReadItem::Channel(channel) => {
                    if let Some((previous, false)) = current {
                        missing.push(previous);
                    }
                    current = Some((channel, false));
                    self.rows.set_channel(channel);
                }
                ReadItem::Plain(merged) => {
                    if let Some((_, found)) = current.as_mut() {
                        *found |= !merged.rows.is_empty();
                    }
                    for &(timestamp_unix_ns, raw_value, calibration) in &merged.rows {
                        let (spec, calibration_id) = &merged.calibrations[calibration];
                        self.rows.write_row(
                            &mut self.chunk,
                            timestamp_unix_ns,
                            raw_value,
                            spec,
                            calibration_id,
                            plain,
                        );
                        self.end_row()?;
                    }
                }
                ReadItem::Filtered(batch, calibrations) => {
                    if let Some((_, found)) = current.as_mut() {
                        *found |= !batch.is_empty();
                    }
                    for filtered in batch {
                        let row = filtered.row;
                        let (spec, calibration_id) = &calibrations[row.calibration];
                        self.rows.write_row(
                            &mut self.chunk,
                            row.timestamp_unix_ns,
                            row.raw_value,
                            spec,
                            calibration_id,
                            FilteredColumn::Value(filtered.filtered),
                        );
                        self.end_row()?;
                    }
                }
                ReadItem::Failed(err) => {
                    let channel = current.map_or(0, |(channel, _)| channel);
                    return Err(anyhow!("channel {channel:02}: {err}"));
                }
                ReadItem::Done => break,
            }
        }
        if let Some((previous, false)) = current {
            missing.push(previous);
        }
        self.send_chunk()?;
        Ok(missing)
    }

    /// Sends the current buffer as one chunk, unless it is empty.
    ///
    /// # Errors
    ///
    /// Returns an error if the receiver was dropped.
    fn send_chunk(&mut self) -> Result<()> {
        if self.chunk.is_empty() {
            return Ok(());
        }
        let next = Vec::with_capacity(self.chunk_size + CHUNK_SLACK);
        let data = std::mem::replace(&mut self.chunk, next);
        self.tx
            .blocking_send(data)
            .map_err(|_| anyhow!("export stopped"))
    }

    /// Sends the buffer once it has reached the chunk size.
    ///
    /// # Errors
    ///
    /// Returns an error if the receiver was dropped.
    fn end_row(&mut self) -> Result<()> {
        if self.chunk.len() >= self.chunk_size {
            self.send_chunk()?;
        }
        Ok(())
    }
}

/// CSV streamer for direct WebSocket exports.
///
/// Builds the CSV on a CSV thread ([`spawn_csv`]) and hands it to an
/// [`ExportSink`] in chunks of about [`Self::CHUNK_SIZE`] bytes. There is no ack
/// protocol; backpressure comes from awaiting each send on the sink.
struct CsvStreamer<'a, S: ExportSink + Send> {
    /// Transport that receives the frames.
    sink: &'a mut S,
    /// CSV bytes handed to the sink so far.
    bytes_sent: usize,
    /// Asset number used to locate the Parquet partitions.
    asset: u32,
    /// Inclusive start of the export range.
    start: DateTime<Utc>,
    /// Inclusive end of the export range.
    end: DateTime<Utc>,
    /// Filters asked for; `None` for a plain export.
    filters: Option<ExportFilters>,
}

/// CSV streamer for NATS worker exports.
///
/// Builds the CSV on a CSV thread ([`spawn_csv`]) and publishes it as `chunk`
/// frames (raw bytes with the header `Avena-Export-Frame: chunk`) to the reply
/// subject, each at least [`Self::CHUNK_SIZE`] (512 KiB) except the last,
/// exceeding it by less than one row. After every [`Self::FLUSH_EVERY_CHUNKS`] (8)
/// chunks it flushes the NATS client and, when the request named an
/// `ack_subject`, waits until the client has published one ack message per chunk
/// sent, allowing [`Self::ACK_TIMEOUT_SECS`] (30 s) for each. The content of ack
/// messages is ignored, except that a cancel message (see [`is_cancel_message`])
/// stops the export: messages already on the ack subject are read before every
/// chunk, so at most the chunk being published when the cancel arrives still goes
/// out. Without an ack subject the worker only flushes, and nothing stops it from
/// outrunning a slow client.
struct NatsCsvStreamer {
    /// Connected NATS client.
    client: async_nats::Client,
    /// Reply subject of the export request.
    reply: async_nats::Subject,
    /// Subscription to the request's `ack_subject`, if one was given.
    ack_sub: Option<async_nats::Subscriber>,
    /// Chunks published since the last forced client flush.
    chunks_since_flush: usize,
    /// Chunks published and not yet acknowledged by the client.
    unacked: usize,
    /// Chunks published so far.
    chunks_sent: usize,
    /// CSV bytes published so far.
    bytes_sent: usize,
    /// Asset number used to locate the Parquet partitions.
    asset: u32,
    /// Inclusive start of the export range.
    start: DateTime<Utc>,
    /// Inclusive end of the export range.
    end: DateTime<Utc>,
    /// Filters asked for; `None` for a plain export.
    filters: Option<ExportFilters>,
}

impl NatsCsvStreamer {
    /// Buffer size in bytes at which a `chunk` frame is published (512 KiB).
    const CHUNK_SIZE: usize = 512 * 1024;
    /// Number of chunks published between forced NATS flushes and between ack
    /// waits.
    const FLUSH_EVERY_CHUNKS: usize = 8;
    /// Maximum time to wait for each client chunk acknowledgement, in seconds.
    const ACK_TIMEOUT_SECS: u64 = 30;

    /// Creates a NATS CSV streamer.
    ///
    /// # Arguments
    ///
    /// * `client` - Connected NATS client.
    /// * `reply` - Reply subject of the export request.
    /// * `ack_sub` - Subscription to the client's ack subject, or `None` to skip
    ///   ack waits.
    /// * `asset` - Asset number used to locate the Parquet partitions.
    /// * `start` - Inclusive start of the export range.
    /// * `end` - Inclusive end of the export range.
    fn new(
        client: async_nats::Client,
        reply: async_nats::Subject,
        ack_sub: Option<async_nats::Subscriber>,
        asset: u32,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> Self {
        Self {
            client,
            reply,
            ack_sub,
            chunks_since_flush: 0,
            unacked: 0,
            chunks_sent: 0,
            bytes_sent: 0,
            asset,
            start,
            end,
            filters: None,
        }
    }

    /// Sets the filters of the export. With `Some`, the header gets a
    /// `filtered_value` column and every row a value for it.
    fn with_filters(mut self, filters: Option<ExportFilters>) -> Self {
        self.filters = filters;
        self
    }

    /// Streams all requested channels, one after another, in the given order.
    ///
    /// The CSV is built by [`spawn_csv`] and every chunk is published with
    /// [`Self::publish_chunk`] as soon as it is ready.
    ///
    /// # Arguments
    ///
    /// * `parquet_root` - Root of the Parquet archive.
    /// * `channels` - Channels to export.
    ///
    /// # Returns
    ///
    /// The channels that produced no rows in the range, in request order.
    ///
    /// # Errors
    ///
    /// Returns [`ExportCancelled`] if the client cancelled, an error if a publish,
    /// flush or ack wait fails, or the first channel error from [`spawn_csv`],
    /// prefixed with `channel NN:`, after the chunks completed before it.
    async fn stream_channels(&mut self, parquet_root: &Path, channels: &[u8]) -> Result<Vec<u8>> {
        let (mut chunks, csv) = spawn_csv(
            CsvJob {
                root: parquet_root.to_path_buf(),
                asset: self.asset,
                start: self.start,
                end: self.end,
                filters: self.filters.clone(),
                channels: channels.to_vec(),
            },
            Self::CHUNK_SIZE,
        );
        while let Some(data) = chunks.recv().await {
            self.publish_chunk(data).await?;
        }
        csv.await.map_err(|e| anyhow!("CSV thread failed: {e}"))?
    }

    /// Publishes one `chunk` frame.
    ///
    /// First reads what has arrived on the ack subject ([`Self::poll_ack_subject`]),
    /// so a cancel stops the export before the next chunk. Adds the chunk to
    /// `bytes_sent`, flushes the NATS client every [`Self::FLUSH_EVERY_CHUNKS`]
    /// chunks, and calls [`Self::wait_for_acks`] once that many chunks are
    /// unacknowledged.
    ///
    /// # Errors
    ///
    /// Returns [`ExportCancelled`] if the client cancelled, or an error if the
    /// publish or flush fails, or if [`Self::wait_for_acks`] fails.
    async fn publish_chunk(&mut self, data: Vec<u8>) -> Result<()> {
        self.poll_ack_subject()?;
        let len = data.len();
        let mut headers = HeaderMap::new();
        headers.insert(EXPORT_FRAME_HEADER, EXPORT_FRAME_CHUNK);
        self.client
            .publish_with_headers(self.reply.clone(), headers, data.into())
            .await?;
        self.bytes_sent += len;
        self.chunks_sent += 1;
        self.chunks_since_flush += 1;
        if self.ack_sub.is_some() {
            self.unacked += 1;
        }
        if self.chunks_since_flush >= Self::FLUSH_EVERY_CHUNKS {
            self.client.flush().await?;
            self.chunks_since_flush = 0;
        }
        if self.unacked >= Self::FLUSH_EVERY_CHUNKS {
            self.wait_for_acks().await?;
        }
        Ok(())
    }

    /// Returns the error for a cancel seen after the chunks sent so far.
    fn cancelled(&self) -> anyhow::Error {
        ExportCancelled {
            chunks_sent: self.chunks_sent,
            bytes_sent: self.bytes_sent,
        }
        .into()
    }

    /// Counts one message from the ack subject: an ack, or a cancel.
    ///
    /// # Errors
    ///
    /// Returns [`ExportCancelled`] if the message is a cancel.
    fn handle_ack_message(&mut self, message: &async_nats::Message) -> Result<()> {
        if is_cancel_message(message) {
            return Err(self.cancelled());
        }
        self.unacked = self.unacked.saturating_sub(1);
        Ok(())
    }

    /// Reads, without waiting, every message already received on the ack subject.
    ///
    /// # Errors
    ///
    /// Returns [`ExportCancelled`] if one of them is a cancel.
    fn poll_ack_subject(&mut self) -> Result<()> {
        use futures_util::FutureExt as _;
        loop {
            let Some(ack_sub) = self.ack_sub.as_mut() else {
                return Ok(());
            };
            match ack_sub.next().now_or_never() {
                Some(Some(message)) => self.handle_ack_message(&message)?,
                _ => return Ok(()),
            }
        }
    }

    /// Waits until the client has acknowledged every chunk sent so far.
    ///
    /// Returns at once if there is no ack subscription or no unacknowledged chunk.
    /// Otherwise flushes the client so the chunks actually leave, then waits for
    /// messages on the ack subject until every chunk is acknowledged, allowing
    /// [`Self::ACK_TIMEOUT_SECS`] for each.
    ///
    /// # Errors
    ///
    /// Returns [`ExportCancelled`] if a cancel arrives, or an error if the flush
    /// fails, if any ack takes longer than [`Self::ACK_TIMEOUT_SECS`], or if the ack
    /// subscription closes.
    async fn wait_for_acks(&mut self) -> Result<()> {
        if self.ack_sub.is_none() || self.unacked == 0 {
            return Ok(());
        }
        self.client.flush().await?;
        while self.unacked > 0 {
            let Some(ack_sub) = self.ack_sub.as_mut() else {
                return Ok(());
            };
            let message = tokio::time::timeout(
                std::time::Duration::from_secs(Self::ACK_TIMEOUT_SECS),
                ack_sub.next(),
            )
            .await
            .map_err(|_| anyhow!("timed out waiting for export chunk acknowledgement"))?
            .ok_or_else(|| anyhow!("export acknowledgement subscription closed"))?;
            self.handle_ack_message(&message)?;
        }
        Ok(())
    }

    /// Waits for outstanding acks and sends summary and completion frames.
    ///
    /// Call after [`Self::stream_channels`], which publishes every chunk. Waits for
    /// all outstanding acks, then publishes `summary`
    /// (`{"type":"summary","bytesSent":N,"missingChannels":[...]}` with the channels
    /// sorted and deduplicated) and `complete` (`{"type":"complete"}`), and flushes
    /// the client.
    ///
    /// # Arguments
    ///
    /// * `missing_channels` - Channels that produced no rows.
    ///
    /// # Errors
    ///
    /// Returns an error if a publish, flush or ack wait fails.
    async fn finish(mut self, mut missing_channels: Vec<u8>) -> Result<()> {
        self.wait_for_acks().await?;
        missing_channels.sort_unstable();
        missing_channels.dedup();
        publish_nats_json(
            &self.client,
            self.reply.clone(),
            EXPORT_FRAME_SUMMARY,
            &json!({
                "type": "summary",
                "bytesSent": self.bytes_sent,
                "missingChannels": missing_channels
            }),
        )
        .await?;
        publish_nats_json(
            &self.client,
            self.reply.clone(),
            EXPORT_FRAME_COMPLETE,
            &json!({"type":"complete"}),
        )
        .await?;
        self.client.flush().await?;
        Ok(())
    }
}

impl<'a, S: ExportSink + Send> CsvStreamer<'a, S> {
    /// Buffer size in bytes at which a chunk is sent to the sink (128 KiB).
    const CHUNK_SIZE: usize = 128 * 1024;

    /// Creates a direct CSV streamer.
    ///
    /// # Arguments
    ///
    /// * `sink` - Transport that receives the frames.
    /// * `asset` - Asset number used to locate the Parquet partitions.
    /// * `start` - Inclusive start of the export range.
    /// * `end` - Inclusive end of the export range.
    fn new(sink: &'a mut S, asset: u32, start: DateTime<Utc>, end: DateTime<Utc>) -> Self {
        Self {
            sink,
            bytes_sent: 0,
            asset,
            start,
            end,
            filters: None,
        }
    }

    /// Sets the filters of the export. With `Some`, the header gets a
    /// `filtered_value` column and every row a value for it.
    fn with_filters(mut self, filters: Option<ExportFilters>) -> Self {
        self.filters = filters;
        self
    }

    /// Streams all requested channels, one after another, in the given order.
    ///
    /// The CSV is built by [`spawn_csv`] and every chunk is sent as soon as it is
    /// ready.
    ///
    /// # Arguments
    ///
    /// * `parquet_root` - Root of the Parquet archive.
    /// * `channels` - Channels to export.
    ///
    /// # Returns
    ///
    /// The channels that produced no rows in the range, in request order.
    ///
    /// # Errors
    ///
    /// Returns an error if the sink fails to send, or the first channel error from
    /// [`spawn_csv`], prefixed with `channel NN:`, after the chunks completed
    /// before it.
    async fn stream_channels(&mut self, parquet_root: &Path, channels: &[u8]) -> Result<Vec<u8>> {
        let (mut chunks, csv) = spawn_csv(
            CsvJob {
                root: parquet_root.to_path_buf(),
                asset: self.asset,
                start: self.start,
                end: self.end,
                filters: self.filters.clone(),
                channels: channels.to_vec(),
            },
            Self::CHUNK_SIZE,
        );
        while let Some(data) = chunks.recv().await {
            self.bytes_sent += data.len();
            self.sink.send_chunk(data).await?;
        }
        csv.await.map_err(|e| anyhow!("CSV thread failed: {e}"))?
    }

    /// Sends the summary and completion frames.
    ///
    /// Call after [`Self::stream_channels`], which sends every chunk. The missing
    /// channels are sorted and deduplicated.
    ///
    /// # Arguments
    ///
    /// * `missing_channels` - Channels that produced no rows.
    ///
    /// # Errors
    ///
    /// Returns an error if the sink fails to send.
    async fn finish(self, mut missing_channels: Vec<u8>) -> Result<()> {
        missing_channels.sort_unstable();
        missing_channels.dedup();
        self.sink
            .send_summary(self.bytes_sent, &missing_channels)
            .await?;
        self.sink.send_complete().await?;
        Ok(())
    }
}

/// Formats timestamps exactly like chrono's `to_rfc3339`, faster.
///
/// Archived rows arrive in time order, so the date and time up to the second
/// changes only once per 100-2,000 rows. That part is built once per second
/// with chrono; only the fractional part is written per row, digit by digit,
/// following chrono's `to_rfc3339` rule: no fraction for whole seconds,
/// otherwise 3, 6 or 9 digits for millisecond, microsecond or nanosecond
/// precision.
///
/// Correctness does not depend on order: out-of-order timestamps only make the
/// prefix rebuild more often.
struct Rfc3339Formatter {
    /// Unix second the cached prefix belongs to, or `None` before the first call.
    second: Option<i64>,
    /// `YYYY-MM-DDTHH:MM:SS` text for the cached `second`.
    prefix: String,
}

impl Rfc3339Formatter {
    /// Creates a formatter with an empty cache.
    fn new() -> Self {
        Self {
            second: None,
            prefix: String::new(),
        }
    }

    /// Appends one timestamp to `out`, reusing the date and time prefix if the
    /// second is unchanged since the previous call.
    ///
    /// # Arguments
    ///
    /// * `out` - Buffer the text is appended to.
    /// * `timestamp_unix_ns` - Nanoseconds since the Unix epoch; any `i64`,
    ///   including negative values.
    ///
    /// # Examples
    ///
    /// ```text
    /// 1_790_000_000_008_000_000 -> "2026-09-21T14:13:20.008+00:00"
    /// 1_790_000_000_008_123_000 -> "2026-09-21T14:13:20.008123+00:00"
    /// 1_790_000_000_000_000_000 -> "2026-09-21T14:13:20+00:00"
    /// ```
    fn write(&mut self, out: &mut Vec<u8>, timestamp_unix_ns: i64) {
        let second = timestamp_unix_ns.div_euclid(1_000_000_000);
        let nanos = timestamp_unix_ns.rem_euclid(1_000_000_000) as u32;
        if self.second != Some(second) {
            // Seconds-based constructor: `second * 1e9` would overflow near i64::MIN.
            let text = DateTime::<Utc>::from_timestamp(second, 0)
                .map(|instant| instant.to_rfc3339())
                .unwrap_or_default();
            // Whole seconds render as "<date>T<time>+00:00"; keep the part before the offset.
            self.prefix = text.trim_end_matches("+00:00").to_string();
            self.second = Some(second);
        }
        out.extend_from_slice(self.prefix.as_bytes());
        if nanos == 0 {
        } else if nanos.is_multiple_of(1_000_000) {
            push_fraction(out, nanos / 1_000_000, 3);
        } else if nanos.is_multiple_of(1_000) {
            push_fraction(out, nanos / 1_000, 6);
        } else {
            push_fraction(out, nanos, 9);
        }
        out.extend_from_slice(b"+00:00");
    }
}

/// Appends `.` and `value` as exactly `width` decimal digits, zero-padded, like
/// `write!(out, ".{value:0width$}")` for a `value` below `10^width`.
///
/// # Arguments
///
/// * `out` - Buffer the text is appended to.
/// * `value` - Fraction of a second in units of `10^-width` s.
/// * `width` - Number of digits, at most 9.
fn push_fraction(out: &mut Vec<u8>, mut value: u32, width: usize) {
    let mut text = *b".000000000";
    for digit in text[1..=width].iter_mut().rev() {
        *digit = b'0' + (value % 10) as u8;
        value /= 10;
    }
    out.extend_from_slice(&text[..=width]);
}

/// Value column of a CSV row after `calibration_id`, if the export has one.
#[derive(Clone, Copy)]
enum FilteredColumn {
    /// Plain export: no `filtered_value` column.
    Absent,
    /// Channel without filters in a filtered export: the calibrated value again.
    Calibrated,
    /// Filtered value of the row.
    Value(f64),
}

/// Number of slots in [`ValueTextCache`]; a power of two.
const VALUE_CACHE_SLOTS: usize = 4096;
/// Longest `raw,calibrated` text a [`ValueTextCache`] slot holds, bytes.
const VALUE_CACHE_TEXT: usize = 48;
/// Lookups over which [`ValueTextCache`] measures its hit rate.
const VALUE_CACHE_WINDOW: u32 = 1024;
/// Rows a [`ValueTextCache`] formats directly after a window with fewer than one hit
/// in four, before it tries the table again.
const VALUE_CACHE_BYPASS: u32 = 64 * 1024;

/// One cached `raw,calibrated` text of [`ValueTextCache`].
#[derive(Clone, Copy)]
struct ValueSlot {
    /// `f64::to_bits` of the raw value.
    bits: u64,
    /// Formula generation the text belongs to; 0 for an empty slot.
    generation: u32,
    /// Length of the raw part of `text`, before the comma.
    raw_len: u8,
    /// Length of `text`.
    len: u8,
    /// `{raw},{calibrated}` as written by `write!`.
    text: [u8; VALUE_CACHE_TEXT],
}

/// Remembers the `raw_value,calibrated_value` text of recently written raw values.
///
/// Values come from a 16-bit converter and repeat heavily (the archive stores them
/// dictionary-encoded), while formatting two `f64` with `Display` is the largest
/// cost of a CSV row. This direct-mapped table, keyed by the raw value's bits under
/// the current calibration formula, lets a repeated value be copied instead. The
/// text is exactly what `write!(out, "{raw},{calibrated}")` produces, because a
/// cached entry is that output, and a calibrated value is a pure function of the
/// raw bits and the formula's coefficients (compared bit for bit, so `-0.0` and
/// `0.0` coefficients are different formulas). A different formula starts a new
/// generation, which empties the table without touching it. Data with few repeats
/// (a wide-ranging signal) would only pay for the lookups, so after a window of
/// [`VALUE_CACHE_WINDOW`] lookups with fewer than a quarter hits the table is
/// bypassed for [`VALUE_CACHE_BYPASS`] rows.
struct ValueTextCache {
    /// Slots, allocated on first use.
    slots: Vec<ValueSlot>,
    /// Formula the current generation's texts were calibrated with.
    formula: CalibrationFormula,
    /// Current generation, never 0.
    generation: u32,
    /// Lookups in the current window.
    lookups: u32,
    /// Hits in the current window.
    hits: u32,
    /// Rows still to format without the table.
    bypass: u32,
}

impl ValueTextCache {
    /// Creates an empty cache.
    fn new() -> Self {
        Self {
            slots: Vec::new(),
            formula: CalibrationFormula::Identity,
            generation: 1,
            lookups: 0,
            hits: 0,
            bypass: 0,
        }
    }

    /// Appends `{raw},{calibrated}` to `out`, `calibrated` being `formula` applied
    /// to `raw`.
    ///
    /// # Returns
    ///
    /// Where the calibrated text starts in `out`; it runs to the end of `out`.
    fn write(&mut self, out: &mut Vec<u8>, raw: f64, spec: &CalibrationSpec) -> usize {
        let start = out.len();
        if self.bypass > 0 {
            self.bypass -= 1;
            return start + write_values(out, raw, spec) + 1;
        }
        self.lookups += 1;
        if self.lookups == VALUE_CACHE_WINDOW {
            if self.hits < VALUE_CACHE_WINDOW / 4 {
                self.bypass = VALUE_CACHE_BYPASS;
            }
            self.lookups = 0;
            self.hits = 0;
        }
        if !same_formula(&self.formula, &spec.formula) {
            self.formula = spec.formula.clone();
            self.generation = self.generation.wrapping_add(1);
            if self.generation == 0 {
                self.slots.clear();
                self.generation = 1;
            }
        }
        if self.slots.is_empty() {
            self.slots = vec![
                ValueSlot {
                    bits: 0,
                    generation: 0,
                    raw_len: 0,
                    len: 0,
                    text: [0; VALUE_CACHE_TEXT],
                };
                VALUE_CACHE_SLOTS
            ];
        }
        let bits = raw.to_bits();
        let index =
            (bits.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> (64 - VALUE_CACHE_SLOTS.ilog2())) as usize;
        let slot = &mut self.slots[index];
        if slot.generation == self.generation && slot.bits == bits {
            self.hits += 1;
            out.extend_from_slice(&slot.text[..usize::from(slot.len)]);
            return start + usize::from(slot.raw_len) + 1;
        }
        let raw_len = write_values(out, raw, spec);
        let text = &out[start..];
        if text.len() <= VALUE_CACHE_TEXT {
            slot.bits = bits;
            slot.generation = self.generation;
            slot.raw_len = raw_len as u8;
            slot.len = text.len() as u8;
            slot.text[..text.len()].copy_from_slice(text);
        }
        start + raw_len + 1
    }
}

/// Appends `{raw},{calibrated}` to `out`, `calibrated` being `spec` applied to `raw`.
///
/// # Returns
///
/// The length of the raw part, before the comma.
fn write_values(out: &mut Vec<u8>, raw: f64, spec: &CalibrationSpec) -> usize {
    let start = out.len();
    let _ = write!(out, "{raw},{}", spec.apply(raw));
    // `Display` of a float has no comma, so the first one ends the raw value.
    out[start..].iter().position(|b| *b == b',').unwrap_or(0)
}

/// Tells whether two formulas give the same result for every input: same kind and
/// coefficients with the same bits.
fn same_formula(a: &CalibrationFormula, b: &CalibrationFormula) -> bool {
    let same = |x: &f64, y: &f64| x.to_bits() == y.to_bits();
    match (a, b) {
        (CalibrationFormula::Identity, CalibrationFormula::Identity) => true,
        (
            CalibrationFormula::Linear { a: a1, b: b1 },
            CalibrationFormula::Linear { a: a2, b: b2 },
        ) => same(a1, a2) && same(b1, b2),
        (
            CalibrationFormula::Polynomial { coeffs: c1 },
            CalibrationFormula::Polynomial { coeffs: c2 },
        ) => c1.len() == c2.len() && c1.iter().zip(c2).all(|(x, y)| same(x, y)),
        _ => false,
    }
}

/// Writes export CSV rows into a chunk buffer.
///
/// A row is `<timestamp>,chNN,<raw_value>,<calibrated_value>,<calibration_id>`, plus
/// `,<filtered_value>` in a filtered export, then `\n`: byte for byte what
/// `writeln!` with `{}` for every field gives (floats in Rust's default `Display`
/// format, the filtered value empty when it is not finite). It formats the
/// timestamp with [`Rfc3339Formatter`] and the values through [`ValueTextCache`],
/// and builds `,chNN,` once per channel, so a row normally costs no allocation and
/// at most one float formatting (the filtered value).
struct CsvRowWriter {
    /// Timestamp formatter, shared by every row of the export.
    timestamps: Rfc3339Formatter,
    /// Recent `raw,calibrated` texts.
    values: ValueTextCache,
    /// `,chNN,` of the channel being written.
    channel_field: Vec<u8>,
}

impl CsvRowWriter {
    /// Creates a writer; call [`Self::set_channel`] before the first row.
    fn new() -> Self {
        Self {
            timestamps: Rfc3339Formatter::new(),
            values: ValueTextCache::new(),
            channel_field: Vec::new(),
        }
    }

    /// Sets the channel written in the following rows.
    fn set_channel(&mut self, channel: u8) {
        self.channel_field.clear();
        let _ = write!(self.channel_field, ",ch{channel:02},");
    }

    /// Appends one row to `out`.
    ///
    /// # Arguments
    ///
    /// * `out` - Chunk buffer.
    /// * `timestamp_unix_ns` - Sample time.
    /// * `raw_value` - Value stored in the Parquet file.
    /// * `spec` - Calibration of the row's file.
    /// * `calibration_id` - Calibration id written in the fifth column.
    /// * `filtered` - The `filtered_value` column, if any.
    fn write_row(
        &mut self,
        out: &mut Vec<u8>,
        timestamp_unix_ns: i64,
        raw_value: f64,
        spec: &CalibrationSpec,
        calibration_id: &str,
        filtered: FilteredColumn,
    ) {
        self.timestamps.write(out, timestamp_unix_ns);
        out.extend_from_slice(&self.channel_field);
        let calibrated_start = self.values.write(out, raw_value, spec);
        let calibrated_end = out.len();
        out.push(b',');
        out.extend_from_slice(calibration_id.as_bytes());
        match filtered {
            FilteredColumn::Absent => {}
            FilteredColumn::Calibrated => {
                out.push(b',');
                if spec.apply(raw_value).is_finite() {
                    out.extend_from_within(calibrated_start..calibrated_end);
                }
            }
            FilteredColumn::Value(value) => {
                out.push(b',');
                if value.is_finite() {
                    let _ = write!(out, "{value}");
                }
            }
        }
        out.push(b'\n');
    }
}

/// Converts an instant to Unix nanoseconds, clamping outside the i64 range.
///
/// Instants too far in the future become `i64::MAX` and instants too far in the
/// past become `i64::MIN` (roughly outside the years 1677 to 2262), so a very wide
/// request range still covers every stored sample.
///
/// # Arguments
///
/// * `instant` - Instant to convert.
fn datetime_to_unix_ns(instant: DateTime<Utc>) -> i64 {
    instant
        .timestamp_nanos_opt()
        .unwrap_or(if instant.timestamp() < 0 {
            i64::MIN
        } else {
            i64::MAX
        })
}

/// Rows of one Parquet file that fall inside an export range.
struct MatchedFile {
    /// Calibration read from the file's `calibration` metadata, or identity.
    calibration: CalibrationSpec,
    /// Calibration id for the CSV, from [`CalibrationSpec::id_or_default`].
    calibration_id: String,
    /// `(timestamp_unix_ns, raw_value)` pairs in the order stored in the file.
    rows: Vec<(i64, f64)>,
}

/// Returns whether a row group's timestamp statistics overlap `[start_ns, end_ns]`.
///
/// Uses the min/max statistics of column 0 (`timestamp_unix_ns`). Row groups
/// without usable INT64 statistics are always read, so the check can only skip
/// work, never lose rows.
///
/// # Arguments
///
/// * `meta` - Metadata of the row group.
/// * `start_ns` - Inclusive range start, Unix nanoseconds.
/// * `end_ns` - Inclusive range end, Unix nanoseconds.
fn row_group_may_match(meta: &RowGroupMetaData, start_ns: i64, end_ns: i64) -> bool {
    match meta.column(0).statistics() {
        Some(Statistics::Int64(stats)) => match (stats.min_opt(), stats.max_opt()) {
            (Some(min), Some(max)) => *max >= start_ns && *min <= end_ns,
            _ => true,
        },
        _ => true,
    }
}

/// Reads every value of one required column in a row group.
///
/// Reads in batches of up to the row group's row count until the reader returns no
/// more records. Definition and repetition levels are not read, so this is only
/// correct for `REQUIRED` columns, which is what the archive schema uses.
///
/// # Arguments
///
/// * `row_group` - Row group to read from.
/// * `index` - Column index within the row group.
///
/// # Errors
///
/// Returns an error if the column reader cannot be created or decoding fails.
///
/// # Panics
///
/// Panics (inside the parquet crate) if the column's physical type does not match
/// `T`.
fn read_column<T: DataType>(row_group: &dyn RowGroupReader, index: usize) -> Result<Vec<T::T>> {
    let rows = usize::try_from(row_group.metadata().num_rows()).unwrap_or(0);
    let mut reader = get_typed_column_reader::<T>(row_group.get_column_reader(index)?);
    let mut values = Vec::with_capacity(rows);
    loop {
        let (records, _, _) = reader.read_records(rows.max(1), None, None, &mut values)?;
        if records == 0 {
            break;
        }
    }
    Ok(values)
}

/// Reads the rows of one archived file whose timestamps fall in `[start_ns, end_ns]`.
///
/// Row groups whose timestamp statistics lie entirely outside the range are
/// skipped without being decoded, and the two columns are read with typed
/// column readers instead of building a generic row object per sample. Column 0
/// must be the INT64 timestamp and column 1 the DOUBLE value, as in the archive
/// schema. Calibration comes from [`read_calibration_from_metadata`].
///
/// # Arguments
///
/// * `path` - Parquet file to read.
/// * `start_ns` - Inclusive range start, Unix nanoseconds.
/// * `end_ns` - Inclusive range end, Unix nanoseconds.
///
/// # Returns
///
/// The matching rows in stored order, with the file's calibration and its id.
///
/// # Errors
///
/// Returns an error if the file cannot be opened or parsed as Parquet, if a row
/// group or column cannot be read, or if a row group has different numbers of
/// timestamps and values.
///
/// # Panics
///
/// Panics if column 0 is not INT64 or column 1 is not DOUBLE (see [`read_column`]).
fn read_matching_rows(path: &Path, start_ns: i64, end_ns: i64) -> Result<MatchedFile> {
    let file = fs::File::open(path)
        .with_context(|| format!("failed to open parquet file {}", path.display()))?;
    let reader = SerializedFileReader::new(file)
        .with_context(|| format!("failed to create reader for {}", path.display()))?;
    let calibration = read_calibration_from_metadata(&reader, path);
    let calibration_id = calibration.id_or_default().to_string();

    let mut rows = Vec::new();
    for index in 0..reader.num_row_groups() {
        if !row_group_may_match(reader.metadata().row_group(index), start_ns, end_ns) {
            continue;
        }
        let row_group = reader.get_row_group(index)?;
        let timestamps = read_column::<Int64Type>(row_group.as_ref(), 0)?;
        let values = read_column::<DoubleType>(row_group.as_ref(), 1)?;
        if timestamps.len() != values.len() {
            return Err(anyhow!(
                "row group {index} in {} has {} timestamps but {} values",
                path.display(),
                timestamps.len(),
                values.len()
            ));
        }
        rows.extend(
            timestamps
                .into_iter()
                .zip(values)
                .filter(|(ts, _)| *ts >= start_ns && *ts <= end_ns),
        );
    }

    Ok(MatchedFile {
        calibration,
        calibration_id,
        rows,
    })
}

/// Reads calibration metadata written by the archiver from a Parquet file.
///
/// Looks for the first key-value metadata entry named `calibration` and parses its
/// value as a JSON [`CalibrationSpec`].
///
/// # Arguments
///
/// * `reader` - Open reader for the file.
/// * `path` - File path, used only in the log message.
///
/// # Returns
///
/// The parsed calibration, or [`CalibrationSpec::default`] (unnamed identity) if
/// the entry is missing, has no value, or is not valid JSON. Invalid JSON is
/// logged.
fn read_calibration_from_metadata(
    reader: &SerializedFileReader<fs::File>,
    path: &Path,
) -> CalibrationSpec {
    let Some(kv) = reader.metadata().file_metadata().key_value_metadata() else {
        return CalibrationSpec::default();
    };

    let mut calibration_json = None;
    for item in kv {
        if item.key == "calibration" {
            calibration_json = item.value.as_deref();
            break;
        }
    }

    let Some(json) = calibration_json else {
        return CalibrationSpec::default();
    };

    match serde_json::from_str::<CalibrationSpec>(json) {
        Ok(spec) => spec,
        Err(err) => {
            eprintln!(
                "[exporter] invalid calibration metadata in {}: {err}",
                path.display()
            );
            CalibrationSpec::default()
        }
    }
}

/// Length of the time slices in which overlapping files are merged (300 s).
///
/// Slices start at multiples of this length since the Unix epoch, the same windows
/// the archiver uses for its part files, so a slice of current data lines up with one
/// file. Only one slice of rows from each overlapping file is held in memory at a time.
const MERGE_SLICE_NS: i64 = 300 * 1_000_000_000;

/// Timestamp span of one archived part file, read from its footer.
struct FileSpan {
    /// Path of the part file.
    path: PathBuf,
    /// Earliest timestamp in the file, Unix nanoseconds.
    min_ns: i64,
    /// Latest timestamp in the file, Unix nanoseconds.
    max_ns: i64,
}

/// Rows of one or more files, sorted by time with exact duplicates removed.
struct MergedRows {
    /// Calibration and CSV calibration id of each file that contributed rows.
    calibrations: Vec<(CalibrationSpec, String)>,
    /// `(timestamp_unix_ns, raw_value, calibration index)` in timestamp order.
    rows: Vec<(i64, f64, usize)>,
}

/// Finds the earliest and latest timestamp in one archived file.
///
/// Uses the min/max statistics of the timestamp column in each row group, so
/// normally only the footer is read. A row group without usable statistics has its
/// timestamp column decoded instead.
///
/// # Arguments
///
/// * `path` - Parquet file to inspect.
///
/// # Returns
///
/// `(min_ns, max_ns)`, or `None` if the file has no rows.
///
/// # Errors
///
/// Returns an error if the file cannot be opened or parsed, or a row group without
/// statistics cannot be read.
fn file_time_span(path: &Path) -> Result<Option<(i64, i64)>> {
    let file = fs::File::open(path)
        .with_context(|| format!("failed to open parquet file {}", path.display()))?;
    let reader = SerializedFileReader::new(file)
        .with_context(|| format!("failed to create reader for {}", path.display()))?;
    let mut span: Option<(i64, i64)> = None;
    let mut widen = |min: i64, max: i64| {
        span = Some(match span {
            Some((lo, hi)) => (lo.min(min), hi.max(max)),
            None => (min, max),
        });
    };
    for index in 0..reader.num_row_groups() {
        let meta = reader.metadata().row_group(index);
        if meta.num_rows() == 0 {
            continue;
        }
        let from_statistics = match meta.column(0).statistics() {
            Some(Statistics::Int64(stats)) => stats.min_opt().zip(stats.max_opt()),
            _ => None,
        };
        if let Some((min, max)) = from_statistics {
            widen(*min, *max);
            continue;
        }
        let row_group = reader.get_row_group(index)?;
        let timestamps = read_column::<Int64Type>(row_group.as_ref(), 0)?;
        if let (Some(min), Some(max)) = (timestamps.iter().min(), timestamps.iter().max()) {
            widen(*min, *max);
        }
    }
    Ok(span)
}

/// Lists one channel-day folder and groups its files by overlapping time spans.
///
/// Files are found the same way the export always has: every name ending in
/// `.parquet`. Files with no rows, or whose span lies outside `[start_ns, end_ns]`,
/// are left out. A file whose span cannot be read is logged and skipped, and the
/// export continues.
///
/// The remaining files are grouped so that files whose spans overlap (or touch at the
/// same nanosecond) share a group, directly or through other files. The aligned
/// five-minute files the archiver writes never overlap, so each is a group of its own.
/// Duplicate copies written by a replayed backlog overlap the originals and end up in
/// one group, whatever their boundaries, which is what lets [`read_merged_rows`] drop
/// the copies.
///
/// # Arguments
///
/// * `day_dir` - `<root>/assetNNN/YYYY-MM-DD/chNN/` folder.
/// * `start_ns` - Inclusive range start, Unix nanoseconds.
/// * `end_ns` - Inclusive range end, Unix nanoseconds.
///
/// # Returns
///
/// The groups in time order. Files inside a group are in file-name order.
///
/// # Errors
///
/// Returns an error if the folder cannot be listed.
fn overlapping_file_groups(
    day_dir: &Path,
    start_ns: i64,
    end_ns: i64,
) -> Result<Vec<Vec<FileSpan>>> {
    let mut spans = Vec::new();
    for entry in fs::read_dir(day_dir)?.filter_map(|entry| entry.ok()) {
        let path = entry.path();
        let is_parquet = path
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.ends_with(".parquet"))
            .unwrap_or(false);
        if !is_parquet {
            continue;
        }
        match file_time_span(&path) {
            Ok(Some((min_ns, max_ns))) if max_ns >= start_ns && min_ns <= end_ns => {
                spans.push(FileSpan {
                    path,
                    min_ns,
                    max_ns,
                });
            }
            Ok(_) => {}
            Err(err) => {
                eprintln!("[exporter] skipping {} due to error: {err}", path.display());
            }
        }
    }
    spans.sort_by(|a, b| (a.min_ns, &a.path).cmp(&(b.min_ns, &b.path)));

    let mut groups: Vec<Vec<FileSpan>> = Vec::new();
    let mut group_max = i64::MIN;
    for span in spans {
        match groups.last_mut() {
            Some(group) if span.min_ns <= group_max => {
                group_max = group_max.max(span.max_ns);
                group.push(span);
            }
            _ => {
                group_max = span.max_ns;
                groups.push(vec![span]);
            }
        }
    }
    for group in &mut groups {
        group.sort_by(|a, b| a.path.cmp(&b.path));
    }
    Ok(groups)
}

/// Splits the export range covered by one file group into merge slices.
///
/// A group of one file is read in a single pass, as before, since it holds no
/// copies of another file's rows. A group of overlapping files is read in slices
/// aligned to [`MERGE_SLICE_NS`], so memory is bounded by one slice of each file
/// instead of the whole group.
///
/// # Arguments
///
/// * `group` - Files from [`overlapping_file_groups`].
/// * `start_ns` - Inclusive range start, Unix nanoseconds.
/// * `end_ns` - Inclusive range end, Unix nanoseconds.
///
/// # Returns
///
/// Inclusive `(from_ns, to_ns)` slices in time order, together covering the part of
/// `[start_ns, end_ns]` that the group spans.
fn merge_slices(group: &[FileSpan], start_ns: i64, end_ns: i64) -> Vec<(i64, i64)> {
    let group_min = group.iter().map(|f| f.min_ns).min().unwrap_or(i64::MAX);
    let group_max = group.iter().map(|f| f.max_ns).max().unwrap_or(i64::MIN);
    let from = group_min.max(start_ns);
    let to = group_max.min(end_ns);
    if from > to {
        return Vec::new();
    }
    if group.len() == 1 {
        return vec![(from, to)];
    }

    let mut slices = Vec::new();
    let mut slice = from.div_euclid(MERGE_SLICE_NS);
    loop {
        let slice_start = slice.saturating_mul(MERGE_SLICE_NS).max(from);
        let slice_end = slice
            .saturating_add(1)
            .saturating_mul(MERGE_SLICE_NS)
            .saturating_sub(1)
            .min(to);
        slices.push((slice_start, slice_end));
        if slice_end >= to {
            break;
        }
        slice += 1;
    }
    slices
}

/// Returns how strongly a copy's calibration is preferred when copies collide.
///
/// Higher wins. The archiver writes an unnamed identity calibration
/// (`{"id":null,"type":"identity"}`) when a channel has no calibration configured,
/// so identity there means "no calibration known" rather than a deliberate choice.
/// The same raw sample has been found archived once that way and once with the
/// channel's real sensor calibration (for example `{"id":"tp3586","type":"linear",..}`),
/// when a backlog was archived again after the calibration was set. Both copies hold
/// the same raw value, so the calibrated one loses nothing and turns volts into the
/// sensor's units, while picking identity would report volts as if they were
/// calibrated and make the calibrated column jump between copies. Between two
/// non-identity calibrations there is no such rule, and the copy from the earliest
/// file (by name, which is the order the archiver wrote them) is kept.
///
/// # Arguments
///
/// * `spec` - Calibration of one copy.
fn calibration_preference(spec: &CalibrationSpec) -> u8 {
    match spec.formula {
        CalibrationFormula::Identity => 0,
        _ => 1,
    }
}

/// Sorts rows by timestamp and removes exact duplicates.
///
/// Two rows are duplicates when their timestamps are equal and their values have the
/// same bit pattern (`f64::to_bits`), so NaN copies collapse too. Rows with the same
/// timestamp but different values are all kept, in their original order. The sort
/// is stable and skipped when the rows are already in order, so rows of a single
/// clean file come out exactly as stored.
///
/// When duplicates carry different calibrations, the kept row takes the most
/// preferred one (see [`calibration_preference`]); on a tie the earliest row's
/// calibration stays.
///
/// # Arguments
///
/// * `rows` - `(timestamp_unix_ns, raw_value, calibration index)` rows, in file
///   order; replaced by the result.
/// * `calibrations` - Calibrations the indices refer to.
fn sort_and_drop_duplicates(
    rows: &mut Vec<(i64, f64, usize)>,
    calibrations: &[(CalibrationSpec, String)],
) {
    if !rows.is_sorted_by_key(|row| row.0) {
        rows.sort_by_key(|row| row.0);
    }
    // The usual case, a clean file: no timestamp repeats, so nothing to drop.
    if rows.windows(2).all(|pair| pair[0].0 != pair[1].0) {
        return;
    }
    let preference = |index: usize| calibration_preference(&calibrations[index].0);

    let mut kept: Vec<(i64, f64, usize)> = Vec::with_capacity(rows.len());
    let mut run_start = 0;
    while run_start < rows.len() {
        let timestamp = rows[run_start].0;
        let mut run_end = run_start + 1;
        while run_end < rows.len() && rows[run_end].0 == timestamp {
            run_end += 1;
        }
        let first_kept = kept.len();
        for &(ts, value, calibration) in &rows[run_start..run_end] {
            // Runs are a handful of copies at most, so a linear search is enough.
            match kept[first_kept..]
                .iter_mut()
                .find(|row| row.1.to_bits() == value.to_bits())
            {
                Some(row) => {
                    if preference(calibration) > preference(row.2) {
                        row.2 = calibration;
                    }
                }
                None => kept.push((ts, value, calibration)),
            }
        }
        run_start = run_end;
    }
    *rows = kept;
}

/// Reads one slice of a file group, merged into time order without duplicates.
///
/// Each file whose span overlaps the slice is read with [`read_matching_rows`], and
/// the rows are combined with [`sort_and_drop_duplicates`]. A file that fails to read
/// is logged and skipped, and the other files are still used.
///
/// # Arguments
///
/// * `group` - Files from [`overlapping_file_groups`], in file-name order.
/// * `from_ns` - Inclusive slice start, Unix nanoseconds.
/// * `to_ns` - Inclusive slice end, Unix nanoseconds.
fn read_merged_rows(group: &[FileSpan], from_ns: i64, to_ns: i64) -> MergedRows {
    let mut calibrations = Vec::new();
    let mut rows = Vec::new();
    for file in group {
        if file.max_ns < from_ns || file.min_ns > to_ns {
            continue;
        }
        match read_matching_rows(&file.path, from_ns, to_ns) {
            Ok(matched) => {
                let index = calibrations.len();
                calibrations.push((matched.calibration, matched.calibration_id));
                rows.extend(matched.rows.into_iter().map(|(ts, v)| (ts, v, index)));
            }
            Err(err) => {
                eprintln!(
                    "[exporter] skipping {} due to error: {err}",
                    file.path.display()
                );
            }
        }
    }
    sort_and_drop_duplicates(&mut rows, &calibrations);
    MergedRows { calibrations, rows }
}

/// Default wait for the archiver's flush reply (10 s).
const DEFAULT_FLUSH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// CSV bytes assumed per row for [`MetaFrame::estimated_bytes`].
///
/// A row is an RFC 3339 timestamp with nanoseconds and offset (35 bytes), the
/// channel (`ch08`), the raw and calibrated values (up to 17 significant digits
/// each) and the calibration id, with commas and a newline: about 85 bytes for
/// LabJack readings.
const ESTIMATED_ROW_BYTES: u64 = 85;
/// Extra bytes assumed per row for the `filtered_value` column.
const ESTIMATED_FILTERED_ROW_BYTES: u64 = 20;

/// Reads `EXPORT_FLUSH_TIMEOUT_SECS`: how long to wait for the archiver's flush
/// reply. Default 10. `0` turns flush requests off.
///
/// # Errors
///
/// Returns an error if the value is not a non-negative number of seconds.
fn flush_timeout_from_env() -> Result<Option<std::time::Duration>> {
    let Ok(raw) = std::env::var("EXPORT_FLUSH_TIMEOUT_SECS") else {
        return Ok(Some(DEFAULT_FLUSH_TIMEOUT));
    };
    let secs: f64 = raw
        .trim()
        .parse()
        .ok()
        .filter(|s: &f64| s.is_finite() && *s >= 0.0)
        .ok_or_else(|| {
            anyhow!("EXPORT_FLUSH_TIMEOUT_SECS must be a number of seconds, got '{raw}'")
        })?;
    Ok((secs > 0.0).then(|| std::time::Duration::from_secs_f64(secs)))
}

/// What came of asking the archiver to flush before an export.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum FlushStatus {
    /// Closed files already cover the range; nothing was asked.
    NotNeeded,
    /// The archiver closed its open files and answered.
    Flushed,
    /// Nobody listens on the flush subject (archiver stopped, or older than flush
    /// support). The export has what was on disk.
    NoArchiver,
    /// The archiver did not answer in time. The export has what was on disk.
    Timeout,
    /// The request failed otherwise, or the archiver refused it.
    Failed,
    /// This exporter cannot ask (direct mode, or flush requests turned off).
    Unavailable,
}

/// Sends a flush request to the archiver and waits for its reply.
#[async_trait]
trait ArchiveFlusher: Send + Sync {
    /// Asks the archiver to close its open files.
    ///
    /// # Returns
    ///
    /// The reply, or the status that explains why there is none.
    async fn flush(&self, request: &FlushRequest) -> std::result::Result<FlushReply, FlushStatus>;
}

/// [`ArchiveFlusher`] over core NATS request/reply.
struct NatsFlusher {
    /// Connected NATS client.
    client: async_nats::Client,
    /// Flush subject, from [`subjects::archive_flush_subject`].
    subject: String,
    /// Longest wait for the reply.
    timeout: std::time::Duration,
}

#[async_trait]
impl ArchiveFlusher for NatsFlusher {
    /// Sends the request with [`async_nats::Client::send_request`] and parses the
    /// JSON reply. A refusal (`error` set) counts as [`FlushStatus::Failed`].
    async fn flush(&self, request: &FlushRequest) -> std::result::Result<FlushReply, FlushStatus> {
        use async_nats::client::RequestErrorKind;
        let payload = serde_json::to_vec(request).map_err(|_| FlushStatus::Failed)?;
        let sent = self.client.send_request(
            self.subject.clone(),
            async_nats::Request::new()
                .payload(payload.into())
                .timeout(Some(self.timeout)),
        );
        let message = match tokio::time::timeout(self.timeout, sent).await {
            Err(_) => return Err(FlushStatus::Timeout),
            Ok(Err(err)) => {
                eprintln!("[exporter] flush request on {} failed: {err}", self.subject);
                return Err(match err.kind() {
                    RequestErrorKind::TimedOut => FlushStatus::Timeout,
                    RequestErrorKind::NoResponders => FlushStatus::NoArchiver,
                    RequestErrorKind::Other => FlushStatus::Failed,
                });
            }
            Ok(Ok(message)) => message,
        };
        let reply: FlushReply = serde_json::from_slice(&message.payload).map_err(|err| {
            eprintln!("[exporter] invalid flush reply: {err}");
            FlushStatus::Failed
        })?;
        if let Some(error) = &reply.error {
            eprintln!("[exporter] archiver refused the flush: {error}");
            return Err(FlushStatus::Failed);
        }
        Ok(reply)
    }
}

/// How far an export's range is on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Coverage {
    /// Whether every channel with data has it on disk up to the range's end (or the
    /// request time, if earlier).
    complete: bool,
    /// Latest time up to which every channel with data has it on disk.
    covered_until_ns: Option<i64>,
    /// What came of asking the archiver to flush.
    flush: FlushStatus,
}

/// What is known about an export before its first row is read.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ExportPlan {
    /// See [`MetaFrame::estimated_rows`].
    estimated_rows: u64,
    /// See [`MetaFrame::estimated_bytes`].
    estimated_bytes: u64,
    /// How far the range is on disk.
    coverage: Coverage,
}

/// Part files (`*.parquet`) of one channel-day folder, newest part index first.
fn part_files_newest_first(day_dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(day_dir) else {
        return Vec::new();
    };
    let mut files: Vec<(usize, PathBuf)> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with(".parquet"))
        })
        .map(|path| {
            let index = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_prefix("part-"))
                .and_then(|n| n.split('.').next())
                .and_then(|n| n.parse().ok())
                .unwrap_or(0);
            (index, path)
        })
        .collect();
    files.sort_by(|a, b| b.cmp(a));
    files.into_iter().map(|(_, path)| path).collect()
}

/// Finds the latest sample time of a channel in closed files.
///
/// Looks at the day folders from `last_day` back to `first_day` and stops at the
/// first one that holds data, since days partition samples by their UTC date. Within
/// it every file's footer is read (newest part first), stopping early at a file that
/// reaches `enough_ns`.
///
/// # Arguments
///
/// * `root` - Root of the Parquet archive.
/// * `asset` - Asset number.
/// * `channel` - LabJack channel.
/// * `first_day` - Earliest day folder to look at.
/// * `last_day` - Latest day folder to look at.
/// * `enough_ns` - Stop as soon as a file reaches this time.
///
/// # Returns
///
/// The latest sample time found (at least `enough_ns` when it stopped early), or
/// `None` when none of the days holds data.
fn newest_on_disk(
    root: &Path,
    asset: u32,
    channel: u8,
    first_day: NaiveDate,
    last_day: NaiveDate,
    enough_ns: i64,
) -> Option<i64> {
    let mut day = last_day;
    while day >= first_day {
        let day_dir = root
            .join(format!("asset{asset:03}"))
            .join(day.format("%Y-%m-%d").to_string())
            .join(format!("ch{channel:02}"));
        let mut newest = None;
        for path in part_files_newest_first(&day_dir) {
            if let Ok(Some((_, max_ns))) = file_time_span(&path) {
                newest = newest.max(Some(max_ns));
                if max_ns >= enough_ns {
                    return newest;
                }
            }
        }
        if newest.is_some() {
            return newest;
        }
        day = day.pred_opt()?;
    }
    None
}

/// Latest time on disk of each channel, for the days from `end`'s to tomorrow's.
fn disk_coverage(
    root: &Path,
    asset: u32,
    channels: &[u8],
    end: DateTime<Utc>,
    target_ns: i64,
) -> Vec<(u8, Option<i64>)> {
    let first_day = end.date_naive();
    let last_day = Utc::now()
        .date_naive()
        .succ_opt()
        .unwrap_or(first_day)
        .max(first_day);
    channels
        .iter()
        .map(|&ch| {
            (
                ch,
                newest_on_disk(root, asset, ch, first_day, last_day, target_ns),
            )
        })
        .collect()
}

/// Makes sure the archive holds an export's range, as far as it can, before it is read.
///
/// The range must be on disk up to its end, or up to now for an end in the future
/// (the target). When the closed files of some channel stop before the target, the
/// archiver still holds the rest in its open file, so `flusher` is asked to close
/// those channels' files (see [`archive_flush`]) and the files are looked at again.
/// Without a flusher, or when it fails or times out, the export goes ahead with what
/// is on disk and the coverage says how far that reaches.
///
/// A channel with no data on disk at all does not make the coverage incomplete once
/// the archiver has answered: it has nothing for it either, and the export reports
/// it as a missing channel.
///
/// # Arguments
///
/// * `root` - Root of the Parquet archive.
/// * `flusher` - How to reach the archiver, if possible.
/// * `asset` - Asset number.
/// * `channels` - Requested channels.
/// * `end` - Inclusive end of the range.
/// * `now` - Time of the request.
async fn ensure_coverage(
    root: &Path,
    flusher: Option<&dyn ArchiveFlusher>,
    asset: u32,
    channels: &[u8],
    end: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Coverage {
    let target_ns = datetime_to_unix_ns(end.min(now));
    let scan = |channels: Vec<u8>| {
        let root = root.to_path_buf();
        async move {
            tokio::task::spawn_blocking(move || {
                disk_coverage(&root, asset, &channels, end, target_ns)
            })
            .await
            .unwrap_or_default()
        }
    };
    let mut coverage = scan(channels.to_vec()).await;
    let short: Vec<u8> = coverage
        .iter()
        .filter(|(_, c)| c.is_none_or(|c| c < target_ns))
        .map(|(ch, _)| *ch)
        .collect();
    let flush = if short.is_empty() {
        FlushStatus::NotNeeded
    } else if let Some(flusher) = flusher {
        let request = FlushRequest {
            asset: Some(asset),
            channels: short.clone(),
            until_ns: Some(target_ns),
        };
        match flusher.flush(&request).await {
            Ok(reply) => {
                let rescanned = scan(short).await;
                for (ch, covered) in coverage.iter_mut() {
                    if let Some((_, again)) = rescanned.iter().find(|(c, _)| c == ch) {
                        *covered = (*covered).max(*again).max(reply.channel_coverage(*ch));
                    }
                }
                FlushStatus::Flushed
            }
            Err(status) => status,
        }
    } else {
        FlushStatus::Unavailable
    };
    let archiver_answered = matches!(flush, FlushStatus::Flushed | FlushStatus::NotNeeded);
    let complete = coverage.iter().all(|(_, c)| match c {
        Some(c) => *c >= target_ns,
        None => archiver_answered,
    });
    Coverage {
        complete,
        covered_until_ns: coverage.iter().filter_map(|(_, c)| *c).min(),
        flush,
    }
}

/// Number of rows of one file, with its timestamp span, from its footer.
///
/// # Returns
///
/// `(rows, min_ns, max_ns)`, or `None` for a file with no rows.
///
/// # Errors
///
/// As [`file_time_span`].
fn file_rows_and_span(path: &Path) -> Result<Option<(u64, i64, i64)>> {
    let file = fs::File::open(path)
        .with_context(|| format!("failed to open parquet file {}", path.display()))?;
    let reader = SerializedFileReader::new(file)
        .with_context(|| format!("failed to create reader for {}", path.display()))?;
    let rows = u64::try_from(reader.metadata().file_metadata().num_rows()).unwrap_or(0);
    drop(reader);
    Ok(file_time_span(path)?.map(|(min, max)| (rows, min, max)))
}

/// Estimates how many rows an export holds, from the files' footers alone.
///
/// Every `.parquet` file of the requested channels and days counts with its row
/// count, scaled by the share of its time span inside `[start_ns, end_ns]`, so a file
/// half inside the range counts half. Duplicate copies of samples (see
/// [`overlapping_file_groups`]) are counted every time, so the estimate can be high
/// for such folders. Unreadable files are left out.
///
/// # Arguments
///
/// * `root` - Root of the Parquet archive.
/// * `asset` - Asset number.
/// * `channels` - Requested channels.
/// * `start_ns` - Inclusive range start, Unix nanoseconds.
/// * `end_ns` - Inclusive range end, Unix nanoseconds.
fn estimate_rows(root: &Path, asset: u32, channels: &[u8], start_ns: i64, end_ns: i64) -> u64 {
    let days = date_range(
        DateTime::<Utc>::from_timestamp_nanos(start_ns).date_naive(),
        DateTime::<Utc>::from_timestamp_nanos(end_ns).date_naive(),
    );
    let mut rows = 0.0_f64;
    for &channel in channels {
        for day in &days {
            let day_dir = root
                .join(format!("asset{asset:03}"))
                .join(day.format("%Y-%m-%d").to_string())
                .join(format!("ch{channel:02}"));
            for path in part_files_newest_first(&day_dir) {
                let Ok(Some((count, min_ns, max_ns))) = file_rows_and_span(&path) else {
                    continue;
                };
                if max_ns < start_ns || min_ns > end_ns {
                    continue;
                }
                let share = if max_ns == min_ns {
                    1.0
                } else {
                    let inside = (max_ns.min(end_ns) as f64) - (min_ns.max(start_ns) as f64);
                    (inside / (max_ns as f64 - min_ns as f64)).clamp(0.0, 1.0)
                };
                rows += count as f64 * share;
            }
        }
    }
    rows.round() as u64
}

/// Prepares an export: brings the archive up to date (see [`ensure_coverage`]) and
/// estimates its size (see [`estimate_rows`]), for the `meta` frame.
///
/// # Arguments
///
/// * `root` - Root of the Parquet archive.
/// * `flusher` - How to reach the archiver, if possible.
/// * `asset` - Asset number.
/// * `channels` - Requested channels.
/// * `start` - Inclusive start of the range.
/// * `end` - Inclusive end of the range.
/// * `filtered` - Whether the export may have a `filtered_value` column.
async fn plan_export(
    root: &Path,
    flusher: Option<&dyn ArchiveFlusher>,
    asset: u32,
    channels: &[u8],
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    filtered: bool,
) -> ExportPlan {
    let coverage = ensure_coverage(root, flusher, asset, channels, end, Utc::now()).await;
    let estimated_rows = {
        let root = root.to_path_buf();
        let channels = channels.to_vec();
        let (start_ns, end_ns) = (datetime_to_unix_ns(start), datetime_to_unix_ns(end));
        tokio::task::spawn_blocking(move || {
            estimate_rows(&root, asset, &channels, start_ns, end_ns)
        })
        .await
        .unwrap_or(0)
    };
    let header = if filtered {
        CSV_HEADER_FILTERED.len()
    } else {
        CSV_HEADER.len()
    } as u64;
    let per_row = ESTIMATED_ROW_BYTES
        + if filtered {
            ESTIMATED_FILTERED_ROW_BYTES
        } else {
            0
        };
    ExportPlan {
        estimated_rows,
        estimated_bytes: header + estimated_rows.saturating_mul(per_row),
        coverage,
    }
}

/// Parses an RFC 3339 start/end range into UTC instants.
///
/// Does not check the order of the two instants; callers do that.
///
/// # Arguments
///
/// * `start` - Range start, RFC 3339 with any offset.
/// * `end` - Range end, RFC 3339 with any offset.
///
/// # Errors
///
/// Returns an error naming `start` or `end` if either is not valid RFC 3339.
fn parse_range(start: &str, end: &str) -> Result<(DateTime<Utc>, DateTime<Utc>)> {
    let start = DateTime::parse_from_rfc3339(start)
        .map_err(|e| anyhow!("invalid start timestamp: {e}"))?
        .with_timezone(&Utc);
    let end = DateTime::parse_from_rfc3339(end)
        .map_err(|e| anyhow!("invalid end timestamp: {e}"))?
        .with_timezone(&Utc);
    Ok((start, end))
}

/// Builds an inclusive list of UTC dates covered by an export request.
///
/// # Arguments
///
/// * `start` - First date.
/// * `end` - Last date, included. If it is before `start` the list is empty.
///
/// # Examples
///
/// ```text
/// date_range(2026-09-21, 2026-09-23) == [2026-09-21, 2026-09-22, 2026-09-23]
/// ```
fn date_range(start: NaiveDate, end: NaiveDate) -> Vec<NaiveDate> {
    let mut days = Vec::new();
    let mut current = start;
    while current <= end {
        days.push(current);
        current += ChronoDuration::days(1);
    }
    days
}

#[cfg(test)]
mod tests {
    use super::*;
    use parquet::{
        column::writer::ColumnWriter,
        file::{metadata::KeyValue, properties::WriterProperties, writer::SerializedFileWriter},
        record::RowAccessor,
        schema::parser::parse_message_type,
    };
    use std::time::Instant;

    /// What a test client saw of one worker-mode export.
    struct ExportRun {
        /// Frame names in arrival order.
        frames: Vec<String>,
        /// `chunk` frames received after the cancel was sent.
        chunks_after_cancel: usize,
        /// What `process_nats_request` returned.
        result: Result<()>,
        /// Time from the cancel (or the request) until the exporter returned.
        elapsed: std::time::Duration,
    }

    /// How the test client ends an export.
    #[derive(Clone, Copy)]
    enum ClientEnd {
        /// Acks every chunk, like a client without cancel support.
        AckAll,
        /// Acks the first `n` chunks, then sends a cancel with the header, while
        /// the exporter keeps streaming.
        CancelAfter(usize),
        /// Acks the first eight chunks, lets the exporter block waiting for the next
        /// eight acks, then sends a cancel as a JSON body without the header.
        CancelWhileBlocked,
    }

    /// Runs one worker-mode export of about 20 chunks against a real NATS server.
    async fn run_worker_export(server: &crate::test_nats::TestNats, end: ClientEnd) -> ExportRun {
        let root = std::env::temp_dir().join(format!("exporter-cancel-{}", uuid::Uuid::new_v4()));
        let dir = root
            .join("asset1001")
            .join(at(DAY_START).date_naive().format("%Y-%m-%d").to_string())
            .join("ch08");
        write_part(&dir, 1, &samples(0, 150_000), IDENTITY);

        let client = async_nats::connect(&server.url).await.unwrap();
        let reply = client.new_inbox();
        let ack_subject = client.new_inbox();
        let mut replies = client.subscribe(reply.clone()).await.unwrap();
        client.flush().await.unwrap();
        let request = json!({
            "asset": 1001,
            "channels": [8],
            "start": at(DAY_START).to_rfc3339(),
            "end": at(DAY_START + 86_000 * 1_000_000_000).to_rfc3339(),
            "ack_subject": ack_subject,
        });
        let state = AppState {
            mode: ExporterMode::Worker,
            parquet_root: Arc::new(root.clone()),
            flusher: None,
        };
        let worker = tokio::spawn(process_nats_request(
            client.clone(),
            reply.into(),
            serde_json::to_vec(&request).unwrap(),
            state,
        ));

        let mut frames = Vec::new();
        let mut chunks = 0usize;
        let mut cancelled_at: Option<Instant> = None;
        let mut chunks_after_cancel = 0usize;
        let started = Instant::now();
        let send_cancel = |header: bool| {
            let client = client.clone();
            let subject = ack_subject.clone();
            async move {
                if header {
                    let mut headers = HeaderMap::new();
                    headers.insert(EXPORT_FRAME_HEADER, EXPORT_FRAME_CANCEL);
                    client
                        .publish_with_headers(subject, headers, "".into())
                        .await
                        .unwrap();
                } else {
                    client
                        .publish(subject, r#"{"type":"cancel"}"#.into())
                        .await
                        .unwrap();
                }
                client.flush().await.unwrap();
            }
        };
        loop {
            let next =
                tokio::time::timeout(std::time::Duration::from_secs(2), replies.next()).await;
            let Ok(Some(message)) = next else {
                // Quiet for 2 s: the exporter is blocked on acks or done.
                if let (ClientEnd::CancelWhileBlocked, None) = (end, cancelled_at) {
                    send_cancel(false).await;
                    cancelled_at = Some(Instant::now());
                    continue;
                }
                break;
            };
            let frame = message
                .headers
                .as_ref()
                .and_then(|h| h.get(EXPORT_FRAME_HEADER))
                .map(|v| v.as_str().to_string())
                .unwrap_or_default();
            frames.push(frame.clone());
            if frame == EXPORT_FRAME_COMPLETE || frame == EXPORT_FRAME_ERROR {
                break;
            }
            if frame != EXPORT_FRAME_CHUNK {
                continue;
            }
            chunks += 1;
            if cancelled_at.is_some() {
                chunks_after_cancel += 1;
                continue;
            }
            match end {
                ClientEnd::CancelAfter(n) if chunks == n => {
                    send_cancel(true).await;
                    cancelled_at = Some(Instant::now());
                }
                ClientEnd::CancelWhileBlocked if chunks > 8 => {}
                _ => {
                    client
                        .publish(ack_subject.clone(), "".into())
                        .await
                        .unwrap();
                }
            }
        }
        let result = tokio::time::timeout(std::time::Duration::from_secs(10), worker)
            .await
            .expect("exporter returns without waiting for its ack timeout")
            .unwrap();
        let elapsed = cancelled_at.unwrap_or(started).elapsed();
        fs::remove_dir_all(root).unwrap();
        ExportRun {
            frames,
            chunks_after_cancel,
            result,
            elapsed,
        }
    }

    /// A client without cancel support acks every chunk and gets the whole export.
    #[tokio::test]
    async fn worker_export_completes_for_a_client_that_only_acks() {
        let Some(server) = crate::test_nats::TestNats::start("export_ack_all") else {
            return;
        };
        let run = run_worker_export(&server, ClientEnd::AckAll).await;
        run.result.expect("export succeeds");
        let chunks = run.frames.iter().filter(|f| *f == "chunk").count();
        assert!(
            chunks > 16,
            "the test export spans several ack rounds: {chunks}"
        );
        assert_eq!(run.frames.first().map(String::as_str), Some("meta"));
        assert_eq!(
            &run.frames[run.frames.len() - 2..],
            ["summary".to_string(), "complete".to_string()]
        );
    }

    /// A cancel sent while the exporter is streaming stops it before its next ack
    /// wait: no summary or complete frame, and it returns without the ack timeout.
    #[tokio::test]
    async fn worker_export_stops_on_cancel_while_streaming() {
        let Some(server) = crate::test_nats::TestNats::start("export_cancel") else {
            return;
        };
        let run = run_worker_export(&server, ClientEnd::CancelAfter(3)).await;
        let err = run.result.expect_err("export is cancelled");
        let cancelled = err.downcast_ref::<ExportCancelled>().expect("cancel error");
        // Up to eight chunks may be in flight unacknowledged when the cancel is
        // sent; nothing is published after the exporter has read it.
        assert!(cancelled.chunks_sent < 3 + NatsCsvStreamer::FLUSH_EVERY_CHUNKS);
        assert!(run.chunks_after_cancel < NatsCsvStreamer::FLUSH_EVERY_CHUNKS);
        assert!(!run.frames.iter().any(|f| f == "summary" || f == "complete"));
        assert!(run.elapsed < std::time::Duration::from_secs(5));
    }

    /// A cancel (here as a JSON body without the header) ends an exporter that is
    /// blocked waiting for acks at once, with no further chunk.
    #[tokio::test]
    async fn worker_export_stops_on_cancel_while_waiting_for_acks() {
        let Some(server) = crate::test_nats::TestNats::start("export_cancel_blocked") else {
            return;
        };
        let run = run_worker_export(&server, ClientEnd::CancelWhileBlocked).await;
        let err = run.result.expect_err("export is cancelled");
        let cancelled = err.downcast_ref::<ExportCancelled>().expect("cancel error");
        assert_eq!(
            cancelled.chunks_sent,
            2 * NatsCsvStreamer::FLUSH_EVERY_CHUNKS
        );
        assert_eq!(run.chunks_after_cancel, 0);
        assert!(run.elapsed < std::time::Duration::from_secs(5));
    }

    /// The exporter's reading logic before this change, kept as a reference.
    fn reference_rows(path: &Path, start: DateTime<Utc>, end: DateTime<Utc>) -> Vec<(i64, f64)> {
        let reader = SerializedFileReader::new(fs::File::open(path).unwrap()).unwrap();
        let mut out = Vec::new();
        for row in reader.get_row_iter(None).unwrap() {
            let row = row.unwrap();
            let ts_ns = row.get_long(0).unwrap();
            let text = DateTime::<Utc>::from_timestamp_nanos(ts_ns).to_rfc3339();
            let parsed = DateTime::parse_from_rfc3339(&text)
                .unwrap()
                .with_timezone(&Utc);
            if parsed < start || parsed > end {
                continue;
            }
            out.push((ts_ns, row.get_double(1).unwrap()));
        }
        out
    }

    /// Writes a two-column file with the given row groups (plain, uncompressed,
    /// like the archiver's older output).
    fn write_file(path: &Path, row_groups: &[Vec<(i64, f64)>]) {
        let schema = Arc::new(
            parse_message_type(
                "message schema { REQUIRED INT64 timestamp_unix_ns; REQUIRED DOUBLE value; }",
            )
            .unwrap(),
        );
        let props = Arc::new(WriterProperties::builder().build());
        let mut writer =
            SerializedFileWriter::new(fs::File::create(path).unwrap(), schema, props).unwrap();
        for group in row_groups {
            let mut rg = writer.next_row_group().unwrap();
            let ts: Vec<i64> = group.iter().map(|(t, _)| *t).collect();
            let vs: Vec<f64> = group.iter().map(|(_, v)| *v).collect();
            let mut col = rg.next_column().unwrap().unwrap();
            if let ColumnWriter::Int64ColumnWriter(w) = col.untyped() {
                w.write_batch(&ts, None, None).unwrap();
            }
            col.close().unwrap();
            let mut col = rg.next_column().unwrap().unwrap();
            if let ColumnWriter::DoubleColumnWriter(w) = col.untyped() {
                w.write_batch(&vs, None, None).unwrap();
            }
            col.close().unwrap();
            rg.close().unwrap();
        }
        writer.close().unwrap();
    }

    /// Converts Unix nanoseconds to a UTC instant.
    fn at(ns: i64) -> DateTime<Utc> {
        DateTime::<Utc>::from_timestamp_nanos(ns)
    }

    /// Export sink that keeps every CSV chunk in memory.
    #[derive(Default)]
    struct CollectingSink {
        /// Chunks in the order they were sent.
        chunks: Vec<Vec<u8>>,
    }

    #[async_trait]
    impl ExportSink for CollectingSink {
        async fn send_meta(&mut self, _meta: &MetaFrame<'_>) -> Result<()> {
            Ok(())
        }
        async fn send_chunk(&mut self, data: Vec<u8>) -> Result<()> {
            self.chunks.push(data);
            Ok(())
        }
        async fn send_summary(&mut self, _bytes_sent: usize, _missing: &[u8]) -> Result<()> {
            Ok(())
        }
        async fn send_complete(&mut self) -> Result<()> {
            Ok(())
        }
        async fn send_error(&mut self, _message: &str) -> Result<()> {
            Ok(())
        }
    }

    /// Runs a direct-mode export and returns the CSV chunks it sent.
    async fn export_chunks(
        root: &Path,
        asset: u32,
        channels: &[u8],
        start: i64,
        end: i64,
    ) -> Vec<Vec<u8>> {
        let mut sink = CollectingSink::default();
        let mut streamer = CsvStreamer::new(&mut sink, asset, at(start), at(end));
        let missing = streamer.stream_channels(root, channels).await.unwrap();
        streamer.finish(missing).await.unwrap();
        sink.chunks
    }

    /// The export before duplicate removal: every file of every day in file-name
    /// order, rows as stored, each with its own file's calibration.
    fn export_without_merging(
        root: &Path,
        asset: u32,
        channels: &[u8],
        start: i64,
        end: i64,
    ) -> Vec<u8> {
        let mut csv = b"timestamp,channel,raw_value,calibrated_value,calibration_id\n".to_vec();
        for &channel in channels {
            for day in date_range(at(start).date_naive(), at(end).date_naive()) {
                let day_dir = root
                    .join(format!("asset{asset:03}"))
                    .join(day.format("%Y-%m-%d").to_string())
                    .join(format!("ch{channel:02}"));
                let Ok(entries) = fs::read_dir(&day_dir) else {
                    continue;
                };
                let mut files: Vec<PathBuf> = entries
                    .map(|e| e.unwrap().path())
                    .filter(|p| p.to_string_lossy().ends_with(".parquet"))
                    .collect();
                files.sort();
                for path in files {
                    let matched = read_matching_rows(&path, start, end).unwrap();
                    let mut formatter = Rfc3339Formatter::new();
                    for (ts, raw) in matched.rows {
                        let cal = matched.calibration.apply(raw);
                        let id = &matched.calibration_id;
                        writeln!(
                            csv,
                            "{},ch{channel:02},{raw},{cal},{id}",
                            format_ts(&mut formatter, ts)
                        )
                        .unwrap();
                    }
                }
            }
        }
        csv
    }

    /// Writes one part file with `calibration` metadata into a channel-day folder.
    fn write_part(dir: &Path, index: usize, rows: &[(i64, f64)], calibration: &str) {
        fs::create_dir_all(dir).unwrap();
        let schema = Arc::new(
            parse_message_type(
                "message schema { REQUIRED INT64 timestamp_unix_ns; REQUIRED DOUBLE value; }",
            )
            .unwrap(),
        );
        let props = Arc::new(
            WriterProperties::builder()
                .set_key_value_metadata(Some(vec![KeyValue::new(
                    "calibration".to_string(),
                    calibration.to_string(),
                )]))
                .build(),
        );
        let path = dir.join(format!("part-{index:04}.parquet"));
        let mut writer =
            SerializedFileWriter::new(fs::File::create(path).unwrap(), schema, props).unwrap();
        let mut rg = writer.next_row_group().unwrap();
        let ts: Vec<i64> = rows.iter().map(|(t, _)| *t).collect();
        let vs: Vec<f64> = rows.iter().map(|(_, v)| *v).collect();
        let mut col = rg.next_column().unwrap().unwrap();
        if let ColumnWriter::Int64ColumnWriter(w) = col.untyped() {
            w.write_batch(&ts, None, None).unwrap();
        }
        col.close().unwrap();
        let mut col = rg.next_column().unwrap().unwrap();
        if let ColumnWriter::DoubleColumnWriter(w) = col.untyped() {
            w.write_batch(&vs, None, None).unwrap();
        }
        col.close().unwrap();
        rg.close().unwrap();
        writer.close().unwrap();
    }

    /// Unix nanoseconds of 2026-09-21T00:00:00Z, a five-minute boundary.
    const DAY_START: i64 = 1_790_035_200_000_000_000;
    /// Sample interval of the test data (10 Hz).
    const STEP: i64 = 100_000_000;
    /// Identity calibration as the archiver writes it with nothing configured.
    const IDENTITY: &str = r#"{"id":null,"type":"identity"}"#;
    /// A real sensor calibration.
    const LINEAR: &str = r#"{"id":"tp3586","type":"linear","a":62.5,"b":-25.0}"#;

    /// `count` samples from sample index `from` of the test day.
    fn samples(from: i64, count: i64) -> Vec<(i64, f64)> {
        (from..from + count)
            .map(|i| (DAY_START + i * STEP, 0.4 + (i % 997) as f64 * 1e-4))
            .collect()
    }

    /// Without overlapping files the export is byte for byte what it was before
    /// duplicate removal, chunk boundaries included.
    #[tokio::test]
    async fn export_without_overlaps_is_unchanged() {
        let root = std::env::temp_dir().join(format!("exporter-clean-{}", uuid::Uuid::new_v4()));
        let day = |d: i64| {
            let date = at(DAY_START + d * 86_400_000_000_000).date_naive();
            root.join("asset1001")
                .join(date.format("%Y-%m-%d").to_string())
        };
        // Three aligned five-minute files on channel 8, one calibrated, plus a file
        // on the next day and one on channel 9.
        let window = 3_000; // samples per five minutes at 10 Hz
        write_part(&day(0).join("ch08"), 1, &samples(0, window), IDENTITY);
        write_part(&day(0).join("ch08"), 2, &samples(window, window), LINEAR);
        write_part(
            &day(0).join("ch08"),
            3,
            &samples(2 * window, 1_000),
            IDENTITY,
        );
        write_part(&day(1).join("ch08"), 1, &samples(864_000, 500), IDENTITY);
        write_part(&day(0).join("ch09"), 1, &samples(100, 700), LINEAR);

        for (start, end) in [
            (DAY_START - STEP, DAY_START + 2 * 86_400_000_000_000),
            (DAY_START + 1_234 * STEP, DAY_START + 7_000 * STEP),
            (DAY_START + 3_000 * STEP, DAY_START + 3_000 * STEP),
        ] {
            let chunks = export_chunks(&root, 1001, &[8, 9], start, end).await;
            let want = export_without_merging(&root, 1001, &[8, 9], start, end);
            assert!(
                want.len() > 3 * CsvStreamer::<CollectingSink>::CHUNK_SIZE || start > DAY_START
            );
            assert_eq!(chunks.concat(), want, "range {start}..{end}");
            // Chunk boundaries depend only on the bytes, so they match too.
            let sizes: Vec<usize> = chunks.iter().map(Vec::len).collect();
            let mut expected_sizes = Vec::new();
            let mut pending = 0;
            for line in want.split_inclusive(|b| *b == b'\n') {
                pending += line.len();
                if pending >= CsvStreamer::<CollectingSink>::CHUNK_SIZE {
                    expected_sizes.push(pending);
                    pending = 0;
                }
            }
            if pending > 0 {
                expected_sizes.push(pending);
            }
            assert_eq!(sizes, expected_sizes);
        }
        fs::remove_dir_all(root).unwrap();
    }

    /// A day folder that cannot be listed fails the export with `channel NN:` after
    /// the chunks completed before it; the partial chunk is not sent.
    #[cfg(unix)]
    #[tokio::test]
    async fn unreadable_day_folder_fails_after_the_completed_chunks() {
        use std::os::unix::fs::PermissionsExt as _;
        let root = std::env::temp_dir().join(format!("exporter-unread-{}", uuid::Uuid::new_v4()));
        let day = root
            .join("asset1001")
            .join(at(DAY_START).date_naive().format("%Y-%m-%d").to_string());
        write_part(&day.join("ch08"), 1, &samples(0, 3_000), IDENTITY);
        fs::create_dir_all(day.join("ch09")).unwrap();
        fs::set_permissions(day.join("ch09"), fs::Permissions::from_mode(0o000)).unwrap();
        let listable = fs::read_dir(day.join("ch09")).is_ok(); // true when run as root
        let (start, end) = (DAY_START, DAY_START + 3_000 * STEP);
        let mut sink = CollectingSink::default();
        let mut streamer = CsvStreamer::new(&mut sink, 1001, at(start), at(end));
        let result = streamer.stream_channels(&root, &[8, 9]).await;
        fs::set_permissions(day.join("ch09"), fs::Permissions::from_mode(0o755)).unwrap();
        if !listable {
            let err = result.expect_err("listing ch09 fails");
            assert!(err.to_string().starts_with("channel 09: "), "{err}");
            let want = export_without_merging(&root, 1001, &[8], start, end);
            let full = want.len() / CsvStreamer::<CollectingSink>::CHUNK_SIZE;
            assert!(full >= 1);
            assert_eq!(sink.chunks.len(), full);
            assert!(want.starts_with(&sink.chunks.concat()));
        }
        fs::remove_dir_all(root).unwrap();
    }

    /// Overlapping copies with other boundaries and other calibrations are sent once,
    /// in time order, preferring the real calibration; conflicting values are kept.
    #[tokio::test]
    async fn overlapping_duplicate_files_are_exported_once() {
        let root = std::env::temp_dir().join(format!("exporter-dupes-{}", uuid::Uuid::new_v4()));
        let date = at(DAY_START).date_naive();
        let dir = root
            .join("asset1001")
            .join(date.format("%Y-%m-%d").to_string())
            .join("ch08");
        let window = 3_000;
        // Originals: two aligned windows without calibration.
        write_part(&dir, 1, &samples(0, window), IDENTITY);
        write_part(&dir, 2, &samples(window, window), IDENTITY);
        // A replayed backlog copied the second half of window 0 and the first half
        // of window 1 into one file, after the calibration was set.
        write_part(&dir, 3, &samples(1_500, window), LINEAR);
        // A second identity copy of window 1, with one sample whose value differs.
        let mut copy = samples(window, window);
        copy[10].1 = 9.75;
        write_part(&dir, 4, &copy, IDENTITY);
        // A later, separate file that overlaps nothing.
        write_part(&dir, 5, &samples(4 * window, 100), LINEAR);

        let chunks = export_chunks(
            &root,
            1001,
            &[8],
            DAY_START,
            DAY_START + 86_399 * 1_000_000_000,
        )
        .await;
        let csv = String::from_utf8(chunks.concat()).unwrap();
        let lines: Vec<&str> = csv.lines().skip(1).collect();

        let mut expected: Vec<(i64, f64, &str)> = Vec::new();
        for (ts, v) in samples(0, 2 * window) {
            let index = (ts - DAY_START) / STEP;
            let calibration = if (1_500..4_500).contains(&index) {
                LINEAR
            } else {
                IDENTITY
            };
            expected.push((ts, v, calibration));
            if index == window + 10 {
                expected.push((ts, 9.75, IDENTITY));
            }
        }
        for (ts, v) in samples(4 * window, 100) {
            expected.push((ts, v, LINEAR));
        }
        assert_eq!(lines.len(), expected.len());
        let mut formatter = Rfc3339Formatter::new();
        for (line, (ts, raw, calibration)) in lines.iter().zip(&expected) {
            let spec: CalibrationSpec = serde_json::from_str(calibration).unwrap();
            let want = format!(
                "{},ch08,{raw},{},{}",
                format_ts(&mut formatter, *ts),
                spec.apply(*raw),
                spec.id_or_default()
            );
            assert_eq!(*line, want);
        }
        fs::remove_dir_all(root).unwrap();
    }

    /// Duplicate removal keeps order, conflicts and the preferred calibration.
    #[test]
    fn duplicates_are_dropped_by_timestamp_and_value_bits() {
        let calibrations = vec![
            (CalibrationSpec::default(), "identity".to_string()),
            (
                serde_json::from_str::<CalibrationSpec>(LINEAR).unwrap(),
                "tp3586".to_string(),
            ),
        ];
        let mut rows = vec![
            (30, 1.0, 0),
            (10, 1.0, 0),
            (20, 2.0, 0),
            (20, 3.0, 0),
            (10, 1.0, 1),
            (20, 2.0, 1),
            (20, f64::NAN, 0),
            (20, f64::NAN, 1),
            (30, 1.0, 0),
        ];
        sort_and_drop_duplicates(&mut rows, &calibrations);
        let got: Vec<(i64, u64, usize)> =
            rows.iter().map(|(t, v, c)| (*t, v.to_bits(), *c)).collect();
        assert_eq!(
            got,
            vec![
                (10, 1.0f64.to_bits(), 1),
                (20, 2.0f64.to_bits(), 1),
                (20, 3.0f64.to_bits(), 0),
                (20, f64::NAN.to_bits(), 1),
                (30, 1.0f64.to_bits(), 0),
            ]
        );
    }

    /// Overlapping files form one group read in aligned slices; others stay whole.
    #[test]
    fn overlapping_files_are_grouped_and_sliced() {
        let span = |name: &str, min_ns: i64, max_ns: i64| FileSpan {
            path: PathBuf::from(name),
            min_ns,
            max_ns,
        };
        let single = [span("a", DAY_START + 5, DAY_START + MERGE_SLICE_NS * 2)];
        assert_eq!(
            merge_slices(&single, i64::MIN, i64::MAX),
            vec![(DAY_START + 5, DAY_START + MERGE_SLICE_NS * 2)]
        );
        let pair = [
            span("a", DAY_START + 5, DAY_START + MERGE_SLICE_NS),
            span("b", DAY_START + 10, DAY_START + MERGE_SLICE_NS + 7),
        ];
        assert_eq!(
            merge_slices(&pair, i64::MIN, DAY_START + MERGE_SLICE_NS + 3),
            vec![
                (DAY_START + 5, DAY_START + MERGE_SLICE_NS - 1),
                (DAY_START + MERGE_SLICE_NS, DAY_START + MERGE_SLICE_NS + 3),
            ]
        );

        let root = std::env::temp_dir().join(format!("exporter-groups-{}", uuid::Uuid::new_v4()));
        write_part(&root, 1, &samples(0, 3_000), IDENTITY);
        write_part(&root, 2, &samples(3_000, 3_000), IDENTITY);
        write_part(&root, 3, &samples(2_999, 2), IDENTITY);
        write_part(&root, 4, &samples(9_000, 10), IDENTITY);
        let groups = overlapping_file_groups(&root, i64::MIN, i64::MAX).unwrap();
        let names: Vec<Vec<String>> = groups
            .iter()
            .map(|g| {
                g.iter()
                    .map(|f| f.path.file_name().unwrap().to_string_lossy().into_owned())
                    .collect()
            })
            .collect();
        assert_eq!(
            names,
            vec![
                vec![
                    "part-0001.parquet",
                    "part-0002.parquet",
                    "part-0003.parquet"
                ],
                vec!["part-0004.parquet"],
            ]
        );
        // A range that misses a file leaves it out.
        let groups = overlapping_file_groups(&root, DAY_START + 9_000 * STEP, i64::MAX).unwrap();
        assert_eq!(groups.len(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    /// Checks the typed reader against the row-iterator reference for many ranges.
    #[test]
    fn new_reader_matches_reference_for_every_range_shape() {
        let dir = std::env::temp_dir().join(format!("exporter-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("part-0001.parquet");
        let base = 1_790_000_000_000_000_000_i64;
        let group = |from: i64, n: i64| -> Vec<(i64, f64)> {
            (0..n)
                .map(|i| (base + (from + i) * 10_000_000, 3.7 + i as f64 * 1e-4))
                .collect()
        };
        // Three row groups, the last one stepping backwards in time like a
        // clock re-anchor, plus a NaN value.
        let mut last = group(250, 40);
        last[3].1 = f64::NAN;
        write_file(
            &path,
            &[group(0, 100), group(100, 100), group(200, 100), last],
        );

        let ns = |k: i64| base + k * 10_000_000;
        for (start, end) in [
            (ns(-50), ns(1_000)), // everything
            (ns(0), ns(0)),       // single inclusive sample
            (ns(120), ns(180)),   // inside one row group
            (ns(99), ns(100)),    // across a row-group boundary
            (ns(260), ns(270)),   // overlapping, out-of-order timestamps
            (ns(500), ns(600)),   // after all data
            (ns(-100), ns(-1)),   // before all data
        ] {
            let got = read_matching_rows(&path, start, end).unwrap().rows;
            let want = reference_rows(&path, at(start), at(end));
            assert_eq!(got.len(), want.len(), "range {start}..{end}");
            for (g, w) in got.iter().zip(&want) {
                assert_eq!(g.0, w.0);
                assert!(g.1 == w.1 || (g.1.is_nan() && w.1.is_nan()));
            }
        }
        fs::remove_dir_all(dir).unwrap();
    }

    /// Checks the row-group statistics filter on inclusive boundaries.
    #[test]
    fn row_groups_outside_the_range_are_skipped() {
        let dir = std::env::temp_dir().join(format!("exporter-skip-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("part-0001.parquet");
        let group =
            |from: i64| -> Vec<(i64, f64)> { (from..from + 10).map(|t| (t, 1.0)).collect() };
        write_file(&path, &[group(0), group(100), group(200)]);
        let reader = SerializedFileReader::new(fs::File::open(&path).unwrap()).unwrap();
        let meta = reader.metadata();
        assert!(row_group_may_match(meta.row_group(0), 5, 105));
        assert!(row_group_may_match(meta.row_group(1), 5, 105));
        assert!(!row_group_may_match(meta.row_group(2), 5, 105));
        assert!(!row_group_may_match(meta.row_group(0), 10, 99));
        assert!(row_group_may_match(meta.row_group(0), 9, 9));
        fs::remove_dir_all(dir).unwrap();
    }

    /// A calibration with a unit and no id, serialized as the archiver does, is read
    /// back from Parquet metadata unchanged and labelled by its formula type.
    #[test]
    fn calibration_unit_round_trips_through_parquet_metadata() {
        let dir = std::env::temp_dir().join(format!("exporter-unit-{}", uuid::Uuid::new_v4()));
        let spec: CalibrationSpec =
            serde_json::from_str(r#"{"type":"linear","a":70.1,"b":-8.1,"unit":"kPa"}"#).unwrap();
        write_part(&dir, 1, &[(1, 1.0)], &serde_json::to_string(&spec).unwrap());
        let path = dir.join("part-0001.parquet");
        let reader = SerializedFileReader::new(fs::File::open(&path).unwrap()).unwrap();
        let read = read_calibration_from_metadata(&reader, &path);
        assert_eq!(read, spec);
        assert_eq!(read.unit.as_deref(), Some("kPa"));
        assert_eq!(read.id, None);
        let matched = read_matching_rows(&path, 0, 10).unwrap();
        assert_eq!(matched.calibration_id, "linear");
        assert_eq!(matched.rows, vec![(1, 1.0)]);
        fs::remove_dir_all(dir).unwrap();
    }

    /// [`CsvRowWriter`] writes exactly the rows of the earlier `writeln!` code,
    /// through cache hits, misses, formula changes, long texts and the bypass.
    #[test]
    fn row_writer_matches_writeln_byte_for_byte() {
        let specs: Vec<CalibrationSpec> = [
            IDENTITY,
            LINEAR,
            r#"{"id":"z","type":"linear","a":0.0,"b":-0.0}"#,
            r#"{"id":"z","type":"linear","a":-0.0,"b":-0.0}"#,
            r#"{"type":"polynomial","coeffs":[0.1,2.0,0.03]}"#,
            r#"{"type":"linear","a":1e300,"b":0.0}"#,
        ]
        .iter()
        .map(|json| serde_json::from_str(json).unwrap())
        .collect();
        let mut raws = vec![
            0.0,
            -0.0,
            1.0,
            -1.5,
            3.7215,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::MIN_POSITIVE,
            1e-300,
            1e300,
            f64::MAX,
        ];
        // Repeating 16-bit codes, then values that never repeat (cache bypass).
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        for i in 0..200_000u64 {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            raws.push(if i < 100_000 {
                0.4 + (x % 300) as f64 * (20.0 / 65_536.0)
            } else {
                f64::from_bits(x >> 2)
            });
        }
        let mut writer = CsvRowWriter::new();
        let mut got = Vec::new();
        let mut want = Vec::new();
        for (i, &raw) in raws.iter().enumerate() {
            let channel = (i / 50_000) as u8 * 7;
            let spec = &specs[(i / 997) % specs.len()];
            let id = spec.id_or_default();
            let ts = 1_790_000_000_000_000_000 + i as i64 * 499_999;
            let cal = spec.apply(raw);
            let filtered = match i % 4 {
                0 => FilteredColumn::Absent,
                1 => FilteredColumn::Calibrated,
                2 => FilteredColumn::Value(raw * 0.5),
                _ => FilteredColumn::Value(f64::NAN),
            };
            writer.set_channel(channel);
            writer.write_row(&mut got, ts, raw, spec, id, filtered);
            let ts = timestamp_unix_ns_to_rfc3339(ts);
            match filtered {
                FilteredColumn::Absent => {
                    writeln!(want, "{ts},ch{channel:02},{raw},{cal},{id}").unwrap();
                }
                FilteredColumn::Calibrated | FilteredColumn::Value(_) => {
                    let value = match filtered {
                        FilteredColumn::Value(value) => value,
                        _ => cal,
                    };
                    write!(want, "{ts},ch{channel:02},{raw},{cal},{id},").unwrap();
                    if value.is_finite() {
                        write!(want, "{value}").unwrap();
                    }
                    want.push(b'\n');
                }
            }
            if got != want {
                panic!(
                    "row {i} differs:\n got {}\nwant {}",
                    String::from_utf8_lossy(&got),
                    String::from_utf8_lossy(&want)
                );
            }
            got.clear();
            want.clear();
        }
    }

    /// chrono's RFC 3339 text, the reference [`Rfc3339Formatter`] must match.
    fn timestamp_unix_ns_to_rfc3339(timestamp_unix_ns: i64) -> String {
        DateTime::<Utc>::from_timestamp_nanos(timestamp_unix_ns).to_rfc3339()
    }

    /// Formats one timestamp with `formatter` into a new string.
    fn format_ts(formatter: &mut Rfc3339Formatter, timestamp_unix_ns: i64) -> String {
        let mut out = Vec::new();
        formatter.write(&mut out, timestamp_unix_ns);
        String::from_utf8(out).expect("timestamps are ASCII")
    }

    /// Checks [`Rfc3339Formatter`] against chrono on edge cases and random values.
    #[test]
    fn fast_formatter_matches_chrono_exactly() {
        let mut f = Rfc3339Formatter::new();
        assert_eq!(
            format_ts(&mut f, 1_790_000_000_008_000_000),
            "2026-09-21T14:13:20.008+00:00"
        );
        let mut check = |ns: i64| {
            assert_eq!(
                format_ts(&mut f, ns),
                timestamp_unix_ns_to_rfc3339(ns),
                "ns={ns}"
            )
        };
        for ns in [
            0,
            1,
            999,
            1_000,
            1_000_000,
            999_999_999,
            1_000_000_000,
            -1,
            -1_000,
            -1_000_000,
            -999_999_999,
            -1_000_000_000,
            -1_000_000_001,
            i64::MIN,
            i64::MAX,
            1_790_000_000_000_000_000,
            1_790_000_000_008_000_000,
            1_790_000_000_008_123_000,
            1_790_000_000_008_123_456,
            1_790_000_000_010_000_000,
            1_790_000_000_500_000_000,
        ] {
            check(ns);
        }
        // Consecutive samples at 2 kHz and 100 Hz across second boundaries.
        for k in 0..5_000_i64 {
            check(1_790_000_000_000_000_000 + k * 500_000);
            check(1_789_999_999_478_000_000 + k * 10_000_000);
        }
        // Pseudo-random timestamps across the whole i64 range, in random order.
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        for _ in 0..1_000_000 {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            check(x as i64);
        }
    }

    /// Checks nanosecond conversion and clamping of out-of-range instants.
    #[test]
    fn range_bounds_convert_to_nanoseconds_and_clamp() {
        assert_eq!(
            datetime_to_unix_ns(at(1_790_000_000_008_000_000)),
            1_790_000_000_008_000_000
        );
        let far = DateTime::parse_from_rfc3339("3000-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(datetime_to_unix_ns(far), i64::MAX);
        let early = DateTime::parse_from_rfc3339("1000-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(datetime_to_unix_ns(early), i64::MIN);
    }

    #[derive(Default)]
    struct CountingSink {
        bytes: usize,
    }

    #[async_trait]
    impl ExportSink for CountingSink {
        async fn send_meta(&mut self, _meta: &MetaFrame<'_>) -> Result<()> {
            Ok(())
        }
        async fn send_chunk(&mut self, data: Vec<u8>) -> Result<()> {
            self.bytes += data.len();
            Ok(())
        }
        async fn send_summary(&mut self, _bytes_sent: usize, _missing: &[u8]) -> Result<()> {
            Ok(())
        }
        async fn send_complete(&mut self) -> Result<()> {
            Ok(())
        }
        async fn send_error(&mut self, _message: &str) -> Result<()> {
            Ok(())
        }
    }

    /// Times plain and filtered exports of four synthetic five-minute 2 kHz files
    /// written like the archiver's, with `BENCH_DISTINCT` (default 81) distinct raw
    /// values. Run with `cargo test --release --bin exporter
    /// benchmark_export_pipeline -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "benchmark"]
    async fn benchmark_export_pipeline() {
        use parquet::basic::{Compression, Encoding, ZstdLevel};
        use parquet::schema::types::ColumnPath;
        let root = std::env::temp_dir().join(format!("exporter-bench-{}", uuid::Uuid::new_v4()));
        let dir = root
            .join("asset1001")
            .join(at(DAY_START).date_naive().format("%Y-%m-%d").to_string())
            .join("ch08");
        fs::create_dir_all(&dir).unwrap();
        let step = 500_000; // 2 kHz
        let per_file = 600_000i64;
        let files = 4;
        let lsb = 20.0 / 65_536.0;
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        for part in 0..files {
            let mut ts = Vec::new();
            let mut vs = Vec::new();
            for i in 0..per_file {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                let distinct = std::env::var("BENCH_DISTINCT")
                    .ok()
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(81);
                let noise = (seed % distinct) as f64 - (distinct / 2) as f64;
                ts.push(DAY_START + (part * per_file + i) * step);
                vs.push(0.4 + noise * lsb);
            }
            let timestamp = ColumnPath::from("timestamp_unix_ns");
            let props = Arc::new(
                WriterProperties::builder()
                    .set_compression(Compression::ZSTD(ZstdLevel::default()))
                    .set_column_dictionary_enabled(timestamp.clone(), false)
                    .set_column_encoding(timestamp, Encoding::DELTA_BINARY_PACKED)
                    .set_key_value_metadata(Some(vec![KeyValue::new(
                        "calibration".to_string(),
                        LINEAR.to_string(),
                    )]))
                    .build(),
            );
            let schema = Arc::new(
                parse_message_type(
                    "message schema { REQUIRED INT64 timestamp_unix_ns; REQUIRED DOUBLE value; }",
                )
                .unwrap(),
            );
            let path = dir.join(format!("part-{part:04}.parquet"));
            let mut writer =
                SerializedFileWriter::new(fs::File::create(path).unwrap(), schema, props).unwrap();
            let mut rg = writer.next_row_group().unwrap();
            let mut col = rg.next_column().unwrap().unwrap();
            if let ColumnWriter::Int64ColumnWriter(w) = col.untyped() {
                w.write_batch(&ts, None, None).unwrap();
            }
            col.close().unwrap();
            let mut col = rg.next_column().unwrap().unwrap();
            if let ColumnWriter::DoubleColumnWriter(w) = col.untyped() {
                w.write_batch(&vs, None, None).unwrap();
            }
            col.close().unwrap();
            rg.close().unwrap();
            writer.close().unwrap();
        }
        let (start, end) = (DAY_START, DAY_START + files * per_file * step);
        let rows = (files * per_file) as f64;
        let t = Instant::now();
        let mut sink = CountingSink::default();
        let mut streamer = CsvStreamer::new(&mut sink, 1001, at(start), at(end));
        let missing = streamer.stream_channels(&root, &[8]).await.unwrap();
        streamer.finish(missing).await.unwrap();
        let plain = t.elapsed().as_secs_f64();
        println!(
            "plain export: {plain:.3} s ({:.0} ns/row), {} MB CSV",
            plain * 1e9 / rows,
            sink.bytes / 1_000_000
        );
        let req = ExportRequest {
            asset: 1001,
            channels: vec![8],
            start: at(start).to_rfc3339(),
            end: at(end).to_rfc3339(),
            format: ExportFormat::Csv,
            download_name: None,
            ack_subject: None,
            filters: Some(
                serde_json::json!({"8": {"despike": true, "remove_10hz": true,
                "remove_11_9hz": true, "highpass_hz": 1.0, "lowpass_hz": 100.0}}),
            ),
        };
        let t = Instant::now();
        let mut sink = CountingSink::default();
        serve_export_request(&root, &mut sink, &req).await.unwrap();
        let filtered = t.elapsed().as_secs_f64();
        println!(
            "filtered export: {filtered:.3} s ({:.0} ns/row), {} MB CSV",
            filtered * 1e9 / rows,
            sink.bytes / 1_000_000
        );
        fs::remove_dir_all(root).unwrap();
    }

    /// Runs a direct-mode export with a `filters` field and returns the CSV.
    async fn export_filtered(
        root: &Path,
        channels: &[u8],
        start: i64,
        end: i64,
        filters: serde_json::Value,
    ) -> Vec<u8> {
        let req = ExportRequest {
            asset: 1001,
            channels: channels.to_vec(),
            start: at(start).to_rfc3339(),
            end: at(end).to_rfc3339(),
            format: ExportFormat::Csv,
            download_name: None,
            ack_subject: None,
            filters: Some(filters),
        };
        let mut sink = CollectingSink::default();
        serve_export_request(root, &mut sink, &req).await.unwrap();
        sink.chunks.concat()
    }

    /// 100 Hz samples from `from` for `count` samples: 0.5 V, a 10 Hz square wave of
    /// ±3 mV locked to the sample count and a 12 ms pulse of 20 mV at sample 7000.
    fn square_samples(from: i64, count: i64) -> Vec<(i64, f64)> {
        (from..from + count)
            .map(|i| {
                let square = if i % 10 < 5 { 0.003 } else { -0.003 };
                let pulse = if i == 7000 { 0.02 } else { 0.0 };
                (DAY_START + i * 10_000_000, 0.5 + square + pulse)
            })
            .collect()
    }

    /// Filters that are off, or on for channels not requested, leave the export
    /// byte for byte as without them.
    #[tokio::test]
    async fn exports_without_active_filters_are_unchanged() {
        let root = std::env::temp_dir().join(format!("exporter-nofilt-{}", uuid::Uuid::new_v4()));
        let dir = root
            .join("asset1001")
            .join(at(DAY_START).date_naive().format("%Y-%m-%d").to_string());
        write_part(&dir.join("ch08"), 1, &samples(0, 3_000), LINEAR);
        let (start, end) = (DAY_START + 100 * STEP, DAY_START + 2_000 * STEP);
        let plain = export_chunks(&root, 1001, &[8], start, end).await.concat();
        assert!(plain.starts_with(CSV_HEADER));
        for filters in [
            serde_json::json!({}),
            serde_json::json!({"8": {"despike": false, "highpass_hz": null, "lowpass_hz": 0}}),
            serde_json::json!({"9": {"remove_10hz": true}}),
            serde_json::json!("not a map"),
        ] {
            assert_eq!(
                export_filtered(&root, &[8], start, end, filters).await,
                plain
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    /// A filtered export keeps every plain column and adds `filtered_value`: the
    /// zero-phase pipeline over the range plus the lead-in and settling margins,
    /// and the calibrated value on channels without filters.
    #[tokio::test]
    async fn filtered_exports_add_a_filtered_value_column() {
        let root = std::env::temp_dir().join(format!("exporter-filt-{}", uuid::Uuid::new_v4()));
        let dir = root
            .join("asset1001")
            .join(at(DAY_START).date_naive().format("%Y-%m-%d").to_string());
        // 120 s at 100 Hz in files of 30 s, and channel 9 unfiltered.
        for part in 0..4 {
            write_part(
                &dir.join("ch08"),
                part,
                &square_samples(part as i64 * 3_000, 3_000),
                LINEAR,
            );
        }
        write_part(&dir.join("ch09"), 1, &samples(0, 900), IDENTITY);
        let start = DAY_START + 6_000 * 10_000_000;
        let end = DAY_START + 8_000 * 10_000_000;
        let settings = serde_json::json!({"remove_10hz": true, "highpass_hz": 1.0});
        let filtered = export_filtered(
            &root,
            &[8, 9],
            start,
            end,
            serde_json::json!({"8": settings.clone()}),
        )
        .await;
        let plain = export_chunks(&root, 1001, &[8, 9], start, end)
            .await
            .concat();

        let text = String::from_utf8(filtered).unwrap();
        let plain = String::from_utf8(plain).unwrap();
        let mut lines = text.lines();
        assert_eq!(
            lines.next().unwrap().as_bytes(),
            CSV_HEADER_FILTERED.strip_suffix(b"\n").unwrap()
        );
        let rows: Vec<&str> = lines.collect();
        let plain_rows: Vec<&str> = plain.lines().skip(1).collect();
        assert_eq!(rows.len(), plain_rows.len());

        // The reference: the filter over exactly the rows the exporter reads.
        let settings = ChannelFilterSettings::from_value(&settings);
        let from = start - (FILTER_LEAD_IN_S * 1e9) as i64;
        let to =
            end + ((filters::settle_seconds(&settings) + 0.1) * 1000.0).ceil() as i64 * 1_000_000;
        let spec: CalibrationSpec = serde_json::from_str(LINEAR).unwrap();
        let calibrate = |_: &i64, v: f64| spec.apply(v);
        let mut filter = ExportFilter::new(settings);
        let mut out = Vec::new();
        for (ts, v) in square_samples(0, 12_000) {
            if (from..=to).contains(&ts) {
                filter.push(ts, v, ts, &calibrate, &mut out);
            }
        }
        filter.finish(&calibrate, &mut out);
        let want: std::collections::HashMap<i64, f64> =
            out.into_iter().map(|r| (r.row, r.filtered)).collect();

        let mut square_left: f64 = 0.0;
        for (row, plain_row) in rows.iter().zip(&plain_rows) {
            let (head, value) = row.rsplit_once(',').unwrap();
            assert_eq!(head, *plain_row);
            let fields: Vec<&str> = head.split(',').collect();
            let value: f64 = value.parse().unwrap();
            if fields[1] == "ch09" {
                assert_eq!(value, fields[3].parse::<f64>().unwrap());
                continue;
            }
            let ts = datetime_to_unix_ns(DateTime::parse_from_rfc3339(fields[0]).unwrap().into());
            assert_eq!(value, want[&ts], "row {row}");
            let index = (ts - DAY_START) / 10_000_000;
            if (index - 7000).abs() > 150 {
                square_left = square_left.max(value.abs());
            }
        }
        // The square wave is 0.1875 kPa after calibration; away from the pulse and
        // the high-pass tail around it the filtered rows stay near zero, and the
        // pulse is kept.
        assert!(square_left < 0.01, "square wave left: {square_left}");
        let pulse = rows
            .iter()
            .find(|r| {
                r.contains("ch08")
                    && r.starts_with(&at(DAY_START + 7000 * 10_000_000).to_rfc3339()[..22])
            })
            .unwrap();
        let pulse: f64 = pulse.rsplit_once(',').unwrap().1.parse().unwrap();
        assert!((pulse - 1.25).abs() < 0.1, "pulse {pulse}");
        fs::remove_dir_all(root).unwrap();
    }

    /// Test flusher: records each request and answers with `answer`.
    struct MockFlusher {
        calls: std::sync::Mutex<Vec<FlushRequest>>,
        answer: Box<
            dyn Fn(&FlushRequest) -> std::result::Result<FlushReply, FlushStatus> + Send + Sync,
        >,
    }

    #[async_trait]
    impl ArchiveFlusher for MockFlusher {
        async fn flush(
            &self,
            request: &FlushRequest,
        ) -> std::result::Result<FlushReply, FlushStatus> {
            self.calls.lock().unwrap().push(request.clone());
            (self.answer)(request)
        }
    }

    fn mock(
        answer: impl Fn(&FlushRequest) -> std::result::Result<FlushReply, FlushStatus>
        + Send
        + Sync
        + 'static,
    ) -> MockFlusher {
        MockFlusher {
            calls: Default::default(),
            answer: Box::new(answer),
        }
    }

    /// A test archive with samples 0..2000 (200 s at 10 Hz) on channels 8 and 9.
    fn coverage_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("exporter-{tag}-{}", uuid::Uuid::new_v4()));
        let day = root
            .join("asset1001")
            .join(at(DAY_START).date_naive().format("%Y-%m-%d").to_string());
        for ch in ["ch08", "ch09"] {
            write_part(&day.join(ch), 1, &samples(0, 1000), IDENTITY);
            write_part(&day.join(ch), 2, &samples(1000, 1000), IDENTITY);
        }
        root
    }

    /// The archiver is asked only when the closed files of a channel stop before the
    /// range's end (or before now, when that is earlier), only for those channels,
    /// and the files are looked at again after its reply.
    #[tokio::test]
    async fn flush_is_requested_only_when_closed_files_stop_short() {
        let root = coverage_root("coverage");
        let last = DAY_START + 1999 * STEP;
        let now = at(DAY_START + 3000 * STEP);
        let flusher = mock(|_| panic!("not needed"));

        let covered =
            ensure_coverage(&root, Some(&flusher), 1001, &[8, 9], at(last - STEP), now).await;
        assert_eq!(
            covered,
            Coverage {
                complete: true,
                covered_until_ns: Some(last),
                flush: FlushStatus::NotNeeded
            }
        );
        // An end in the future only needs data up to now.
        let early_now = at(last - 10 * STEP);
        let future = ensure_coverage(
            &root,
            Some(&flusher),
            1001,
            &[8, 9],
            at(DAY_START + 86_000 * STEP),
            early_now,
        )
        .await;
        assert_eq!(future.flush, FlushStatus::NotNeeded);
        assert!(future.complete);

        // Channel 9's open file holds samples up to 250 s; the archiver closes it.
        let day = root
            .join("asset1001")
            .join(at(DAY_START).date_naive().format("%Y-%m-%d").to_string());
        let root_for_mock = day.clone();
        let flusher = mock(move |req| {
            write_part(
                &root_for_mock.join("ch09"),
                3,
                &samples(2000, 500),
                IDENTITY,
            );
            Ok(FlushReply::from_channels(
                1001,
                req.channels
                    .iter()
                    .map(|&channel| archive_flush::ChannelFlushReport {
                        channel,
                        covered_until_ns: Some(DAY_START + 2499 * STEP),
                        outcome: archive_flush::FlushOutcome::Closed,
                    })
                    .collect(),
            ))
        });
        write_part(&day.join("ch08"), 3, &samples(2000, 600), IDENTITY);
        let end = at(DAY_START + 2400 * STEP);
        let flushed = ensure_coverage(&root, Some(&flusher), 1001, &[8, 9], end, now).await;
        let calls = flusher.calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            vec![FlushRequest {
                asset: Some(1001),
                channels: vec![9],
                until_ns: Some(DAY_START + 2400 * STEP)
            }]
        );
        assert_eq!(
            flushed,
            Coverage {
                complete: true,
                covered_until_ns: Some(DAY_START + 2499 * STEP),
                flush: FlushStatus::Flushed
            }
        );
        fs::remove_dir_all(root).unwrap();
    }

    /// Without an answer from the archiver the export goes ahead with what is on
    /// disk, and the coverage says how far it reaches.
    #[tokio::test]
    async fn export_carries_on_when_the_archiver_does_not_answer() {
        let root = coverage_root("no-answer");
        let last = DAY_START + 1999 * STEP;
        let now = at(DAY_START + 3000 * STEP);
        let end = at(DAY_START + 2500 * STEP);
        for (flusher, status) in [
            (
                Some(mock(|_| Err(FlushStatus::Timeout))),
                FlushStatus::Timeout,
            ),
            (
                Some(mock(|_| Err(FlushStatus::NoArchiver))),
                FlushStatus::NoArchiver,
            ),
            (None, FlushStatus::Unavailable),
        ] {
            let coverage = ensure_coverage(
                &root,
                flusher.as_ref().map(|f| f as &dyn ArchiveFlusher),
                1001,
                &[8, 9, 10],
                end,
                now,
            )
            .await;
            assert_eq!(
                coverage,
                Coverage {
                    complete: false,
                    covered_until_ns: Some(last),
                    flush: status
                }
            );
        }
        // A channel without any data does not hold the coverage back once the
        // archiver has answered: it is reported as missing instead.
        let flusher = mock(|_| Ok(FlushReply::from_channels(1001, vec![])));
        let coverage = ensure_coverage(&root, Some(&flusher), 1001, &[10], end, now).await;
        assert_eq!(
            coverage,
            Coverage {
                complete: true,
                covered_until_ns: None,
                flush: FlushStatus::Flushed
            }
        );
        fs::remove_dir_all(root).unwrap();
    }

    /// The NATS flusher tells no responder, a silent archiver (after its timeout), a
    /// refusal and a good reply apart.
    #[tokio::test]
    async fn nats_flusher_handles_no_responder_timeout_and_replies() {
        let Some(server) = crate::test_nats::TestNats::start("nats_flusher") else {
            return;
        };
        let client = async_nats::connect(&server.url).await.unwrap();
        let flusher = |subject: &str| NatsFlusher {
            client: client.clone(),
            subject: subject.to_string(),
            timeout: std::time::Duration::from_millis(400),
        };
        let request = FlushRequest {
            asset: Some(1001),
            channels: vec![8],
            until_ns: Some(5),
        };

        let started = Instant::now();
        assert_eq!(
            flusher("a.none.archive.flush").flush(&request).await,
            Err(FlushStatus::NoArchiver)
        );
        assert!(started.elapsed() < std::time::Duration::from_millis(400));

        let _silent = client.subscribe("a.silent.archive.flush").await.unwrap();
        client.flush().await.unwrap();
        let started = Instant::now();
        assert_eq!(
            flusher("a.silent.archive.flush").flush(&request).await,
            Err(FlushStatus::Timeout)
        );
        assert!(started.elapsed() >= std::time::Duration::from_millis(350));

        for (subject, reply, expected) in [
            (
                "a.refuse.archive.flush",
                FlushReply::refused(7, "wrong asset"),
                Err(FlushStatus::Failed),
            ),
            (
                "a.good.archive.flush",
                FlushReply::from_channels(1001, vec![]),
                Ok(FlushReply::from_channels(1001, vec![])),
            ),
        ] {
            let mut sub = client.subscribe(subject).await.unwrap();
            client.flush().await.unwrap();
            let responder = client.clone();
            let body = serde_json::to_vec(&reply).unwrap();
            let serve = tokio::spawn(async move {
                let msg = sub.next().await.unwrap();
                let got: FlushRequest = serde_json::from_slice(&msg.payload).unwrap();
                assert_eq!(got.channels, vec![8]);
                responder
                    .publish(msg.reply.unwrap(), body.into())
                    .await
                    .unwrap();
            });
            assert_eq!(flusher(subject).flush(&request).await, expected);
            serve.await.unwrap();
        }
    }

    /// The estimate counts the rows of the files in range, scaled for files partly
    /// inside it, and lands near the real CSV size.
    #[tokio::test]
    async fn meta_estimate_follows_footer_row_counts() {
        let root = coverage_root("estimate");
        let all = (DAY_START - STEP, DAY_START + 3000 * STEP);
        assert_eq!(estimate_rows(&root, 1001, &[8, 9], all.0, all.1), 4000);
        assert_eq!(estimate_rows(&root, 1001, &[8], all.0, all.1), 2000);
        // Half of part 1 and all of part 2: 500 + 1000 rows, give or take one.
        let half = estimate_rows(&root, 1001, &[8], DAY_START + 500 * STEP, all.1);
        assert!((1499..=1501).contains(&half), "{half}");
        assert_eq!(
            estimate_rows(&root, 1001, &[8], DAY_START + 5000 * STEP, all.1),
            0
        );
        assert_eq!(estimate_rows(&root, 1001, &[11], all.0, all.1), 0);

        let plan = plan_export(&root, None, 1001, &[8, 9], at(all.0), at(all.1), false).await;
        assert_eq!(plan.estimated_rows, 4000);
        assert_eq!(plan.coverage.flush, FlushStatus::Unavailable);
        let actual: usize = export_chunks(&root, 1001, &[8, 9], all.0, all.1)
            .await
            .iter()
            .map(Vec::len)
            .sum();
        let ratio = plan.estimated_bytes as f64 / actual as f64;
        assert!(
            (0.5..2.0).contains(&ratio),
            "estimate {} for {actual} bytes",
            plan.estimated_bytes
        );

        let meta = serde_json::to_value(MetaFrame::new("x.csv", &plan)).unwrap();
        assert_eq!(meta["type"], "meta");
        assert_eq!(meta["fileName"], "x.csv");
        assert_eq!(meta["contentType"], "text/csv");
        assert_eq!(meta["estimatedRows"], 4000);
        assert_eq!(meta["estimatedBytes"], plan.estimated_bytes);
        assert_eq!(meta["coverageComplete"], plan.coverage.complete);
        assert_eq!(meta["archiveFlush"], "unavailable");
        assert_eq!(
            meta["coveredUntil"],
            archive_flush::ns_to_rfc3339(DAY_START + 1999 * STEP)
        );
        fs::remove_dir_all(root).unwrap();
    }
}
