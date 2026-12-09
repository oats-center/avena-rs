# Troubleshooting

Start with `/home/user/avena-status`. It usually points at the layer that is
broken. The sections below go from the bottom of the stack to the top.

## The local NATS server is down

`curl http://127.0.0.1:8222/varz` fails, and the Rust services are stopped
because they require it.

- `sudo journalctl -u nats-leaf -n 120 --no-pager` usually says why.
- `/home/user/nats` must exist and be writable.
- `/etc/containers/systemd/creds/leaf.creds` must exist.
- After fixing, `sudo systemctl restart nats-leaf`, then start the Rust
  services in order (see [Everyday tasks](tasks.md)).

## No leaf connection to central

`curl -s http://127.0.0.1:8222/leafz | jq .leafnodes` prints `0`. The box keeps
recording, but nothing reaches central and exports time out.

- Check that `nats1.oats` and `nats2.oats` resolve and that Tailscale is up.
- `nc -zv nats1.oats 7422` must connect.
- If it connects but the leaf does not come up, the leaf credentials are wrong
  or not authorized on central; the `nats-leaf` journal shows the rejection.

## The streamer is stopped

After five LabJack failures in a row the streamer exits on purpose and stays
stopped.

```bash
journalctl -u avena-streamer -n 120 --no-pager
ping -c 3 <labjack ip>
```

Common causes: the LabJack lost power or its network link, it came back on a
different address (it needs a DHCP reservation), or a different device was
connected and its serial does not match the profile (set the serial to `ANY`
to accept any T4, T7 or T8 at the address). Fix the cause, then
`sudo systemctl start avena-streamer`.

## The configuration does not update

A change made in the webapp should appear in the streamer log within a few
seconds.

- Compare the central and local copies with `nats kv get` (central without
  `--js-domain`, local with `--js-domain edge-<box>`).
- `nats --server nats://nats1.oats:4222 --creds rust-ljm/apt.creds rtt` must
  work from the box; the mirror uses a direct client connection.
- Search the streamer log for `central_kv_sync` errors.

## Live plots do not move

- On the command line, subscribe to the box's live subjects through central
  (see [The webapp](../setup/webapp.md)). If messages arrive there, the problem
  is in the browser: check the configuration key in the plot address.
- If nothing arrives centrally but the streamer is running, check the leaf
  connection.

## Exports fail or return nothing

- The exporter must be running: `systemctl status avena-exporter`.
- An empty result for a channel means there are no closed Parquet files in that
  range. The exporter asks the archiver to close its open files before an
  export of recent data; if the dialog says "Archived data ends at …" with "the
  archiver did not answer", check `systemctl status avena-archiver` and the
  exporter log for `flush request on … failed` (no responders means the
  archiver is down or older than flush support, or the service user may not
  publish on `*.archive.flush`).
- "No exporter is listening on …" (in the webapp) or an immediate
  no-responders error (from other NATS clients) means nothing is subscribed to
  the export subject: the exporter is down or the box is offline.

## Quarantined files appear

On startup the archiver renames any `part-NNNN.parquet.inprogress` file left by
a crash or power cut to
`part-NNNN.parquet.inprogress.unfinished.quarantined-<milliseconds>-<n>`. That
is expected after an unclean shutdown. The samples in it are not lost: their messages were never
acknowledged, so JetStream delivers them again once the consumer's `ack_wait`
has passed (about 18 minutes) and they are written into a new file. The
quarantined file can be deleted once the new file exists.

## The archiver writes old data again

JetStream stores each durable consumer's progress in
`/home/user/nats/jetstream/.../streams/<stream>/obs/<consumer>/o.dat`. The
server replaces that file without an fsync, so a power cut can leave it empty. The
consumer then comes back with no progress and, because the archiver's
consumers deliver the whole stream, every message still in the stream is
delivered again. A corrupt `o.dat` makes the server drop the consumer (log line
`Error adding consumer ... corrupt state file`), and the archiver creates it
again, also from the start of the stream.

The archiver protects against this with its checkpoints. After such a restart
its log shows, per channel:

```text
[logger] Consumer '...' ack floor 0 is behind the archiver checkpoint 812345 for ...: JetStream lost the consumer's progress. ...
[logger] Channel 08: skipped 812345 already-archived message(s), stream sequences 1..=812345
```

The skipped messages are acknowledged without writing, so no new files appear
for old windows. A checkpoint is ignored, with a log line, when the stream was
recreated or ends below the checkpoint; every message is then written as
before. Set `ARCHIVER_REPLAY_GUARD=off` in the archiver's environment to turn
the guard off, or `ARCHIVER_STATE_DIR` to keep the checkpoints elsewhere.
Copies written before the guard existed can be removed with
[`dedupe`](../reference/tools.md#dedupe). Setting `sync_interval: always` in
`nats-leaf.conf` would stop the loss itself, but it multiplied the SSD writes
by about 15 on the I-69 boxes, so the checkpoints are relied on instead.

## The readings themselves look wrong

The software records whatever voltage arrives at the LabJack input. Two
patterns seen in the field point at wiring or power rather than software:

- Several channels sitting at the same voltage, well outside the sensor's
  normal range, usually means the inputs are not connected to live sensors.
- A square wave at an exact frequency on the sensor inputs, but not on unused
  inputs or the LabJack's internal ground (`AIN15`), is entering through the
  sensor wiring or its power supply.

Measure at the LabJack terminals before changing any software. [Noise on the
I-69 sensor inputs](../noise.md) lists the patterns found on MU1 and MU2 and
which of them the per-channel filters can remove from plots and exports.
