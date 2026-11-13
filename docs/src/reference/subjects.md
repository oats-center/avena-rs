# NATS subjects

All traffic for a LabJack source lives under one prefix built from its
identity:

```text
<root>.<site_id>.<box_id>.<source_id>.<purpose>...
```

The root is `avenars`. Every token is lowercased, spaces, `.` and `/` are
turned into `-`, and anything other than letters, digits, `-` and `_` is
dropped, so a name can never add a level to the subject or introduce a
wildcard. For site `i69`, box `i69-mu1` and LabJack `i69-lj2`:

| Subject | Direction | Carries |
|---|---|---|
| `avenars.i69.i69-mu1.i69-lj2.live.ch11` | streamer to everyone | Samples from channel 11 (`AIN11`), one [FlatBuffer message](data-formats.md#live-messages) per read |
| `avenars.i69.i69-mu1.i69-lj2.live.*` | | The wildcard captured by the edge node's JetStream stream `labjacks` |
| `avenars.i69.i69-mu1.i69-lj2.view.ch11` | streamer to live plots | A [decimated copy](#view-subjects) of channel 11, only when the scan rate is above 2000 Hz. Not archived |
| `avenars.i69.i69-mu1.i69-lj2.export.request` | client to exporter | [Export requests](export-protocol.md) |
| a client inbox, e.g. `_INBOX.…` | exporter to client | Export replies |

Channel numbers are zero-padded to two digits: channel 3 is `ch03`.

Live subjects are plain NATS subjects, forwarded to central NATS over the leaf
connection, so anyone with access can subscribe centrally:

```bash
nats --server nats://nats1.oats:4222 --creds apt.creds \
  sub 'avenars.i69.i69-mu1.i69-lj2.live.>'
```

## View subjects

Six channels at 10 kHz are about 500 kB/s on the live subjects, which is more
than a box's uplink can carry, so a plot fed from them falls ever further
behind. When the actual scan rate is above 2000 Hz the streamer therefore also
publishes a thinned copy of every channel for live plots, on the live subject
with `live` replaced by `view`:

```text
avenars.i69.i69-mu1.i69-lj2.live.ch11   full rate, archived
avenars.i69.i69-mu1.i69-lj2.view.ch11   at most 2000 Hz, for looking at
```

The rules:

- The decimation factor is `D = ceil(rate / 2000)`: 10 kHz gives 1/5
  (2000 Hz), 5 kHz gives 1/3 (1666.7 Hz), 4 kHz and 2.5 kHz give 1/2.
- At 2000 Hz or below nothing is published on view subjects. Plot the live
  subject instead.
- View messages are plain NATS messages. The JetStream stream captures only
  `…live.*`, so view data is never stored, archived or exported. Parquet files
  and exports always hold the full-rate samples. A view message that cannot be
  published is dropped; the live message is not affected.
- The message format, the low-pass filter and the timestamps are described
  under [View messages](data-formats.md#view-messages).

## Configuration keys

Configuration is not published on a subject you subscribe to. It lives in the
key-value bucket `avenabox` under `<site_id>.<box_id>.<source_id>.config`. Use
`nats kv get` and `nats kv put` rather than the bucket's internal `$KV.…`
subjects.

## Missing identity fields

If a configuration has a structured root but lacks a field, the tokens fall
back to `unknown-site` and `unknown-box`. The source token falls back to the
LabJack name and then to `asset<NNN>`, the same way for live channel subjects,
the stream wildcard, the export subject and the configuration key. An empty
string counts as missing. `unknown-source` is used only when there is no asset
number either. Setting `site_id`, `box_id` and `source_id` explicitly is still
the clearest choice.

## Legacy subjects

Configurations from before the structured layout, with a root other than
`avenars` and no identity fields, publish on
`<root>.<asset>.data.<chNN>`, for example `avenabox.1456.data.ch11`, with the
asset number padded to three digits. Their view subject is
`<root>.<asset>.view.<chNN>`. They are still read correctly. New
configurations should use the structured layout; it identifies the box without
a separate lookup, and asset numbers are not unique across boxes.

## Why one prefix per source

Putting site, box and source in the subject lets NATS permissions and
subscriptions work at any level: `avenars.i69.>` is a whole site,
`avenars.i69.i69-mu1.>` one box. It also lets central NATS route an export
request to exactly one edge node without any lookup, because only that node's
exporter subscribes to its request subject.
