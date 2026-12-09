//! The `streamer` binary: streams a LabJack T4, T7 or T8's analog inputs into NATS
//! JetStream.
//!
//! The first stage of the LabJack data path: streamer -> local JetStream -> archiver
//! -> Parquet, with the exporter serving the Parquet files over NATS. The shared
//! parts (config feed, run loop, publishing) are in the `service` module; this file
//! is what is specific to the LabJack: opening it, setting up its inputs for its
//! model ([`input_setup`]), streaming, and timestamping the batches ([`StreamClock`]).
//!
//! The model is whatever answers at `LABJACK_IP`, so a T8 can be swapped for a T7 or
//! T4 at the same address: switch the device off in the webapp (the streamer closes
//! it), swap, switch it on. Per the LabJack T-series datasheet:
//!
//! * T7: single-ended inputs, the range from the gain (+/-10, 1, 0.1, 0.01 V).
//! * T8: isolated differential inputs AIN0-AIN7, so no negative channel is set. The
//!   range is the smallest T8 range that covers the gain's T7 range (+/-11, 1.2,
//!   0.15, 0.018 V). Its stream rate depends on the resolution index, so the index is
//!   chosen from the scan rate ([`t8_stream_resolution`]); it streams 20 Hz or more.
//! * T4: fixed ranges (AIN0-AIN3 +/-10 V, AIN4-AIN11 0-2.5 V), so the gain is
//!   ignored; AIN4-AIN11 are switched to analog through `DIO_ANALOG_ENABLE`.
//!
//! A change to the run settings ([`LabJackRun`]: on/off, rate, scans per read,
//! channels, gain, identity, stream) restarts the stream; other edits such as a
//! calibration leave it running. With `labjack_on_off` false the device is left closed.
//!
//! # Environment
//!
//! `service` and `config` read the NATS and KV variables (`NATS_SERVERS`,
//! `NATS_CREDS_FILE`, `JS_DOMAIN`, `CFG_BUCKET`, `CFG_KEY`, `CENTRAL_*`,
//! `STREAM_MAX_BYTES`). The device: `LABJACK_IP` (or an IPv4 `LABJACK_IDENTIFIER`),
//! `LABJACK_SERIAL` (checked when numeric), `LABJACK_NAME` (logged), and `LJM_PATH`
//! (dynlink builds).
//!
//! # Design
//!
//! * Timestamps are derived, not read: LJM returns values without timestamps, so
//!   [`StreamClock`] numbers the batches, times them from the actual scan rate, and
//!   slews toward the system clock by at most 1 ms a minute.
//! * Scans LJM fills with `-9999.0` after a buffer overflow are published as NaN.
//! * After writing the input range the streamer reads it back from the device and fails
//!   the run if the device reports another range, so a gain change is verified on
//!   the device itself.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Result, anyhow};
use ljmrs::LJMLibrary;
use ljmrs::handle::DeviceType;
use tokio::sync::mpsc;

mod calibration;
mod config;
mod labjack;
mod ljm_mode;
mod nats_config;
mod service;
mod subjects;
mod view;
mod sample_data_generated {
    #![allow(dead_code, unused_imports)]
    include!("data_generated.rs");
}

use config::DeviceConfig;

/// Converts LJM's error (which implements only `Debug`) into `anyhow`.
trait Ljm<T> {
    fn ljm(self) -> Result<T>;
}

impl<T> Ljm<T> for std::result::Result<T, ljmrs::LJMError> {
    fn ljm(self) -> Result<T> {
        self.map_err(|err| anyhow!("{err:?}"))
    }
}
use service::{Nats, Publisher};
use subjects::Source;

/// What a LabJack run depends on; a change restarts the stream.
#[derive(Debug, Clone, PartialEq)]
struct LabJackRun {
    on: bool,
    scans_per_read: i32,
    rate_hz: f64,
    channels: Vec<u8>,
    /// Input range, +/- volts, from the gain.
    range_v: f64,
    source: Source,
    stream: String,
}

impl LabJackRun {
    fn from_config(c: &DeviceConfig) -> Self {
        let s = &c.sensor_settings;
        Self {
            on: s.labjack_on_off,
            scans_per_read: s.scans_per_read,
            rate_hz: s.scan_rate_hz,
            // Ascending and unique: the T8 needs its AINs in order in the scan list.
            channels: {
                let mut channels = s.channels_enabled.clone();
                channels.sort_unstable();
                channels.dedup();
                channels
            },
            range_v: range_volts(s.gains),
            source: c.source(),
            stream: c.nats_stream.clone(),
        }
    }
}

/// T7 input range for a gain: 1, 10, 100, 1000 select +/-10, 1, 0.1, 0.01 V; any
/// other value +/-10 V. Other models map it in [`input_setup`].
fn range_volts(gain: i32) -> f64 {
    match gain {
        10 => 1.0,
        100 => 0.1,
        1000 => 0.01,
        _ => 10.0,
    }
}

/// T8 input ranges, +/- volts, from the T8 analog input page of the datasheet.
const T8_RANGES_V: [f64; 11] = [0.018, 0.036, 0.075, 0.15, 0.3, 0.6, 1.2, 2.4, 4.8, 9.6, 11.0];

/// T8 stream scan rates by `STREAM_RESOLUTION_INDEX` 1-16: (index, min Hz, max Hz),
/// from the datasheet's stream data rate table (A-1-1, Table A.1.9). The rate does
/// not depend on the number of channels: the T8 samples them simultaneously.
const T8_STREAM_RATES: [(u32, f64, f64); 16] = [
    (1, 892.0, 43402.0),
    (2, 595.0, 43402.0),
    (3, 446.0, 32553.0),
    (4, 298.0, 43402.0),
    (5, 223.0, 32552.0),
    (6, 150.0, 21701.0),
    (7, 143.0, 20833.0),
    (8, 111.0, 16276.0),
    (9, 75.0, 10850.0),
    (10, 71.0, 10416.0),
    (11, 56.0, 8138.0),
    (12, 37.0, 5425.0),
    (13, 36.0, 5208.0),
    (14, 28.0, 4069.0),
    (15, 20.0, 2034.0),
    (16, 20.0, 1017.0),
];

/// The T8 stream resolution index for a scan rate: the highest (lowest-noise) index
/// whose rate range holds it.
///
/// # Errors
///
/// When no index can stream at that rate (below 20 Hz or above 43402 Hz).
fn t8_stream_resolution(rate_hz: f64) -> Result<u32> {
    T8_STREAM_RATES
        .iter()
        .rev()
        .find(|(_, min, max)| (*min..=*max).contains(&rate_hz))
        .map(|(index, _, _)| *index)
        .ok_or_else(|| anyhow!("the T8 cannot stream at {rate_hz} Hz (it streams 20 to 43402 Hz)"))
}

/// How one model's inputs are set up for a run (see the module docs).
#[derive(Debug, PartialEq)]
struct InputSetup {
    /// Write `AIN_ALL_NEGATIVE_CH` = 199 (single-ended). T7 only.
    single_ended: bool,
    /// Range written to `AIN_ALL_RANGE` and read back, +/- volts; `None` when fixed (T4).
    range_v: Option<f64>,
    /// Bits for `DIO_ANALOG_ENABLE` (and cleared in `DIO_INHIBIT`): T4 AIN4-AIN11.
    analog_enable: u32,
    /// `STREAM_RESOLUTION_INDEX` to write; `None` leaves the device default (T4, T7).
    stream_resolution: Option<u32>,
    /// Logged when set, such as a gain the model cannot apply.
    note: Option<String>,
}

/// Decides how to set up `model`'s inputs for a T7-style range, the enabled channels
/// and the scan rate.
///
/// # Errors
///
/// An unsupported model, a channel the model does not have, or a rate the T8 cannot
/// stream.
fn input_setup(model: &DeviceType, range_v: f64, channels: &[u8], rate_hz: f64) -> Result<InputSetup> {
    let highest = match model {
        DeviceType::T4 => 11,
        DeviceType::T7 => 13,
        DeviceType::T8 => 7,
        other => return Err(anyhow!("unsupported LabJack {other:?}")),
    };
    if let Some(ch) = channels.iter().find(|ch| **ch > highest) {
        return Err(anyhow!("the {model:?} has no AIN{ch} (AIN0-AIN{highest})"));
    }
    Ok(match model {
        DeviceType::T7 => InputSetup {
            single_ended: true,
            range_v: Some(range_v),
            analog_enable: 0,
            stream_resolution: None,
            note: None,
        },
        DeviceType::T8 => {
            let range = T8_RANGES_V.iter().copied().find(|r| *r >= range_v).unwrap_or(11.0);
            let index = t8_stream_resolution(rate_hz)?;
            InputSetup {
                single_ended: false,
                range_v: Some(range),
                analog_enable: 0,
                stream_resolution: Some(index),
                note: Some(format!("T8: differential inputs, range +/-{range} V, stream resolution index {index}")),
            }
        }
        _ => {
            let ignored = if range_v != 10.0 { "; the gain is ignored" } else { "" };
            InputSetup {
                single_ended: false,
                range_v: None,
                analog_enable: channels.iter().filter(|ch| **ch >= 4).fold(0, |mask, ch| mask | 1 << ch),
                stream_resolution: None,
                note: Some(format!("T4: fixed ranges, AIN0-AIN3 +/-10 V and AIN4-AIN11 0-2.5 V{ignored}")),
            }
        }
    })
}

/// Owns an open LabJack: stops its stream, ends the reader thread and closes the handle
/// when dropped, which is how a run is stopped on every path.
struct LabJack {
    handle: i32,
    running: Arc<AtomicBool>,
}

impl Drop for LabJack {
    fn drop(&mut self) {
        self.running.store(false, Ordering::Relaxed);
        let _ = LJMLibrary::stream_stop(self.handle);
        let _ = LJMLibrary::close_jack(self.handle);
    }
}

/// Opens the LabJack and configures its inputs for its model ([`input_setup`]): the
/// range (read back and checked), command-response resolution index 0 (automatic),
/// automatic settling, and on the T8 the stream resolution for the scan rate.
fn open_and_configure(run: &LabJackRun) -> Result<LabJack> {
    let handle = labjack::open_from_env().ljm()?;
    let device = LabJack {
        handle,
        running: Arc::new(AtomicBool::new(true)),
    };
    let info = labjack::handle_info(handle).ljm()?;
    println!(
        "[labjack] {:?} serial {} via {:?}",
        info.device_type, info.serial_number, info.connection_type
    );
    let setup = input_setup(&info.device_type, run.range_v, &run.channels, run.rate_hz)?;
    if let Some(note) = &setup.note {
        println!("[labjack] {note}");
    }
    if setup.single_ended {
        // 199 selects GND as the negative input: single-ended.
        LJMLibrary::write_name(handle, "AIN_ALL_NEGATIVE_CH", 199_u32).ljm()?;
    }
    if setup.analog_enable != 0 {
        // Clear the lines' inhibit bits so the analog-enable write applies to them.
        let inhibit = LJMLibrary::read_name(handle, "DIO_INHIBIT").ljm()? as u32;
        LJMLibrary::write_name(handle, "DIO_INHIBIT", inhibit & !setup.analog_enable).ljm()?;
        let analog = LJMLibrary::read_name(handle, "DIO_ANALOG_ENABLE").ljm()? as u32;
        LJMLibrary::write_name(handle, "DIO_ANALOG_ENABLE", analog | setup.analog_enable).ljm()?;
    }
    if let Some(range) = setup.range_v {
        LJMLibrary::write_name(handle, "AIN_ALL_RANGE", range).ljm()?;
    }
    LJMLibrary::write_name(handle, "AIN_ALL_RESOLUTION_INDEX", 0_u32).ljm()?;
    LJMLibrary::write_name(handle, "STREAM_SETTLING_US", 0_u32).ljm()?;
    if let Some(index) = setup.stream_resolution {
        LJMLibrary::write_name(handle, "STREAM_RESOLUTION_INDEX", index).ljm()?;
    }
    if let Some(range) = setup.range_v {
        for ch in &run.channels {
            let reported = LJMLibrary::read_name(handle, format!("AIN{ch}_RANGE")).ljm()?;
            if (reported - range).abs() > range * 1e-3 {
                return Err(anyhow!("AIN{ch} reports range +/-{reported} V, expected +/-{range} V"));
            }
        }
        println!("[labjack] Input range +/-{range} V on {} channel(s), read back from the device", run.channels.len());
    }
    Ok(device)
}

/// Streams the LabJack with one set of run settings until an error. Never returns while
/// the device is switched off.
async fn acquire(nats: Nats, run: LabJackRun) -> Result<()> {
    if !run.on {
        println!("[labjack] Recording is off");
        return std::future::pending().await;
    }
    if run.channels.is_empty() {
        return Err(anyhow!("no channels enabled"));
    }
    let device = open_and_configure(&run)?;
    let addresses = run
        .channels
        .iter()
        .map(|ch| LJMLibrary::name_to_address(format!("AIN{ch}")).map(|(address, _)| address))
        .collect::<std::result::Result<Vec<i32>, _>>()
        .ljm()?;
    let actual_rate = LJMLibrary::stream_start(device.handle, run.scans_per_read, run.rate_hz, addresses).ljm()?;
    let interval_ns = derive_sample_interval_ns(actual_rate)?;
    println!("[labjack] Streaming {} scans/read at {actual_rate} Hz", run.scans_per_read);
    let columns: Vec<(u8, usize)> = run.channels.iter().copied().zip(0..).collect();
    let mut publisher = Publisher::open(&nats, &run.stream, &run.source, &columns, columns.len(), actual_rate).await?;

    // LJM reads block, so they run on their own thread; up to 32 batches can wait.
    let (tx, mut rx) = mpsc::channel::<Vec<f64>>(32);
    let (handle, running) = (device.handle, device.running.clone());
    tokio::task::spawn_blocking(move || {
        while running.load(Ordering::Relaxed) {
            match LJMLibrary::stream_read(handle) {
                Ok(batch) => {
                    if tx.blocking_send(batch).is_err() {
                        return;
                    }
                }
                Err(err) => {
                    if running.load(Ordering::Relaxed) {
                        eprintln!("[labjack] Stream read failed: {err:?}");
                    }
                    return;
                }
            }
        }
    });

    let mut clock = StreamClock::new(interval_ns);
    let width = run.channels.len();
    while let Some(mut batch) = rx.recv().await {
        if batch.is_empty() || batch.len() % width != 0 {
            return Err(anyhow!("malformed batch: {} values for {width} channels", batch.len()));
        }
        let (first_ns, sequence) = clock.next_batch(batch.len() / width)?;
        let skipped = replace_dummy_samples(&mut batch);
        if skipped > 0 {
            eprintln!("[labjack] Device skipped {skipped} sample(s) in sequence {sequence}; stored as NaN");
        }
        publisher.publish(first_ns, sequence, &batch).await;
    }
    drop(device);
    Err(anyhow!("stream reader stopped"))
}

#[tokio::main]
async fn main() -> Result<()> {
    // SAFETY: called once, before any other LJM call.
    unsafe { ljm_mode::init_ljm() }.ljm()?;
    service::run("streamer", LabJackRun::from_config, acquire).await
}


/// Length of each window over which clock drift is measured, in nanoseconds (60 s).
///
/// Long enough that at least one read in the window usually arrives with low
/// latency, so the window minimum approximates drift rather than scheduling delay.
const CLOCK_CHECK_WINDOW_NS: u128 = 60_000_000_000;
/// Smallest window offset that is acted on, in nanoseconds (5 ms).
const CLOCK_SLEW_THRESHOLD_NS: i128 = 5_000_000;
/// Largest adjustment made in one window when slewing, in nanoseconds (1 ms).
///
/// The actual limit is the smaller of this and half the sample interval (see
/// [`StreamClock::max_slew_ns`]), so an adjustment never makes timestamps go
/// backwards or collide. One millisecond per minute follows crystal drift of up
/// to about 16 ppm at 100 Hz, and a quarter millisecond (the limit at 2 kHz) up to
/// about 4 ppm; MU1 measured about 2 ppm.
const CLOCK_MAX_SLEW_NS: i128 = 1_000_000;
/// Windows over which the slewing offset is taken as the smallest window offset
/// (15, about a quarter of an hour).
///
/// A single minute is not enough on a busy host: on MU1 the read latency stayed
/// high for several minutes at a time before dropping back, so each minute's
/// minimum overstated the offset. Over 15 minutes at least one fast read almost
/// always occurs, while 2 ppm of drift moves the offset by under 2 ms.
const CLOCK_OFFSET_HISTORY_WINDOWS: usize = 15;
/// Offset treated as a system clock step rather than drift, in nanoseconds (2 s).
const CLOCK_STEP_THRESHOLD_NS: i128 = 2_000_000_000;
/// Consecutive windows a step-sized offset must persist before the timeline jumps.
const CLOCK_STEP_WINDOWS: u32 = 3;
/// Windows between summary log lines about slewing (60, about one hour).
const CLOCK_LOG_EVERY_WINDOWS: u32 = 60;

#[derive(Debug, Clone)]
/// Tracks timestamp continuity for successive LabJack stream batches.
///
/// The LabJack stream API returns value batches without per-sample timestamps,
/// so the streamer derives the first timestamp and sequence number for each
/// published batch from the actual stream rate.
///
/// The LabJack crystal and the system clock disagree by a few ppm, which added
/// up to about 4-5 s over a 26-day run on MU1. To stop that accumulating, the
/// clock compares each batch's last-sample time with the system clock and keeps
/// the smallest difference seen in each 60 s window.
///
/// That minimum is not a clean drift measurement on a busy host. On MU1, with the
/// camera software loading the CPU, read latency wandered by tens to hundreds of
/// milliseconds from one minute to the next. An earlier version jumped the
/// timeline by the full window minimum and so chased that noise, stepping the
/// timestamps by up to 430 ms every minute. The clock therefore never jumps for
/// ordinary offsets. It slews:
///
/// * The offset used for slewing is the smallest window minimum over the last 15
///   windows, because on a busy host a whole minute can pass without a fast read.
/// * An offset of at least 5 ms that points the same way in two consecutive
///   windows moves the timeline by at most 1 ms (less at high sample rates, see
///   [`StreamClock::max_slew_ns`]). Genuine drift is steady and gets followed;
///   latency noise changes sign or size and mostly does not.
/// * Only an offset of 2 s or more that persists for three windows, which is what
///   a system clock step looks like (for example chronyd correcting a badly set
///   clock), moves the timeline in one jump. That jump is logged.
///
/// The first batch of a run is anchored to the system clock at the moment it
/// arrives, so whatever delay that one read had is built into the timeline. At the
/// end of the first window the clock therefore corrects the anchor once, in full,
/// by the smallest offset seen in that window, and logs it. After that only the
/// rules above apply.
///
/// Slewing is summarized in the log about once an hour.
///
/// A new clock is created for every sampling run, so sequence numbers restart at 0
/// and the first batch of each run is anchored to the system clock again.
struct StreamClock {
    /// Time between consecutive scans, in nanoseconds, from the actual scan rate.
    sample_interval_ns: u64,
    /// Expected Unix timestamp (ns) of the first sample of the next batch.
    next_first_sample_unix_ns: u64,
    /// Sequence number that the next batch will get.
    sequence: u64,
    /// Samples per channel in the most recent batch. Recorded but not read.
    last_batch_samples: usize,
    /// Whether the first batch has been timestamped.
    run_started: bool,
    /// System time (Unix ns) at which the current drift window started.
    window_start_unix_ns: u128,
    /// Smallest receive-time minus last-sample-time seen in the current window, in
    /// nanoseconds. `None` until the window has a measurement.
    window_min_error_ns: Option<i128>,
    /// Window minimum of the previous window, in nanoseconds.
    previous_window_error_ns: Option<i128>,
    /// Consecutive windows whose offset was at least [`CLOCK_STEP_THRESHOLD_NS`]
    /// in the same direction.
    step_windows: u32,
    /// This window's own minimum from the previous window, for step detection.
    previous_raw_offset_ns: Option<i128>,
    /// Total slew applied since the last summary log line, in nanoseconds.
    slewed_since_log_ns: i128,
    /// Whether the first window has ended and the initial anchor was checked.
    anchor_checked: bool,
    /// Window minima of the most recent windows, oldest first, at most
    /// [`CLOCK_OFFSET_HISTORY_WINDOWS`].
    recent_offsets_ns: std::collections::VecDeque<i128>,
    /// Windows completed since the last summary log line.
    windows_since_log: u32,
}

/// What the clock decided to do at the end of one drift window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClockAdjustment {
    /// Leave the timeline alone.
    None,
    /// Move the timeline by this many nanoseconds, at most [`CLOCK_MAX_SLEW_NS`].
    Slew(i128),
    /// Move the timeline by this many nanoseconds in one jump (a clock step).
    Step(i128),
    /// Correct the initial anchor by this many nanoseconds, once per run.
    Anchor(i128),
}

/// Decides how to adjust the timeline from two consecutive window offsets.
///
/// # Arguments
///
/// * `current_ns` - Minimum receive-time minus sample-time in the window that
///   just ended, in nanoseconds. Positive means the timeline is behind the system
///   clock.
/// * `previous_ns` - The same measure for the window before, if there was one.
/// * `step_windows` - Consecutive windows, including this one, whose offset was at
///   least [`CLOCK_STEP_THRESHOLD_NS`] in this direction.
/// * `max_slew_ns` - Largest slew allowed, in nanoseconds (positive).
///
/// # Returns
///
/// [`ClockAdjustment::Step`] when a step-sized offset has lasted
/// [`CLOCK_STEP_WINDOWS`] windows, [`ClockAdjustment::Slew`] when an offset of at
/// least [`CLOCK_SLEW_THRESHOLD_NS`] points the same way as in the previous window,
/// and [`ClockAdjustment::None`] otherwise.
///
/// # Examples
///
/// ```text
/// decide_adjustment(64 ms, Some(60 ms), 0, 1 ms)   -> Slew(+1 ms)
/// decide_adjustment(64 ms, Some(-400 ms), 0, 1 ms) -> None     (direction changed)
/// decide_adjustment(3 s, Some(3 s), 3, 1 ms)       -> Step(+3 s)
/// ```
fn decide_adjustment(
    current_ns: i128,
    previous_ns: Option<i128>,
    step_windows: u32,
    max_slew_ns: i128,
) -> ClockAdjustment {
    if current_ns.abs() >= CLOCK_STEP_THRESHOLD_NS {
        return if step_windows >= CLOCK_STEP_WINDOWS {
            ClockAdjustment::Step(current_ns)
        } else {
            ClockAdjustment::None
        };
    }
    let persistent = previous_ns.is_some_and(|previous| {
        previous.abs() >= CLOCK_SLEW_THRESHOLD_NS && previous.signum() == current_ns.signum()
    });
    if current_ns.abs() >= CLOCK_SLEW_THRESHOLD_NS && persistent {
        ClockAdjustment::Slew(current_ns.clamp(-max_slew_ns, max_slew_ns))
    } else {
        ClockAdjustment::None
    }
}

impl StreamClock {
    /// Creates a stream clock that has not yet seen a batch.
    ///
    /// # Arguments
    ///
    /// * `sample_interval_ns` - Time between scans in nanoseconds, from
    ///   [`derive_sample_interval_ns`].
    fn new(sample_interval_ns: u64) -> Self {
        Self {
            sample_interval_ns,
            next_first_sample_unix_ns: 0,
            sequence: 0,
            last_batch_samples: 0,
            run_started: false,
            window_start_unix_ns: 0,
            window_min_error_ns: None,
            previous_window_error_ns: None,
            step_windows: 0,
            previous_raw_offset_ns: None,
            slewed_since_log_ns: 0,
            windows_since_log: 0,
            anchor_checked: false,
            recent_offsets_ns: std::collections::VecDeque::new(),
        }
    }

    /// Returns the largest slew allowed per window, in nanoseconds.
    ///
    /// The smaller of [`CLOCK_MAX_SLEW_NS`] and half the sample interval, so that
    /// even a backward slew leaves consecutive timestamps strictly increasing.
    fn max_slew_ns(&self) -> i128 {
        CLOCK_MAX_SLEW_NS
            .min(self.sample_interval_ns as i128 / 2)
            .max(1)
    }

    /// Returns the first sample timestamp and sequence for the next batch.
    ///
    /// Reads the system clock and calls [`Self::next_batch_at`]. The first batch is
    /// anchored so that its last sample falls at the current wall-clock time. Each
    /// later batch starts where the previous one ended, with the drift handling
    /// described in the type docs.
    ///
    /// # Arguments
    ///
    /// * `batch_samples` - Samples per channel in the batch (scans in the batch).
    ///
    /// # Returns
    ///
    /// The Unix timestamp of the batch's first sample in nanoseconds, and the
    /// batch sequence number.
    ///
    /// # Errors
    ///
    /// Returns an error if `batch_samples` is zero, if the system clock is before
    /// the Unix epoch, or if a timestamp overflows `u64`.
    fn next_batch(&mut self, batch_samples: usize) -> Result<(u64, u64)> {
        let now_ns = service::unix_now_ns();
        self.next_batch_at(batch_samples, now_ns)
    }

    /// [`Self::next_batch`] with an explicit receive time, for testing.
    ///
    /// For every batch after the first, it measures the receive time minus the
    /// expected time of the batch's last sample and keeps the window minimum. When
    /// the window has lasted [`CLOCK_CHECK_WINDOW_NS`], [`decide_adjustment`]
    /// chooses whether to slew or step, the adjustment is added to this batch's
    /// first-sample time, and later batches continue from there. The window then
    /// restarts at `now_ns`.
    ///
    /// # Arguments
    ///
    /// * `batch_samples` - Samples per channel in the batch.
    /// * `now_ns` - Receive time of the batch, Unix nanoseconds.
    ///
    /// # Returns
    ///
    /// The Unix timestamp of the batch's first sample in nanoseconds, and the
    /// batch sequence number.
    ///
    /// # Errors
    ///
    /// Returns an error if `batch_samples` is zero or if the initial, corrected, or
    /// next timestamp does not fit in `u64`.
    fn next_batch_at(&mut self, batch_samples: usize, now_ns: u64) -> Result<(u64, u64)> {
        if batch_samples == 0 {
            return Err(anyhow::Error::msg(
                "Received empty batch; refusing to guess timestamps".to_string(),
            ));
        }

        let last_offset_ns = (batch_samples.saturating_sub(1) as u128)
            .saturating_mul(self.sample_interval_ns as u128);
        let mut first_sample_unix_ns = if !self.run_started {
            let first = (now_ns as u128).saturating_sub(last_offset_ns);
            self.window_start_unix_ns = now_ns as u128;
            u64::try_from(first).map_err(|_| {
                anyhow::Error::msg("Initial stream timestamp overflowed u64".to_string())
            })?
        } else {
            self.next_first_sample_unix_ns
        };

        if self.run_started {
            let last_sample_ns = first_sample_unix_ns as i128 + last_offset_ns as i128;
            let error_ns = now_ns as i128 - last_sample_ns;
            self.window_min_error_ns = Some(match self.window_min_error_ns {
                Some(min) => min.min(error_ns),
                None => error_ns,
            });

            if (now_ns as u128).saturating_sub(self.window_start_unix_ns) >= CLOCK_CHECK_WINDOW_NS {
                let offset_ns = self.window_min_error_ns.take().unwrap_or(0);
                self.window_start_unix_ns = now_ns as u128;

                let same_direction = self
                    .previous_raw_offset_ns
                    .is_some_and(|previous| previous.signum() == offset_ns.signum());
                self.step_windows = if offset_ns.abs() >= CLOCK_STEP_THRESHOLD_NS {
                    if same_direction {
                        self.step_windows + 1
                    } else {
                        1
                    }
                } else {
                    0
                };

                self.previous_raw_offset_ns = Some(offset_ns);
                let adjustment = if !self.anchor_checked {
                    // First window: fix the latency built into the initial anchor.
                    self.anchor_checked = true;
                    if offset_ns.abs() >= CLOCK_SLEW_THRESHOLD_NS {
                        println!(
                            "[clock] Corrected the initial anchor by {:+.3} ms after the first minute",
                            offset_ns as f64 / 1e6
                        );
                        ClockAdjustment::Anchor(offset_ns)
                    } else {
                        ClockAdjustment::None
                    }
                } else {
                    self.recent_offsets_ns.push_back(offset_ns);
                    if self.recent_offsets_ns.len() > CLOCK_OFFSET_HISTORY_WINDOWS {
                        self.recent_offsets_ns.pop_front();
                    }
                    let floor_ns = self
                        .recent_offsets_ns
                        .iter()
                        .copied()
                        .min()
                        .unwrap_or(offset_ns);
                    // A clock step shows in every recent window at once, so step detection
                    // uses this window; slewing uses the floor over the recent history.
                    let decision_ns = if offset_ns.abs() >= CLOCK_STEP_THRESHOLD_NS {
                        offset_ns
                    } else {
                        floor_ns
                    };
                    decide_adjustment(
                        decision_ns,
                        self.previous_window_error_ns,
                        self.step_windows,
                        self.max_slew_ns(),
                    )
                };
                self.previous_window_error_ns = Some(
                    self.recent_offsets_ns
                        .iter()
                        .copied()
                        .min()
                        .unwrap_or(offset_ns),
                );

                let applied_ns = match adjustment {
                    ClockAdjustment::None => 0,
                    ClockAdjustment::Slew(ns) => {
                        self.slewed_since_log_ns += ns;
                        ns
                    }
                    ClockAdjustment::Anchor(ns) => {
                        // The anchor is now corrected; start the persistence rule afresh.
                        self.previous_window_error_ns = None;
                        ns
                    }
                    ClockAdjustment::Step(ns) => {
                        println!(
                            "[clock] Offset of {:+.3} s persisted for {} minutes; stepped stream timestamps at sequence {} (system clock step?)",
                            ns as f64 / 1e9,
                            CLOCK_STEP_WINDOWS,
                            self.sequence
                        );
                        self.step_windows = 0;
                        self.previous_window_error_ns = None;
                        ns
                    }
                };
                if applied_ns != 0 {
                    // Offsets measured before the adjustment are now off by applied_ns.
                    for past in self.recent_offsets_ns.iter_mut() {
                        *past -= applied_ns;
                    }
                    if let Some(previous) = self.previous_window_error_ns.as_mut() {
                        *previous -= applied_ns;
                    }
                    let corrected = first_sample_unix_ns as i128 + applied_ns;
                    first_sample_unix_ns = u64::try_from(corrected).map_err(|_| {
                        anyhow::Error::msg(
                            "Corrected stream timestamp overflowed u64".to_string(),
                        )
                    })?;
                }

                self.windows_since_log += 1;
                if self.windows_since_log >= CLOCK_LOG_EVERY_WINDOWS {
                    if self.slewed_since_log_ns != 0 {
                        println!(
                            "[clock] Slewed stream timestamps by {:+.3} ms over the last {} minutes; latest window offset {:+.3} ms",
                            self.slewed_since_log_ns as f64 / 1e6,
                            self.windows_since_log,
                            offset_ns as f64 / 1e6
                        );
                    }
                    self.slewed_since_log_ns = 0;
                    self.windows_since_log = 0;
                }
            }
        }

        let batch_span_ns = (batch_samples as u128).saturating_mul(self.sample_interval_ns as u128);
        let next = (first_sample_unix_ns as u128).saturating_add(batch_span_ns);
        self.next_first_sample_unix_ns = u64::try_from(next).map_err(|_| {
            anyhow::Error::msg("Next stream timestamp overflowed u64".to_string())
        })?;

        let sequence = self.sequence;
        self.sequence = self.sequence.saturating_add(1);
        self.last_batch_samples = batch_samples;
        self.run_started = true;

        Ok((first_sample_unix_ns, sequence))
    }
}

/// Value LJM inserts for scans lost to a stream buffer overflow when it
/// auto-recovers (LJM's `LJM_DUMMY_VALUE` constant).
const LJM_DUMMY_VALUE: f64 = -9999.0;

/// Replaces LJM auto-recovery placeholders with NaN and returns how many.
///
/// LJM keeps the scan count intact when it recovers, so timestamps stay
/// correct, but the placeholder would otherwise be archived as a real
/// -9999 V reading.
///
/// # Arguments
///
/// * `batch` - Interleaved samples from one LJM read, changed in place.
///
/// # Returns
///
/// The number of values replaced, across all channels.
///
/// # Examples
///
/// ```text
/// [3.72, -9999.0, 3.71]  ->  [3.72, NaN, 3.71], returns 1
/// ```
fn replace_dummy_samples(batch: &mut [f64]) -> usize {
    let mut replaced = 0;
    for v in batch.iter_mut() {
        if *v == LJM_DUMMY_VALUE {
            *v = f64::NAN;
            replaced += 1;
        }
    }
    replaced
}

/// Converts the actual LabJack scan rate into a sample interval in nanoseconds.
///
/// The interval is `1e9 / actual_rate`, rounded to the nearest nanosecond.
///
/// # Arguments
///
/// * `actual_rate` - Scan rate in Hz returned by `stream_start`.
///
/// # Errors
///
/// Returns an error if the rate is not finite or not positive, or if the rounded
/// interval is zero.
///
/// # Examples
///
/// ```text
/// 5000.0 Hz  ->  200_000 ns
/// ```
fn derive_sample_interval_ns(actual_rate: f64) -> Result<u64> {
    if !actual_rate.is_finite() || actual_rate <= 0.0 {
        return Err(anyhow::Error::msg(format!(
            "Invalid actual scan rate returned by stream_start: {actual_rate}"
        )));
    }

    let interval = (1_000_000_000.0 / actual_rate).round();
    if !interval.is_finite() || interval <= 0.0 {
        return Err(anyhow::Error::msg(format!(
            "Failed to derive sample interval from actual scan rate: {actual_rate}"
        )));
    }

    Ok(interval as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn t7_setup_is_unchanged() {
        let setup = input_setup(&DeviceType::T7, 1.0, &[0, 13], 2000.0).unwrap();
        assert_eq!(
            setup,
            InputSetup { single_ended: true, range_v: Some(1.0), analog_enable: 0, stream_resolution: None, note: None }
        );
        assert!(input_setup(&DeviceType::T7, 10.0, &[14], 100.0).is_err());
    }

    #[test]
    fn t8_takes_the_smallest_range_covering_the_gain() {
        let range = |gain_range: f64| input_setup(&DeviceType::T8, gain_range, &[0], 100.0).unwrap().range_v;
        assert_eq!(range(10.0), Some(11.0));
        assert_eq!(range(1.0), Some(1.2));
        assert_eq!(range(0.1), Some(0.15));
        assert_eq!(range(0.01), Some(0.018));
        let setup = input_setup(&DeviceType::T8, 10.0, &[0, 7], 100.0).unwrap();
        assert!(!setup.single_ended);
        assert_eq!(setup.analog_enable, 0);
        assert!(input_setup(&DeviceType::T8, 10.0, &[8], 100.0).is_err());
    }

    #[test]
    fn t8_stream_resolution_follows_the_rate() {
        assert_eq!(t8_stream_resolution(20.0).unwrap(), 16);
        assert_eq!(t8_stream_resolution(100.0).unwrap(), 16);
        assert_eq!(t8_stream_resolution(1017.0).unwrap(), 16);
        assert_eq!(t8_stream_resolution(2000.0).unwrap(), 15);
        assert_eq!(t8_stream_resolution(5000.0).unwrap(), 13);
        assert_eq!(t8_stream_resolution(43402.0).unwrap(), 4);
        assert!(t8_stream_resolution(10.0).is_err());
        assert!(t8_stream_resolution(50000.0).is_err());
    }

    #[test]
    fn t4_enables_analog_on_flexible_lines_and_ignores_gain() {
        let setup = input_setup(&DeviceType::T4, 1.0, &[0, 3, 4, 11], 1000.0).unwrap();
        assert_eq!(setup.range_v, None);
        assert!(!setup.single_ended);
        assert_eq!(setup.analog_enable, (1 << 4) | (1 << 11));
        assert!(setup.note.unwrap().contains("gain is ignored"));
        assert_eq!(input_setup(&DeviceType::T4, 10.0, &[0, 1], 1000.0).unwrap().analog_enable, 0);
        assert!(input_setup(&DeviceType::T4, 10.0, &[12], 1000.0).is_err());
    }

    #[test]
    fn gains_select_the_t7_input_range() {
        assert_eq!(range_volts(1), 10.0);
        assert_eq!(range_volts(10), 1.0);
        assert_eq!(range_volts(100), 0.1);
        assert_eq!(range_volts(1000), 0.01);
        assert_eq!(range_volts(5), 10.0);
    }

    /// A calibration edit leaves the run settings, and so the stream, alone; a gain
    /// change does not.
    #[test]
    fn only_acquisition_fields_restart_the_stream() {
        let doc = r#"{"labjack_name": "A", "asset_number": 1, "nats_subject": "avenars",
            "nats_stream": "labjacks", "rotate_secs": 300, "sensor_settings": {
            "scans_per_read": 100, "scan_rate_hz": 500, "channels_enabled": [0, 1],
            "gains": 1, "labjack_on_off": true}}"#;
        let base = DeviceConfig::parse(doc.as_bytes()).unwrap();
        let mut calibrated = base.clone();
        calibrated.sensor_settings.calibrations.insert("0".into(), Default::default());
        calibrated.rotate_secs = 60;
        assert_eq!(LabJackRun::from_config(&base), LabJackRun::from_config(&calibrated));
        let mut gained = base.clone();
        gained.sensor_settings.gains = 10;
        assert_ne!(LabJackRun::from_config(&base), LabJackRun::from_config(&gained));
        assert_eq!(LabJackRun::from_config(&gained).range_v, 1.0);
    }


    /// Checks that 5 kHz gives a 200,000 ns interval.
    #[test]
    fn derive_interval_from_actual_rate() {
        let interval = derive_sample_interval_ns(5_000.0).expect("valid rate");
        assert_eq!(interval, 200_000);
    }

    /// Checks that consecutive batches are contiguous and numbered 0, 1.
    #[test]
    fn clock_advances_monotonically_after_first_batch() {
        let mut clock = StreamClock::new(200_000);
        let (first, seq0) = clock.next_batch(10).expect("first batch");
        let (second, seq1) = clock.next_batch(10).expect("second batch");
        assert_eq!(seq0, 0);
        assert_eq!(seq1, 1);
        assert_eq!(second, first + (10 * 200_000));
    }

    /// Checks that a new clock starts at sequence 0.
    #[test]
    fn clock_resets_sequence_on_new_run() {
        let mut clock = StreamClock::new(1_000);
        let _ = clock.next_batch(3).expect("first batch");
        let _ = clock.next_batch(3).expect("second batch");

        let reset_clock = StreamClock::new(1_000);
        assert_eq!(reset_clock.sequence, 0);
    }

    /// Checks that read-latency jitter under 5 ms never moves timestamps.
    #[test]
    fn clock_ignores_latency_jitter_below_threshold() {
        // 100 Hz, 100 scans per read: one batch per second.
        let mut clock = StreamClock::new(10_000_000);
        let t0 = 1_790_000_000_000_000_000_u64;
        let (first0, _) = clock.next_batch_at(100, t0).expect("first batch");
        let mut expected_first = first0;
        for k in 1..=120_u64 {
            // Each batch arrives 0-3 ms after its last sample.
            let jitter = (k % 4) * 1_000_000;
            let now = t0 + k * 1_000_000_000 + jitter;
            let (first, _) = clock.next_batch_at(100, now).expect("batch");
            expected_first += 1_000_000_000;
            assert_eq!(first, expected_first, "no correction expected at batch {k}");
        }
    }

    /// One simulated batch: the timestamp the clock gave its first sample, and the
    /// system-clock time at which that sample was really taken.
    struct SimBatch {
        stamped_ns: i128,
        true_ns: i128,
    }

    /// Runs a clock through `batches` reads and records what it stamped.
    ///
    /// The device clock runs `drift_ppm` slow, each batch arrives
    /// `latency_ns(k)` after its last sample, and the system clock jumps by
    /// `clock_step` (batch index, nanoseconds) if given.
    fn simulate(
        interval_ns: u64,
        scans: usize,
        batches: u64,
        drift_ppm: f64,
        latency_ns: impl Fn(u64) -> i128,
        clock_step: Option<(u64, i128)>,
    ) -> Vec<SimBatch> {
        let mut clock = StreamClock::new(interval_ns);
        let t0: i128 = 1_790_000_000_000_000_000;
        let real_interval = interval_ns as f64 * (1.0 + drift_ppm * 1e-6);
        let mut out = Vec::new();
        for k in 0..batches {
            let offset = match clock_step {
                Some((at, ns)) if k >= at => ns,
                _ => 0,
            };
            let first_true = t0 + (k as f64 * scans as f64 * real_interval) as i128 + offset;
            let last_true = first_true + ((scans - 1) as f64 * real_interval) as i128;
            let now = (last_true + latency_ns(k)) as u64;
            let (stamped, _) = clock.next_batch_at(scans, now).expect("batch");
            out.push(SimBatch {
                stamped_ns: stamped as i128,
                true_ns: first_true,
            });
        }
        out
    }

    /// Largest change between consecutive batch start times beyond the nominal span.
    fn largest_adjustment(batches: &[SimBatch], span_ns: i128) -> i128 {
        batches
            .windows(2)
            .map(|w| (w[1].stamped_ns - w[0].stamped_ns - span_ns).abs())
            .max()
            .unwrap_or(0)
    }

    /// Largest difference between stamped and true times after `skip` batches.
    fn largest_error(batches: &[SimBatch], skip: usize) -> i128 {
        batches[skip..]
            .iter()
            .map(|b| (b.stamped_ns - b.true_ns).abs())
            .max()
            .unwrap_or(0)
    }

    /// Checks that latency wander like MU1's under CPU load never jumps the timeline.
    #[test]
    fn clock_does_not_chase_latency_wander() {
        // 100 Hz, 100 scans per read, three hours. Latency ramps by 64 ms per
        // minute and resets every seven minutes, with a 300 ms stall every 37
        // batches: the pattern seen on MU1 while the camera loaded the CPU.
        let latency = |k: u64| -> i128 {
            let ramp = (k % 420) as i128 * 64_000_000 / 60;
            let stall = if k.is_multiple_of(37) { 300_000_000 } else { 0 };
            2_000_000 + ramp + stall
        };
        let batches = simulate(10_000_000, 100, 3 * 3600, 0.0, latency, None);
        // The first batch arrived during a stall; the anchor is fixed once after the
        // first minute, and every later adjustment is a small slew.
        assert!(largest_adjustment(&batches[61..], 1_000_000_000) <= 1_000_000);
        // No real drift, so the timeline must stay close to the truth.
        assert!(
            largest_error(&batches, 61) < 25_000_000,
            "{}",
            largest_error(&batches, 61)
        );
    }

    /// Checks that steady crystal drift is followed by small slews.
    #[test]
    fn clock_follows_steady_drift_with_small_slews() {
        // The device runs 10 ppm slow (0.6 ms per minute, five times MU1's measured
        // drift), with 0-3 ms of latency. Uncorrected, the error would reach 108 ms
        // after three hours. The steady-state error is the 5 ms threshold plus the
        // drift over the 15-minute history (9 ms) plus latency.
        let batches = simulate(
            10_000_000,
            100,
            3 * 3600,
            10.0,
            |k| (k % 4) as i128 * 1_000_000,
            None,
        );
        assert!(largest_adjustment(&batches, 1_000_000_000) <= 1_000_000 + 10_000);
        assert!(
            largest_error(&batches, 1200) < 20_000_000,
            "{}",
            largest_error(&batches, 1200)
        );

        // At MU1's measured 2 ppm the error stays within a few milliseconds.
        let batches = simulate(
            10_000_000,
            100,
            6 * 3600,
            2.0,
            |k| (k % 4) as i128 * 1_000_000,
            None,
        );
        assert!(
            largest_error(&batches, 0) < 10_000_000,
            "{}",
            largest_error(&batches, 0)
        );
    }

    /// Checks that at 2 kHz timestamps stay strictly increasing through slews.
    #[test]
    fn clock_keeps_timestamps_increasing_at_high_rates() {
        // 2 kHz, 100 scans per read (50 ms batches), 5 ppm drift, jittery latency.
        let latency = |k: u64| -> i128 { ((k * 7919) % 40) as i128 * 1_000_000 };
        let batches = simulate(500_000, 100, 20 * 60 * 30, 5.0, latency, None);
        let span = 100 * 500_000;
        assert!(largest_adjustment(&batches, span) <= 250_000 + 10_000);
        // The last sample of each batch comes before the first of the next.
        for w in batches.windows(2) {
            assert!(w[1].stamped_ns > w[0].stamped_ns + 99 * 500_000);
        }
    }

    /// Checks that a persistent system clock step moves the timeline in one jump.
    #[test]
    fn clock_steps_after_a_persistent_system_clock_jump() {
        // The system clock jumps forward 3 s ten minutes in.
        let batches = simulate(
            10_000_000,
            100,
            30 * 60,
            0.0,
            |_| 2_000_000,
            Some((600, 3_000_000_000)),
        );
        let jumps: Vec<(usize, i128)> = batches
            .windows(2)
            .enumerate()
            .map(|(i, w)| (i + 1, w[1].stamped_ns - w[0].stamped_ns - 1_000_000_000))
            .filter(|(_, d)| d.abs() > 1_000_000)
            .collect();
        assert_eq!(jumps.len(), 1, "exactly one jump: {jumps:?}");
        let (at, size) = jumps[0];
        assert!(
            (600..600 + 5 * 60).contains(&at),
            "jump within five windows, at {at}"
        );
        assert!(
            (size - 3_000_000_000).abs() < 10_000_000,
            "jump of about 3 s: {size}"
        );
        assert!(largest_error(&batches, at + 1) < 10_000_000);
    }

    /// Checks the slew and step decisions on single inputs.
    #[test]
    fn adjustment_decisions() {
        let ms = 1_000_000_i128;
        assert_eq!(
            decide_adjustment(64 * ms, Some(60 * ms), 0, ms),
            ClockAdjustment::Slew(ms)
        );
        assert_eq!(
            decide_adjustment(-64 * ms, Some(-9 * ms), 0, ms),
            ClockAdjustment::Slew(-ms)
        );
        assert_eq!(
            decide_adjustment(64 * ms, Some(-400 * ms), 0, ms),
            ClockAdjustment::None
        );
        assert_eq!(
            decide_adjustment(64 * ms, None, 0, ms),
            ClockAdjustment::None
        );
        assert_eq!(
            decide_adjustment(4 * ms, Some(4 * ms), 0, ms),
            ClockAdjustment::None
        );
        assert_eq!(
            decide_adjustment(3 * ms / 2 * 4, Some(8 * ms), 0, ms / 4),
            ClockAdjustment::Slew(ms / 4)
        );
        assert_eq!(
            decide_adjustment(3000 * ms, Some(3000 * ms), 2, ms),
            ClockAdjustment::None
        );
        assert_eq!(
            decide_adjustment(3000 * ms, Some(3000 * ms), 3, ms),
            ClockAdjustment::Step(3000 * ms)
        );
    }

    /// Checks that LJM dummy values become NaN and are counted.
    #[test]
    fn dummy_samples_become_nan_and_are_counted() {
        let mut batch = vec![3.72, LJM_DUMMY_VALUE, 3.71, LJM_DUMMY_VALUE];
        assert_eq!(replace_dummy_samples(&mut batch), 2);
        assert_eq!(batch[0], 3.72);
        assert!(batch[1].is_nan());
        assert_eq!(batch[2], 3.71);
        assert!(batch[3].is_nan());
        let mut clean = vec![-3.25, 0.0];
        assert_eq!(replace_dummy_samples(&mut clean), 0);
    }



    /// Checks that an empty batch is an error.
    #[test]
    fn clock_rejects_empty_batch() {
        let mut clock = StreamClock::new(1_000);
        assert!(clock.next_batch(0).is_err());
    }



}
