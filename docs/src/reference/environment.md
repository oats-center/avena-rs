# Environment variables

The Rust services take their settings from environment variables. On an edge
node you never set these by hand: `render-edge-config.py` writes them from the
[box profile](profile.md) into `/etc/avena-rs/<service>.env.json`, and
`avena-service-run.sh` exports them before starting the binary. Relative paths
in `NATS_CREDS_FILE`, `OUTPUT_DIR` and `PARQUET_DIR` are resolved against the
folder holding `avena-service-run.sh`: `/usr/local/libexec/avena-rs` on an
installed box, `rust-ljm` when it is run from a checkout. The profiles use
absolute paths, so this rarely matters.

The tables list what each binary actually reads, with the default the code
uses when the variable is unset.

## Shared by all services

| Variable | Default | Meaning |
|---|---|---|
| `NATS_SERVERS` | `nats://127.0.0.1:4222` | Comma-separated URLs of the local NATS server. |
| `NATS_CREDS_FILE` | `apt.creds` | Credentials file for that connection. |
| `JS_DOMAIN` | default domain | The box's JetStream domain, e.g. `edge-i69-mu1`. Read by the streamer and the archiver; the exporter uses core NATS only. |

## streamer

| Variable | Default | Meaning |
|---|---|---|
| `CFG_BUCKET` | `avenabox` | Local key-value bucket holding the configuration. |
| `CFG_KEY` | `unknown-site.macbook.unknown-source.config` | Key of this box's configuration. Always set it. |
| `CENTRAL_NATS_SERVERS` | unset | Central NATS URLs to mirror the configuration from. Mirroring is off when neither this nor `CFG_NATS_SERVERS` is set. |
| `CFG_NATS_SERVERS` | unset | Fallback for `CENTRAL_NATS_SERVERS`. This is the one the renderer sets. |
| `CENTRAL_NATS_CREDS_FILE` | `NATS_CREDS_FILE` | Credentials for the central connection. |
| `CENTRAL_CFG_BUCKET` | `CFG_BUCKET` | Central bucket to mirror from. |
| `CENTRAL_CFG_KEY` | `CFG_KEY` | Central key to mirror from. |
| `CENTRAL_JS_DOMAIN` | `CFG_JS_DOMAIN` | JetStream domain on the central server, if any. |
| `STREAM_MAX_BYTES` | unlimited | Size limit of the JetStream stream, in bytes. When full, the oldest messages are discarded. |
| `LABJACK_IP` | none, required | IPv4 address of the LabJack: a T4, T7 or T8. |
| `LABJACK_IDENTIFIER` | unset | Used instead of `LABJACK_IP` only if it is an IPv4 address. |
| `LABJACK_SERIAL` | unset | Expected serial number. A device with a different serial is refused. `ANY` or a non-number turns the check off. |
| `LABJACK_NAME` | unset | Name used in log messages. |
| `STREAMER_MAX_LABJACK_FAILURES` | `5` | Consecutive failures after which the streamer exits and stays stopped. |
| `STREAMER_LABJACK_RETRY_DELAY_SECS` | `5` | Wait before retrying after a failure, in seconds. |
| `LJM_PATH` | unset | Path to `libLabJackM.so`, if it is not on the library path. |

The streamer takes its identity (site, box, source, channels, rates) from the
configuration document, not from the environment. The renderer also writes
`ASSET_NUMBER`, `SITE_ID`, `BOX_ID`, `SOURCE_TYPE`, `SOURCE_ID`, `OUTPUT_DIR`,
`EXPORTER_HTTP_URL`, `LABJACK_USB_ID` and `LABJACK_OPEN_ORDER` into
`streamer.env.json`; the streamer does not read them.

## archiver

| Variable | Default | Meaning |
|---|---|---|
| `PARQUET_DIR` | `parquet` | Root of the archive. |
| `CFG_BUCKET` | `avenabox` | Local key-value bucket holding the configuration. |
| `CFG_KEY` | `labjackd.config.macbook` | Key of the configuration to follow. Always set it. |
| `CENTRAL_NATS_SERVERS`, `CFG_NATS_SERVERS` and the other `CENTRAL_*` variables | as for the streamer | Optional configuration mirror, same behavior as the streamer. |
| `ARCHIVER_STATE_DIR` | `.archiver-state` under `PARQUET_DIR` | Where each channel's replay-guard checkpoint is kept. |
| `ARCHIVER_REPLAY_GUARD` | on | `off` (or `0`, `false`, `no`) turns off the guard that skips messages already archived when JetStream loses a consumer's progress. |

The renderer also writes `NATS_SUBJECT`, `SITE_ID`, `BOX_ID`, `SOURCE_TYPE` and
`SOURCE_ID` into `archiver.env.json`. The archiver does not read them; like the
streamer, it takes its channels and subjects from the configuration document.

## exporter

| Variable | Default | Meaning |
|---|---|---|
| `EXPORTER_MODE` | `worker` | `worker` answers requests over NATS. `direct` (or `local`) serves a WebSocket instead. |
| `EXPORTER_ADDR` | `0.0.0.0:9001` | Listen address in `direct` mode only. |
| `PARQUET_DIR` | `parquet` | Root of the archive to read. |
| `NATS_SUBJECT` | `avenars` | First token of the request subject. |
| `SITE_ID` | `unknown-site` | Site token of the request subject. |
| `EXPORT_BOX_ID` or `BOX_ID` | none, required in `worker` mode | Box token of the request subject. |
| `SOURCE_ID` | unset | Source token of the request subject. |
| `LABJACK_NAME` | unset | Source token when `SOURCE_ID` is unset. |
| `ASSET_NUMBER` | unset | Source token `asset<NNN>` when `SOURCE_ID` and `LABJACK_NAME` are unset; with none of the three the token is `unknown-source`. This is the same fallback the streamer and the webapp use. |
| `SOURCE_TYPE` | `labjack` | Read but currently not used in the subject. |
| `EXPORT_FLUSH_TIMEOUT_SECS` | `10` | How long to wait for the archiver to close its open files before an export of recent data (see [Archive flush](subjects.md#archive-flush)). `0` never asks. |

In `worker` mode the exporter subscribes to
`<NATS_SUBJECT>.<SITE_ID>.<BOX_ID>.<SOURCE_ID>.export.request`, so these values
must match the box's configuration exactly.

## camera

The live camera relay, `avena-camera-live` (see [Camera subjects](subjects.md#camera-subjects)).
Its unit reads `camera.env.json`, the detector's `/etc/avena-camera.env`, and
`/etc/avena-camera-live.env` when it exists (root only, mode 0600). Put
`CAMERA_SOURCE` in the last one when the live view should read a different
stream from the detector. On mu2 the detector reads the camera through neolink,
which delays the picture by 4 to 6 seconds, so the live view reads the camera's
own RTSP stream instead (about 1 second).

| Variable | Default | Meaning |
|---|---|---|
| `CAMERA_SOURCE` or `AVENA_CAMERA_SOURCE` | none, required | The camera's stream URL, such as `rtsp://<user>:<password>@192.168.1.10/h264Preview_01_sub`. Use the H.264 sub stream: browsers play it as it is. The login never appears in the log. |
| `CAMERA_FFMPEG` | `ffmpeg` | The ffmpeg program. |
| `NATS_SUBJECT` | `avenars` | First token of the camera subjects. |
| `SITE_ID`, `BOX_ID` | `unknown-site`, `unknown-box` | Site and box tokens of the camera subjects. |

## subscriber

`subscriber` is a diagnostic tool and reads its settings from the environment
as well; see [Command-line tools](tools.md#subscriber).
