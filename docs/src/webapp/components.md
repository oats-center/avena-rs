# Components

The webapp's components live in `src/lib/components/`. None talks to NATS: the
pages load and save data, and the components display and edit it. That keeps the NATS
code in one place per page and makes the components easy to reason about.

## ScopePlot

`src/lib/components/ScopePlot.svelte` draws the plot of the plot page on one
`<canvas>`: every shown channel on one value axis (overlay), or one row per
channel under a shared time axis (stacked). The page subscribes to the
channels, applies the calibration, and passes the samples in.

The time axis is either live or a capture. Live shows the last `windowSec`
seconds with the newest sample of any trace at the right edge; that edge is
the sample's own time, not the browser clock, so a slow link does not leave a
blank strip. A capture shows the window around a trigger with 0 at the
trigger. Time ticks fall on round steps (1, 2 or 5 times a power of ten)
counted from 0; the first and last label carry the unit. The number of ticks
follows the width of the plot: ticks are taken away until the labels fit, the
end labels with their unit included, and on a narrow plot where only the two
ends would show they move closer, down to what the labels need. Each value
axis has a grid line and a label on round steps inside its range, more of
them the taller the row; the top label carries the channel's unit.

Drawing is batched to one redraw per animation frame. Each trace is cut to the
window by binary search and reduced to one minimum and one maximum per pixel
column. At 10 kHz a 30-second window holds 300,000 samples per channel for a
plot a thousand pixels wide, so drawing every sample would be slow, and
keeping the minimum and maximum (rather than averaging) means a one-sample
spike is still visible. The line breaks wherever a sample is missing or the
stream has a gap. With autoscale, the value axis fits the data in view with a
tenth of its span to spare above and below. For live data it widens at once
when the signal grows and narrows only when the signal needs less than 70 % of
it, so the scale does not move with every frame; a capture is fitted as it
is.

Moving the pointer over the plot draws a line through all rows and a dot on
each trace, and shows the time and each channel's value. In a trigger mode the
level is a dashed line on the source channel's axis with a tag at the right
edge, and the trigger position is a vertical line with a `T` tag. Both tags can
be dragged; the toolbar's number inputs show the same values and stay the way
to set them from the keyboard. The level tag is written with the axis's own
formatter, to the step it can be dragged by.

With `cursors` on, two vertical lines with handles `1` and `2` can be dragged
along the time axis. A line under the plot reads the time between them and
the frequency that time is the period of, such as `Δt 12.4 ms · 80.6 Hz`, and
for each trace the change in value from the left cursor to the right one. The
cursors keep their place on the axis, so on a capture they stay on the same
samples while live traces move under them.

| Prop | Type | Meaning |
|---|---|---|
| `series` | `PlotSeries[]` | The traces: channel, name, unit, colour variable (`--s0` to `--s7`), samples, and manual Y limits or `null` for autoscale. In overlay the first trace's limits apply. |
| `axis` | `PlotAxis` | `{ kind: 'live', windowSec }` or `{ kind: 'capture', triggerTime, preWindowSec, postWindowSec }` |
| `stacked` | `boolean` | One row per trace instead of one shared value axis |
| `trigger` | `{ channel, level, position } \| null` | Trigger marks to draw; `null` in Run. A `level` of `null` leaves out the level line |
| `cursors` | `boolean` | Show the two time cursors and their readout |
| `resetKey` | any | A change makes the live autoscale fit afresh |
| `onlevel` | `(level) => void` | Called while the level tag is dragged |
| `onposition` | `(percent) => void` | Called while the `T` tag is dragged, 0 to 95 |

It exports one function, `getDisplayedYRange(channel)`, which returns the Y
range last drawn for a channel; the page uses it to start manual limits from
what is on screen when Auto is turned off.

## Plot page components

Besides `ScopePlot`, the plot page uses two components.

- **`ExportDialog`** is the Download dialog. It keeps the form values itself
  and shows the state of the `ExportJob` it is given. Props: `config` (its
  enabled channels are offered, and the "Filtered values" box shows when any
  has filters), `channels` (ticked at first), `ranges` (what the plot shows
  and the window of the last capture, for the presets), `job` and the callback
  `onclose`. While downloading it shows a progress bar against the exporter's
  size estimate (indeterminate without one) and the bytes received. After a
  download that found no samples for some channels, or whose archive ended
  before the range did, it stays open and says so.
- **`CameraView`** plays the camera beside the plot: the box's camera over
  NATS (`nats`, with `playNatsCamera`) when the box's `camera` service answers,
  or the server's `/camera` (`src`, with `playLiveMp4`) when the server sets
  `PUBLIC_CAMERA=1`. It stays close to live: more than 0.4 s behind it plays at
  1.15× until caught up, and more than 1.5 s behind it jumps.

## DeviceSetup

`src/lib/components/DeviceSetup.svelte` is the full-page screen for adding or
editing one [device configuration](../reference/kv-config.md). It edits a
copy of the document and hands the result to `onSave`; the device list page
writes it to the `avenabox` bucket. When adding, the page builds the key from
`site_id`, `box_id` and `source_id`; when editing, it keeps the existing key.
An empty source falls back to the LabJack name and then to `asset<NNN>`, the
same order the live and export subjects use.

From top to bottom the screen has:

- the header: back, the device name, the Recording switch (`labjack_on_off`),
  Discard and Save;
- three tiles: the scan rate with the fastest rate the LabJack T7 can stream,
  the gain (1, 10, 100 or 1000) with its input range, and the estimated archive
  size per day;
- the channel table, one row per input: on/off, name, sensor type and output
  unit. Expanding a row shows that sensor's parameters and its noise filters;
- Advanced: asset number, site, box, source, subject root and stream,
  `rotate_secs`, scans per read, max channels, and Delete device.

Saving validates the whole form first (`validateConfig()` in
`src/lib/labjack-config.ts`) and shows each message next to its field; a name
or asset number already used by another configuration is flagged as you type.
Escape, back or Discard closes the screen without saving; if anything was
changed, it asks first.

| Prop | Type | Meaning |
|---|---|---|
| `config` | `LabJackConfig` | The document to edit, or defaults for a new one. Copied once when the screen opens. |
| `isAddingNew` | `boolean` | Adding a new device: Advanced starts open and the save button reads "Add device" |
| `others` | `LabJackConfig[]` | Every other loaded configuration (not the one being edited), for the duplicate checks |
| `saveError` | `string` | Why the last save failed, shown at the top. Default `""` |
| `onSave` | `(config) => void` | Called with the edited document once it validates |
| `onClose` | `() => void` | Called to close the screen |
| `onDelete` | `() => void` | Called by Delete device. Optional; without it the button is absent |

### Rate and gain

`src/lib/rate-limit.ts` holds the T7's stream limits at the default resolution
index (datasheet table A.1.7), in scans per second per channel:

| Gain | Range | 1 channel | 2 | 4 | 8 |
|---|---|---|---|---|---|
| 1 | ±10 V | 100000 | 50000 | 25000 | 12500 |
| 10 | ±1 V | 100000 | 4100 | 1400 | 585 |
| 100 | ±0.1 V | 100000 | 850 | 315 | 120 |
| 1000 | ±0.01 V | 100000 | not supported | not supported | not supported |

`maxScanRate(gain, channels)` uses the next larger listed count for the counts
in between (three channels use the four-channel limit) and scales the
eight-channel limit by `8 / n` above eight. The screen shows the limit under
the rate, disables a gain that cannot stream the enabled channels, and
`validateConfig()` refuses a rate above the limit. A stored gain that is not
one of the four is shown as 1 and rewritten only when you save.

The storage tile is `rate × channels × 0.84 bytes × 86400 s`; 0.84 bytes per
sample was measured on this system's archive.

### Sensor types

Each channel has a sensor type (stored in `data_formats`), a name (stored in
`sensor_settings.channel_names`, keyed by channel number, and left out when no
channel has one) and exactly one calibration. The sensor type decides which
parameters the expanded row shows; the parameters are the calibration, so
nothing else is stored. Choosing a type gives the channel that type's starting
setup (`withSensorType()` in `src/lib/sensor-presets.ts`).

| Type | `data_formats` | Parameters | Stored calibration |
|---|---|---|---|
| Voltage | `voltage` | none | identity, V |
| Geophone | `geophone` | sensitivity in V/(m/s) (28.4), natural frequency in Hz (10), damping (0.7) | linear, `a = 1000 / sensitivity`, mm/s, plus `f0` and `damping` |
| Strain gauge | `strain` | slope and offset, or the bridge helper | linear, µε |
| Earth pressure cell | `pressure` | slope in kPa/V and offset in kPa | linear, kPa |
| Soil moisture | `moisture` | linear slope and offset, or polynomial coefficients | linear or polynomial, % VWC |
| Custom | `custom` | linear or polynomial, and the unit | as entered |

A new geophone channel also gets a 1 Hz high-pass filter. The natural
frequency and damping are stored for a later response correction and do not
change the values today. A configuration written before the type was stored
keeps its type; a calibrated channel still typed `voltage` gets the type that
matches its unit, or Custom. Older types that are no longer offered
(`temperature`, `current`, `resistance`) are kept and edited like Custom.

"Apply to all …" copies the expanded row's calibration and filters to every
channel of the same sensor type.

For a strain gauge the **bridge helper** takes the gauge's calibration factor
from its certificate (µε per mV/V, for example 481.26 for SG194 or 705.47 for
SG159), the bridge excitation in volts, the amplifier gain (may be negative)
and, optionally, the raw reading at rest, and computes

```text
µε = factor × 1000 × (raw − zero) / (excitation × gain)
a  = factor × 1000 / (excitation × gain)
b  = −a × zero
```

What is stored is a plain linear calibration with unit µε; the helper's inputs
are not saved.

