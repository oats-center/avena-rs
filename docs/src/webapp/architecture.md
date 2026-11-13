# How the webapp works

The webapp is three pages, an error page and six components. Every page talks
to central NATS directly from the browser; there is no application server in
between.

[![Webapp pages and their NATS traffic](../figures/webapp-flow.svg)](../figures/webapp-flow.svg)

## Connecting

The connect page (`/`) takes the central WebSocket address and a `.creds` file.
It opens the session's connection and stores the address and the file's text
in the tab's `sessionStorage` as `serverName` and `credentialsContent`. The
list and plot pages then reuse that one connection (`sharedConnection()` in
`src/lib/config-store.ts`) instead of connecting again; a page only
unsubscribes when you leave it. After a page reload the connection is opened
again from the two stored values. Once connected, the client keeps trying to
reconnect for as long as the tab is open. Logout closes the connection.

The address that last connected is also kept in the browser's `localStorage`
(`avena.server`) and filled in on the next visit. The credentials are never
stored there. A tab that is already logged in skips the connect page and goes
straight to the device list.

The credentials file is read when you press Connect, not when you pick it, so a
file chosen while the page is still loading is not lost. Pressing Enter or
clicking Connect again while a connection attempt is running does nothing.

`connect()` in `src/lib/nats.svelte.ts` accepts a bare host name as well as a
full URL. It builds the `ws://` and `wss://` variants and tries them in order,
and resolves to `null` rather than throwing when none of them works, so the
pages show an error message instead of crashing.

## The LabJack list

`/labjacks` lists every key in the `avenabox` bucket that matches
`*.*.*.config` and shows one card per configuration. All bucket access goes
through `configStore` in `src/lib/config-store.ts`, which reads every
configuration with a single consumer, chooses the key a configuration is saved
under, and keeps a copy of what it read in memory. Configurations are read
through `normalizeLabJackConfig()` in `src/lib/labjack-config.ts`, which fills
in missing fields and accepts older field names.

If you have not logged in, the page shows only a link to the connect page.
A card shows the name, the scan rate, the channel count, the input range of
the gain, and one line per sensor type with its channel names and unit.
Recording or Stopped on a card is the configuration's `labjack_on_off`
setting. It says whether the box has been told to stream, not whether the box
is actually running. Clicking a card opens its live plots.

The settings button on a card, or the "Add device" tile, opens
[`DeviceSetup`](components.md#devicesetup) in place of the list. It edits a copy
and returns it. The page writes the result to
`<site>.<box>.<source>.config`. From there the edge node's streamer picks the
change up within seconds (see [LabJack configuration](../reference/kv-config.md)).
Writes and deletes use the shared connection. Closing the
screen with unsaved changes asks first. Delete device sits at the bottom of the
setup screen's Advanced section and asks for confirmation.

Earlier versions also kept named calibration presets under `calibration.*` in
the same bucket. The webapp no longer reads or writes those keys, and the edge
node never did: each channel's calibration lives only in its configuration.

## Live plots

The plot page is `/labjacks/plots/<asset_number>?key=<kv key>`. The key names
the configuration to plot. Asset numbers are not unique across boxes, so the
key is what makes the page unambiguous. The page reads that one key, and only
if it is missing or belongs to another asset number does it read every
`*.*.*.config` key and take the first configuration with that asset number.
When you come from the list page, the configuration is already in memory: the
page subscribes from that copy at once and checks it against the bucket
meanwhile, starting over only if the stored configuration differs.

You choose up to two channels to plot, and the page subscribes to the live
subjects of those channels only, with plain NATS subscriptions. Subscriptions
follow the selection: deselecting a channel unsubscribes it and drops what it
had, and selecting it again starts an empty plot that fills from that moment.
Messages arrive as FlatBuffer `Scan`s (see [Data
formats](../reference/data-formats.md#live-messages)). Every message is queued
in arrival order until the page next gets to it. The queue is bounded at 5,000
messages per channel; it only fills if the page cannot keep up for a long
time. Then the oldest messages are dropped and the plot shows a gap where they
were.

Decoding runs on the browser's animation frames. Each frame the channels take
turns, 50 messages at a time, for up to 8 ms; every channel gets at least one
turn, and whatever does not fit stays queued, in order, for the next frame. The
decoded buffers are copied into the page's state, and so redrawn, at most
about 30 times a second (less often for a very long window at a high rate). A browser runs no animation frames in a background
tab, so there a 1 s timer does the decoding instead, and the plot catches up
when you come back.

Each sample gets its time from the `Scan` (first sample time plus its index
times the interval), and the channel's calibration is applied. Missing samples,
and missing time between messages, become gaps in the line rather than being
joined across; repeated or late messages are skipped; and if the timeline jumps
backward (a clock step or a new sampling run) the buffer starts again. The code
for all of this is in `src/lib/plot/`, with unit tests.

The page keeps one state object per channel (`ChannelView` in
`src/lib/plot/channel-view.svelte.ts`): the live buffer, the snapshot the plot
draws, the latest value, and the channel's manual Y limits. What the channels
share lives in `Scope` (`src/lib/plot/scope.svelte.ts`): the mode, the time
window, the trigger and the capture. `LiveFeed` in
`src/lib/plot/live-feed.svelte.ts` owns the subscriptions, the message queue,
decoding and the connection state; `ExportJob` in
`src/lib/plot/export-job.svelte.ts` runs an export. The page itself loads the
configuration, keeps the channel selection and wires these to `ScopePlot` and
`ExportDialog`.

Decoding has one quirk worth knowing. The browser can hand over a message as a
slice of a larger buffer that does not start on an 8-byte boundary, and the
generated FlatBuffers code cannot create a `Float64Array` view on it.
`FlatBufferParser` copies such a slice to a fresh buffer and reads the values
one at a time, so a missing value comes through as a gap.

### Units and calibration

Each channel's calibration carries the unit it converts to, for example
`{"type":"linear","a":2.0,"b":-1.0,"unit":"kPa"}`. The unit is worked out by
`resolveCalibrationUnit()` in `src/lib/calibration.ts` and shown with every
value: the latest value in the channel rail, the top label of the value axis,
the trigger level, the Y limits and the tiles under the plot. A channel
without a calibration (identity) is in volts.

A configuration saved before calibrations had units has no `unit` in the
calibration. The page then uses the channel's `measurement_units` entry, unless
it is V, which was the value filled in when nobody chose a unit; such a channel
is labelled V until the unit is set in the configuration.

### Noise filters

A channel with `filters` in its configuration (see
[LabJack configuration](../reference/kv-config.md#filters)) is filtered on the
way into its buffer by `src/lib/plot/live-filter.ts`: spikes and the 10 Hz and
11.9 Hz square waves are removed from the raw volts, the calibration is applied,
then the causal high-pass and low-pass filters run. Each point keeps both
values; a Filtered / Raw switch under the plot, shown when a plotted channel
has filters, chooses for all channels which one is drawn and triggered on,
without saving anything. The despike window holds back the newest
`ceil(2.5 ms × rate) − 1` samples (2 ms at 2 kHz), so the trace ends that much
before the newest sample; every sample is still drawn once, in order. The
filters add about 0.3 µs of work per sample. Filters that cannot run at the
channel's rate are left out.

### Status and connection

The header shows the NATS connection's own status as one word: Connecting,
Live, Reconnecting or Offline. While the client is reconnecting the plot
carries on by itself once it is back, and the missing time shows as a gap. If
the connection closes for good, a Reconnect button appears beside the word.

When the page cannot load at all, the error message comes with the button that
can help: Retry for a failed connection or a missing configuration, and Log in
when there are no saved credentials. An asset number in the address that is not
a number gets the app's "not found" page, with a link back to the LabJack list.
Back returns to the device list.

### Layout

The header has the device name, the scan rate and input range (gain 1, 10, 100
or 1000 gives ±10, ±1, ±0.1 or ±0.01 V), the connection state, the camera
button when the server relays a camera, and Download. A rail lists every
enabled channel with a tick box, its colour, its name and, while ticked, its
latest value. The rest is one toolbar, one plot and a tile per shown channel.
On a narrow screen the rail sits above the plot and the toolbar wraps.

Under the plot, Overlay draws all shown channels on one value axis and Stacked
gives each its own row under a shared time axis; channels with different units
are always stacked. "Y scale" opens the Y limits: Auto fits the axis to the
data, and unticking it starts Min and Max from the range on screen. In overlay
one pair of limits applies to all channels, stacked has one per channel. An
invalid limit (Min not below Max, or not a number) is put back.

### Shared acquisition

Mode, time window and trigger are one setting for the screen, held by `Scope`.

- **Run** plots continuously. Each tile shows the minimum and maximum of the
  window.
- **Normal** and **Single** watch one channel, the trigger source, for its
  calibrated value to cross a level on a rising or falling edge. When it does
  at time `t0`, the window `[t0 − pre, t0 + post]` is cut out of every shown
  channel, so all traces share a time axis with 0 at the trigger. Normal looks
  for the next crossing once the window has passed; Single keeps its capture
  until you press Arm. Each tile shows the peak (largest absolute value) of
  the capture.

The time window is 0.1 s, 1 s, 5 s or 30 s. It is the width of the live plot
and of a capture; the trigger position says what share of it lies before the
trigger. Each channel's buffer keeps 1.25 windows (at least 2,000 samples)
plus headroom, capped at 400,000 samples per channel, about 250 MB for six
channels. That covers 30 s up to 10.6 kHz; a window that does not fit at the
configured rate is disabled.

The trigger is the same detector as before (`src/lib/plot/trigger.ts`): a
hysteresis band of 1 % of the source's Y range, no new trigger inside a
capture window, and gaps or a restarted timeline never count as a crossing. A
timeline restart discards a capture that was still filling and arms again.
Changing the level, edge, position or window leaves a capture on screen as it
is. Going from Normal to Single arms from scratch.

Channels arrive in separate messages, so when the source fires the others may
not have the end of the window yet. The status reads Collecting until every
shown channel has reached the window end, or for one second after the source
finished, when the channels still missing are shown with what they have. A
channel ticked after a capture shows what its buffer holds for that window.
If the source channel is unticked, the first shown channel becomes the source;
a finished capture stays on screen.

The toolbar shows one status in the trigger modes: Waiting, Collecting,
Triggered with the trigger time (Normal) or Held with it (Single). The level
and position are also lines on the plot, and their tags can be dragged.

Keyboard: R, N and S choose Run, Normal and Single, A arms in Single, and the
digits 1 to 9 tick or untick the channel at that place in the rail. Keys are
ignored while typing in a field. Drawing is done by `ScopePlot` (see
[Components](components.md)).

## Exports

The Download dialog on the plot page opens with the shown channels ticked and
the range the plot shows: the capture on screen, else the time window ending
at the newest sample. Presets fill in that range again ("On screen"), the
window of the last trigger capture, or the last 5 minutes or hour. Times are to
the second, in the browser's time zone, named beside the fields. The archive
can be exported only up to its last closed file (`rotate_secs`, starting at
multiples of it since the Unix epoch), so when the range ends in the file
still being written, the dialog says when that data appears. It builds an
export request and hands it to
`downloadExportViaNats()` in `src/lib/exporter.ts`, which implements the client
side of the [export protocol](../reference/export-protocol.md). It publishes the
request with a reply inbox and an ack subject, acknowledges every chunk as it
arrives, and finishes when the `complete` frame arrives. If no exporter is
listening (the box is offline), the NATS server says so straight away and the
export fails with "No exporter is listening on …". If no message arrives for
ten minutes, it gives up.

When any channel has filters in the configuration, the dialog offers "Filtered
values", ticked to begin with. Ticked, the request carries the
configuration's `filters`, and when an exported channel has any, the CSV gets a
`filtered_value` column, computed on the box with zero-phase filters (see
[Filtered values](../reference/export-protocol.md#filtered-values)). Raw and
calibrated values are exported either way.

Each export runs on a NATS connection of its own, opened with the saved
credentials when you press Download .csv and closed when the export completes,
fails or is cancelled. Reloading the configuration, Retry, Reconnect or a lost
live connection therefore do not cut a running export, and the dialog stays
open through them. Leaving the page cancels the export.

Where the browser has a save dialog (Chrome, Edge and other Chromium browsers),
Download .csv first asks where to save the file, offering the LabJack's name
(or the exporter's default name), and then writes each chunk to that file as it
arrives, before acknowledging it: the page passes the file write as the `onChunk`
hook of `downloadExportViaNats`, which awaits it before each ack and keeps no
other copy of the export, so a slow disk slows the exporter down instead of
filling memory. Closing the save dialog without choosing a file starts no export.
Firefox and Safari have no such dialog; there the chunks are collected (folded
into Blob parts every 8 MiB) and saved as a normal download when the export
completes.

Cancel stops a running export: the page stops reading and
acknowledging chunks, releases the reply subscription, closes the export's
connection and saves nothing. A partly written file is discarded; if you chose
to replace an existing file, that file is left as it was. The
webapp also sends a `cancel` message on the export's ack subject, and the edge
exporter stops before its next chunk. An older exporter that doesn't know the
message stops when its acknowledgements time out, after up to eight more chunks
and about 30 s.

## Current limitations

These are known and worth fixing, but none of them affects recorded data:

- **A plot can show gaps after a long stall.** If the page falls more than
  5,000 messages behind on a channel, the oldest are dropped and counted, and
  the plot shows a gap. A channel that is not selected is not received at all,
  so selecting it again starts an empty plot. The archive and exports have
  every sample.
- **Firefox and Safari keep the whole export until it finishes.** Without a
  save dialog, the chunks are folded into Blob parts every 8 MiB and kept in
  the browser's Blob storage until the export completes, then saved. Little
  sits in JavaScript memory, but split very long ranges into several downloads
  there.
- **The credentials sit in `sessionStorage` as plain text** for as long as the
  tab is open. Log out or close the tab on shared machines.
