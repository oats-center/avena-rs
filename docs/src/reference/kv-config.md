# Device configuration

Each edge node's recording settings are one JSON document in the NATS key-value
bucket `avenabox`, under the key `<site_id>.<box_id>.<source_id>.config`, for
example `i69.i69-mu1.i69-lj2.config`. The central copy is authoritative; the
streamer mirrors it into the box's own bucket.

The first copy is generated from the [box profile](profile.md) by
`render-edge-config.py`. After that, change it through the webapp or with
`nats kv put`, not by editing the profile: the profile is only read again when
the box is set up.

## Example

```json
{
  "labjack_name": "i69-lj2",
  "asset_number": 1001,
  "max_channels": 14,
  "site_id": "i69",
  "box_id": "i69-mu1",
  "source_type": "labjack",
  "source_id": "i69-lj2",
  "nats_subject": "avenars",
  "nats_stream": "labjacks",
  "rotate_secs": 300,
  "sensor_settings": {
    "scans_per_read": 100,
    "scan_rate_hz": 100,
    "channels_enabled": [8, 9, 10, 11],
    "gains": 1,
    "data_formats": ["pressure", "pressure", "pressure", "pressure"],
    "measurement_units": ["kPa", "kPa", "kPa", "kPa"],
    "labjack_on_off": true,
    "channel_names": { "8": "EPC1", "9": "EPC2" },
    "calibrations": {
      "8": { "type": "linear", "a": 70.25, "b": -9.1068, "unit": "kPa" }
    },
    "filters": {
      "8": { "despike": true, "remove_10hz": true, "remove_11_9hz": true,
             "highpass_hz": 1.0, "lowpass_hz": 40.0 }
    }
  }
}
```

## Top-level fields

| Field | Type | Meaning |
|---|---|---|
| `labjack_name` | string | Name of the LabJack. Used as the source name in subjects when `source_id` is missing. |
| `asset_number` | integer | Asset number shown in the webapp and used in the archive path (`asset<NNN>/`). |
| `max_channels` | integer | Number of analog inputs the webapp offers. The streamer does not use it. |
| `site_id` | string | Site name, the first token of every subject. |
| `box_id` | string | Edge node name, the second token. |
| `source_type` | string | Kind of source: `labjack`, `vwire` for a [vibrating-wire device](#vibrating-wire-devices), or `sdi12` for an [SDI-12 device](#sdi-12-devices). |
| `source_id` | string | Name of this LabJack in subjects, the third token. |
| `nats_subject` | string | Subject root, `avenars`. |
| `nats_stream` | string | JetStream stream holding the live samples: `labjacks`, `vwire` for a vibrating-wire device, `sdi12` for an SDI-12 device. |
| `rotate_secs` | integer | Length of an archive file's time window, in seconds. Files cover aligned windows, so 300 gives :00 to :05, :05 to :10, and so on. Changing it restarts the stream. |
| `sensor_settings` | object | What to record, below. |

Subjects take the structured form `avenars.<site>.<box>.<source>.live.chNN`
when `nats_subject` is `avenars` or any of `site_id`, `box_id` and `source_id`
is present. Older documents with none of them publish on
`<nats_subject>.<asset>.data.chNN`; see [NATS subjects](subjects.md).

## `sensor_settings`

| Field | Type | Meaning |
|---|---|---|
| `scans_per_read` | integer | Scans the streamer collects per read, and therefore samples per published message on each channel. Older documents call this `scan_rate`, which is still accepted. |
| `scan_rate_hz` | number | Scans per second, per channel. Older documents call this `sampling_rate`, which is still accepted. |
| `channels_enabled` | integer list | LabJack analog inputs to stream, by number (`AIN<n>`). Each becomes one subject and one archive folder. |
| `gains` | integer | Input gain for every enabled channel: 1, 10, 100 or 1000. The streamer sets the matching input range; see [Gain and scan rate](#gain-and-scan-rate). Any other value is read as 1. |
| `data_formats` | string list | Sensor type of each enabled channel, in the same order as `channels_enabled`: `voltage`, `geophone`, `strain`, `pressure`, `moisture` or `custom`. It decides which parameters the webapp's setup screen offers; values are converted by `calibrations` only. The streamer does not use it. Older documents may hold other labels, which the webapp treats like `custom`. |
| `measurement_units` | string list | Unit of each enabled channel after calibration, same order. A copy of the calibration's `unit` for older readers; the calibration's `unit` wins. |
| `channel_names` | object | Display name per channel, keyed by channel number as a string, for example `{ "8": "EPC1" }`. Optional; a channel without one is shown as `AIN<n>`. Used by the webapp only. |
| `labjack_on_off` | boolean | `false` stops streaming until it is set back to `true`. |
| `calibrations` | object | Conversion from volts to engineering units, keyed by channel number as a string. Optional. |
| `filters` | object | Noise filters for reading the data, keyed by channel number as a string. Optional; see [Filters](#filters). |

`scans_per_read` and `scan_rate_hz` together set how often messages are sent:
100 scans per read at 100 Hz is one message per channel per second. Aim for
about ten messages per channel per second or fewer; more messages mean more
overhead without more data.

## Gain and scan rate

On a T7 the streamer reads every input single-ended and maps `gains` to its input
range (`range_volts` in `rust-ljm/src/main.rs`). Other models (`input_setup` in
the same file): a T8's inputs are isolated and differential, and it takes the
smallest of its ranges that covers the T7 range (±11, ±1.2, ±0.15 or ±0.018 V),
with the stream resolution chosen from the scan rate (it streams 20 Hz or
more); a T4 has fixed ranges (AIN0-AIN3 ±10 V, AIN4-AIN11 0-2.5 V) and ignores
`gains`. The limits below are the T7's, which the webapp enforces. A smaller range resolves
smaller signals, and the T7 then needs longer to settle between channels, so the
fastest scan rate drops with the gain and the number of enabled channels. The
values are scans per second per channel at the default resolution index (T7
datasheet, table A.1.7; `src/lib/rate-limit.ts` in the webapp):

| `gains` | Input range | 1 channel | 2 channels | 4 channels | 8 channels |
|---|---|---|---|---|---|
| 1 | ±10 V | 100000 Hz | 50000 Hz | 25000 Hz | 12500 Hz |
| 10 | ±1 V | 100000 Hz | 4100 Hz | 1400 Hz | 585 Hz |
| 100 | ±0.1 V | 100000 Hz | 850 Hz | 315 Hz | 120 Hz |
| 1000 | ±0.01 V | 100000 Hz | not supported | not supported | not supported |

A channel count between two columns uses the next larger one (3 channels use the
4-channel limit); above 8 channels the 8-channel limit is scaled by
`8 / channels`. The webapp's setup screen refuses a `scan_rate_hz` above the
limit. The streamer does not check it: the LabJack rejects or lowers a rate it
cannot reach. Changing `gains` restarts the stream.

## Vibrating-wire devices

A document with `source_type` `vwire` describes a Campbell CR6 logger with
GRANITE VWIRE 305 modules, read by the `vwire` service instead of the streamer.
It holds the same fields, read this way:

| Field | Meaning |
|---|---|
| `sensor_settings.vwire.logger` | Host name or IP address of the CR6 (PakBus/TCP, port 6785). |
| `sensor_settings.vwire.modules` | CPI addresses (1 to 125) of the VWIRE 305 modules, in channel order. |
| `sensor_settings.vwire.sweeps` | Optional excitation sweep per gauge, keyed by channel number as a string: `[low, high]` in Hz, within 290 to 6000 and low below high. A gauge without one sweeps 290 to 6000 Hz. |
| `scan_rate_hz` | Gauge readings per second. The webapp offers 1, 10, 20, 50 and 100; the service takes any rate up to 100 Hz with a whole number of milliseconds per scan. |
| `channels_enabled` | Gauge `8m + k` is input `k + 1` of module `m` (`VW1` is channel 0). Channel `100 + g` is the thermistor of gauge `g` (`T1` is channel 100), read once a second. |
| `gains`, `scans_per_read` | Not used. |

Gauges are published in Hz and thermistors in °C; a calibration converts from
those as it does from volts. The webapp's strain gauge preset is the polynomial
`[−G·f0²/1000, 0, G/1000]`, which gives microstrain `G·(f² − f0²)/1000` for gauge
factor `G` and zero reading `f0`.

The service writes the CR6 program from these settings, uploads it as
`CPU:avena_<hash>.CR6` and runs it, so changing the rate, modules, sweeps or
enabled channels replaces the program (the logger pauses for a few seconds while
it compiles). It keeps the CR6 clock within 50 ms of the box's. The CR6 buffers
about two hours of records at 100 Hz, and after a restart the service publishes
what it missed.

## SDI-12 devices

A document with `source_type` `sdi12` describes SDI-12 sensors (METER TEROS 11
or 12 soil probes) on one bus, driven by an Arduino running the `sdi12-arduino`
sketch on the box's USB. The `sdi12` service reads them instead of the streamer.

| Field | Meaning |
|---|---|
| `sensor_settings.sdi12.port` | Serial device of the Arduino, best its `/dev/serial/by-id/...` path, which survives replugging. |
| `sensor_settings.sdi12.sensors` | SDI-12 address of each sensor (one letter or digit), in channel order. Sensors on one bus need different addresses. |
| `scan_rate_hz` | Readings per second, at most 1; a TEROS is normally read every minute (`0.016667`). The webapp shows it as an interval in seconds. Readings start on whole multiples of the interval. |
| `channels_enabled` | Channel `3s + k` is value `k` of sensor `s`: 0 the raw water content (counts), 1 the temperature (°C), 2 the bulk electrical conductivity (µS/cm, TEROS 12 only). |
| `gains`, `scans_per_read` | Not used. |

A sensor that does not answer is published as NaN for that reading; the
service restarts when none answers. METER's mineral-soil calibration for the
TEROS 11 and 12 is the linear calibration `a` 0.0003879, `b` −0.6956, giving
m³/m³.

## Calibrations

Each entry has a `type`, the formula's fields, an optional `unit` (the
calibrated value's unit, such as `kPa` or `µε`) and an optional `id`, a label
carried into exports. Older configurations name their calibrations with `id`;
new ones usually leave it out. The archiver stores `unit` with the calibration
in each Parquet file.

| `type` | Fields | Converts `v` to |
|---|---|---|
| `identity` | none | `v` |
| `linear` | `a`, `b`; optional `f0`, `damping` | `a * v + b` |
| `polynomial` | `coeffs` (list) | `coeffs[0] + coeffs[1] * v + coeffs[2] * v^2 + ...` |

A geophone's `linear` calibration can also carry `f0`, its natural frequency in
Hz, and `damping`, its damping ratio. They are kept with the calibration for a
later response correction and are not applied to the values.

The streamer publishes and the archiver stores raw volts. Calibration is
applied when the data is read: the webapp applies it for plots, and the
exporter writes both the raw and the calibrated value to every CSV row. The
archiver stores the calibration that was active in each Parquet file's
metadata, and starts a new file when it changes, so old files keep the
calibration they were recorded with.

## Filters

Each entry switches on noise filters for one channel. They are applied only where
the data is read: the live plot in the webapp and, when asked for, an extra
`filtered_value` column in exports (see [Export protocol](export-protocol.md)).
The streamer and the archiver ignore them, so the archive always keeps the raw
readings, and changing them restarts nothing. What each filter removes, and why,
is in [Noise on the I-69 sensor inputs](../noise.md).

| Field | Type | Meaning |
|---|---|---|
| `despike` | boolean | Strip narrow upward spikes: running minimum, then running maximum, over `ceil(2.5 ms × rate)` samples. Keeps pulses of about 5 ms and longer. Needs a rate above 400 Hz (two or more samples); ignored below. |
| `remove_10hz` | boolean | Subtract the 10 Hz square wave: a template of one 100 ms cycle, aligned on the sample count and learnt from the last 30 s. Needs `rate / 10` to be a whole number of samples, 4 or more; ignored otherwise. |
| `remove_11_9hz` | boolean | Subtract the 11.906 Hz square wave the same way, with a template in phase bins of its (fractional) period. Needs at least 4 samples per period. |
| `highpass_hz` | number | High-pass cutoff, Hz: 2nd-order Butterworth. Ignored at or above 0.45 × rate. |
| `lowpass_hz` | number | Low-pass cutoff, Hz: 2nd-order Butterworth. Ignored at or above 0.45 × rate. |

Every field is optional; a missing, `false`, `null` or non-positive value turns
that filter off, and a missing map (or channel) means no filtering. They run in
the order of the table. The spike and template stages work on the raw volts, where
the interference adds; the calibration is applied next, and the high-pass and
low-pass filters run on the calibrated values, so a high-passed pressure reading
is centred on 0 kPa rather than on the calibration's offset.

The live plot uses causal filters, which add no delay except the despike window
(`ceil(2.5 ms × rate) − 1` samples, 2 ms at 2 kHz). Exports use the same spike
and template stages and run the high-pass and low-pass filters forward and
backward (zero phase, doubling their order: −6 dB at the cutoff). A webapp from
before this field was added drops it when it saves the configuration.

## No calibration presets

Each channel's calibration lives only inside its box's configuration. Earlier
versions of the webapp also kept named presets under `calibration.<id>` keys in
the same bucket. The services never read them, the webapp no longer does either,
and they have been removed.

