# The webapp

The webapp runs in your browser and talks only to central NATS, over WebSocket.
It lists the LabJack configurations in the central `avenabox` bucket, edits
them, plots live channels, and downloads archived data as CSV. It never
connects to an edge node directly, so it works from anywhere on the Tailscale
network.

## Run it

You need Node.js 18 or newer and pnpm.

```bash
cd avena-rs/webapp
corepack enable        # provides pnpm, if it is not installed already
pnpm install
pnpm dev
```

Open the address Vite prints, normally <http://localhost:5173>.

## Connect

On the first page, enter the central WebSocket address and choose a
credentials file:

| Setting | Value |
|---|---|
| Server URL | `ws://nats1.oats:8080` |
| Credentials | a `.creds` file allowed to read and write the `avenabox` bucket and subscribe to the `avenars.>` subjects |

The address and credentials are kept in the tab's session storage until you
log out or close the tab, and are only used to connect to NATS. The address
that last connected is filled in on your next visit.

If connecting fails, one line under the Connect button says why:

| Message | What to check |
|---|---|
| Can't reach `<address>` | The address and port, that central NATS is running, and that you are on the Tailscale network. An unreachable host can take up to 20 seconds to report. |
| The server rejected these credentials | The `.creds` file belongs to another server or account, or the user was revoked. |
| These credentials have expired | Ask for a new `.creds` file. |
| Not a NATS credentials file | The file lacks the `NATS USER JWT` and `USER NKEY SEED` blocks; pick the `.creds` file itself. |
| This page is https, so the server must be wss:// | A page served over HTTPS cannot open a `ws://` address. Use the `wss://` address. |

Anything else shows the server's own message. The full error is in the
browser's console.

## Plot a box

The device list shows one card per configuration in `avenabox`. Each card
says whether data is arriving at central NATS right now:

| State | Meaning |
|---|---|
| Recording | A message arrived within the last 5 seconds. |
| No data | Recording is switched on in the configuration, but nothing arrived for 5 seconds: check the box and its link. |
| Stopped | Recording is switched off in the configuration (`labjack_on_off`). |

A card also draws the last 5 seconds of up to six channels, each with its
latest calibrated value and unit. To spare the link to the site, all cards
together receive at most 20000 samples per second (scan rate × channels). A
device that does not fit, for example six channels at 10 kHz, shows its state
only, from one message every 2 seconds.

Opening a card shows its live channels. Asset numbers are not guaranteed to be
unique between boxes, so the plot address carries the configuration key:

```text
/labjacks/plots/1001?key=i69.i69-mu1.i69-lj2.config
```

The plot page opens with two channels ticked; you can tick any of the others
(set `PUBLIC_MAX_PLOT_CHANNELS` to cap how many). It receives only the ones
you select, so selecting a channel again starts an empty plot. Each channel
says whether it shows raw volts or calibrated values and in which unit; a
calibrated channel also shows its latest raw reading in volts. The unit is the
one set with the channel's calibration in the configuration form; if a channel
says "unit not set", edit the configuration and choose it. A channel with noise
filters in its configuration is drawn filtered, with a FILTERED badge; its
Filtered / Raw switch shows the unfiltered values instead, without saving
anything.

The connection badge reads Connecting, Connected, Reconnecting or
Disconnected. When the connection drops, a banner says the page is
reconnecting, and the plots carry on by themselves afterwards with a gap for
the missing time. If a plot stays empty, check on the command line that samples
are arriving at central NATS:

```bash
nats --server nats://nats1.oats:4222 --creds apt.creds \
  sub 'avenars.i69.i69-mu1.i69-lj2.live.>' --count 3
```

## Change what a box records

The settings button on a card opens the setup screen, and "Add device" opens
it with a starter configuration; Delete is inside it. Saving writes the central
key. The box's
streamer mirrors the change within a moment and, if the channels, rates or
identity changed, restarts sampling with the new settings; the archiver starts
a new file when a channel's calibration changes.
The gain sets the input range (±10 V at gain 1 down to ±0.01 V at gain 1000)
and limits the scan rate; the screen shows the limit and refuses a rate above
it. Each channel has a name, a sensor type and one calibration with its unit
(for example kPa for pressure or µε for a strain gauge), filled in from the
sensor's parameters, such as a strain gauge's certificate factor, bridge
excitation and amplifier gain. Each channel
can also have noise filters (spike removal, 10 Hz and 11.9 Hz removal, high-
and low-pass); they change only what the plots and exports show, never the
archive. The [LabJack configuration reference](../reference/kv-config.md)
explains each field, and [Noise on the I-69 sensor inputs](../noise.md) what
the filters are for.

## Download data

Download on the plot page opens the export dialog, which starts with the
plotted channels and a recent time range.
Times are to the second in your browser's time zone, which the dialog names,
and the same range is shown in UTC underneath. If a channel has filters,
"Include filtered values" adds a `filtered_value` column to the CSV. In Chrome
and Edge you choose where to save before the export starts, and the file is
written as the data arrives; other browsers save it as a download at the end.
Cancel Download stops a running
export and saves nothing; the box may still send a few more chunks before it
notices, for up to about 30 seconds. The request goes through
central NATS to the exporter on that box, which reads its Parquet archive and
streams the rows back as CSV. Large ranges take a while: the edge node's
uplink is usually the limit.

The same request can be made from the command line, which is handy for
scripting and for checking the export path without a browser. See
[Command-line tools](../reference/tools.md).

For how the webapp is put together, and how to build and host it for others,
see [How the webapp works](../webapp/architecture.md) and [Developing and
deploying](../webapp/development.md).
