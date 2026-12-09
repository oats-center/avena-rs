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
| `avenars.i69.i69-mu1.i69-lj2.archive.flush` | exporter to archiver | [Flush requests](#archive-flush): close the open files before an export of recent data. Core NATS request/reply, not captured by JetStream |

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

## Camera subjects

A box with a camera runs `avena-camera-live` (the rust-ljm `camera` binary),
which relays it to the webapp over NATS. The camera belongs to the box, so
`camera` takes the source's place: for box `i69-mu1` the subjects are under
`avenars.i69.i69-mu1.camera.video`.

| Subject | Direction | Carries |
|---|---|---|
| `….camera.video.info` | viewer to box, request | Answers `{"running": true\|false}`. The webapp shows its camera button when this answers; it does not start the camera |
| `….camera.video.start` | viewer to box, request | Starts the relay, or keeps it running, for 15 s. The reply is several messages: the init segment (`Avena-Kind: init`, `Content-Type` with the codec), the fragments since the newest keyframe, and an end marker (`Avena-Kind: end` with `Avena-Seq`, or `Avena-Error`) |
| `….camera.video.keepalive` | viewer to box | Keeps the relay running for another 15 s. The webapp sends one every 5 s while the camera is shown |
| `….camera.video.frames` | box to viewers | One fragmented-MP4 fragment per frame, with `Avena-Seq` (counts up by one) and `Avena-Key: 1` on keyframes. After ffmpeg restarts, a new init segment (`Avena-Kind: init`) comes first |

A viewer subscribes to `frames` before it sends `start`, plays the start
reply, then the live fragments whose `Avena-Seq` is above the end marker's.
After a missing fragment it waits for the next keyframe. Nothing is published
while nobody watches, and JetStream captures none of it.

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

## Archive flush

The archiver writes the newest samples of each channel into an open file until
its window ends, and exports read only closed files. So before an export whose
end is newer than the closed files, the exporter sends a request on
`<root>.<site>.<box>.<source>.archive.flush` (the export subject with
`export.request` replaced by `archive.flush`; the archiver builds it from its
configuration, the exporter from its environment) and waits up to 10 s
(`EXPORT_FLUSH_TIMEOUT_SECS`) for the reply:

```json
{"asset": 1001, "channels": [8, 9], "untilNs": 1790000000000000000}
```

`channels` empty or missing means every configured channel; `untilNs` is the
time the export needs data up to (the range's end, or now if earlier). The
archiver closes each channel's open file exactly as a rotation does (footer,
fsync, rename to `part-NNNN.parquet`, ack), then replies:

```json
{"asset": 1001, "coveredUntilNs": 1790000000123000000,
 "coveredUntil": "2026-09-21T14:13:20.123+00:00",
 "channels": [{"channel": 8, "coveredUntilNs": 1790000000123000000, "outcome": "closed"},
              {"channel": 9, "coveredUntilNs": 1790000000098000000, "outcome": "young-file"}]}
```

`coveredUntilNs` is the newest sample time actually written to a closed file,
not the request time. `outcome` is `closed`, `young-file`, `no-open-file`,
`close-failed`, `no-writer` or `timeout`; a refused request (another asset,
bad JSON) has an `error` field instead. Rules:

- A writer first waits up to 5 s for a sample at or after `untilNs`, so
  samples still on their way through JetStream are included. It does not wait
  when no data has arrived for 60 s.
- An open file younger than 5 s is left open (`young-file`), so repeated
  exports cannot cut the archive into tiny files; the reply then reports the
  files closed before it.
- The next sample opens the next part of the same window, which closes at the
  window's end as usual. The rotation schedule is unchanged.
- Each writer has 8 s to answer; the exporter waits 10 s. On no responder or
  timeout the export goes ahead with what is on disk and says so.

Only the exporter sends this request, so the browser needs no permission on
it. The box's service user needs publish on `*.archive.flush` and `_INBOX.>`,
and subscribe on both.

