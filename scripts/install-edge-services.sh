#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILE=""
START_SERVICES=false

usage() {
  cat <<'EOF'
Usage: ./scripts/install-edge-services.sh --profile <profile.json> [--start]

Builds the Rust binaries, renders the selected edge profile, and installs
persistent systemd services plus their runtime environment under /etc/avena-rs.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      PROFILE="${2:-}"
      shift 2
      ;;
    --start)
      START_SERVICES=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$PROFILE" ]]; then
  usage >&2
  exit 2
fi

if [[ "$PROFILE" != /* ]]; then
  PROFILE="$REPO_ROOT/$PROFILE"
fi

if [[ ! -s "$PROFILE" ]]; then
  echo "Profile does not exist: $PROFILE" >&2
  exit 1
fi

BOX_ID="$(jq -er '.box_id' "$PROFILE")"
# The services run as the profile's service_user, by default the owner of this
# checkout, with their working directory in this checkout.
SERVICE_USER="$(jq -r '.service_user // empty' "$PROFILE")"
SERVICE_USER="${SERVICE_USER:-$(stat -c '%U' "$REPO_ROOT")}"
SERVICE_GROUP="$(id -gn "$SERVICE_USER")"

# Installs a unit from shared/systemd with this box's user and checkout.
install_unit() {
  sed -e "s|^User=user$|User=$SERVICE_USER|" \
      -e "s|^Group=user$|Group=$SERVICE_GROUP|" \
      -e "s|^WorkingDirectory=/home/user/avena-rs/|WorkingDirectory=$REPO_ROOT/|" \
      "$REPO_ROOT/shared/systemd/$1" | sudo tee "/etc/systemd/system/$1" >/dev/null
  sudo chmod 0644 "/etc/systemd/system/$1"
}
BUNDLE_REL="target/edge-config/$BOX_ID"
BUNDLE="$REPO_ROOT/$BUNDLE_REL"

cd "$REPO_ROOT"
./shared/render-edge-config.py \
  --config "$PROFILE" \
  --output-dir "$BUNDLE_REL"

cargo build --manifest-path rust-ljm/Cargo.toml --release \
  --bin streamer --bin archiver --bin exporter --bin camera --bin vwire --bin sdi12

sudo install -d -m 0755 /etc/avena-rs
sudo install -d -m 0755 /usr/local/libexec/avena-rs
sudo install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0755 /var/lib/avena-rs/metrics
sudo install -m 0644 "$PROFILE" /etc/avena-rs/profile.json
sudo install -m 0644 "$BUNDLE/streamer.env.json" /etc/avena-rs/streamer.env.json
sudo install -m 0644 "$BUNDLE/archiver.env.json" /etc/avena-rs/archiver.env.json
sudo install -m 0644 "$BUNDLE/exporter.env.json" /etc/avena-rs/exporter.env.json
sudo install -m 0644 "$BUNDLE/camera.env.json" /etc/avena-rs/camera.env.json
sudo install -o root -g "$SERVICE_GROUP" -m 0640 \
  "$REPO_ROOT/rust-ljm/apt.creds" /etc/avena-rs/apt.creds
sudo install -m 0755 \
  "$REPO_ROOT/rust-ljm/avena-service-run.sh" \
  /usr/local/libexec/avena-rs/avena-service-run.sh
sudo install -m 0755 \
  "$REPO_ROOT/scripts/write-edge-health-metrics.sh" \
  /usr/local/libexec/avena-rs/write-edge-health-metrics.sh
sudo install -m 0755 \
  "$REPO_ROOT/scripts/wait-for-local-nats.sh" \
  /usr/local/libexec/avena-rs/wait-for-local-nats
for binary in streamer archiver exporter camera vwire sdi12; do
  sudo install -m 0755 \
    "$REPO_ROOT/rust-ljm/target/release/$binary" \
    "/usr/local/libexec/avena-rs/$binary"
done

for unit in avena-streamer avena-archiver avena-exporter; do
  install_unit "$unit.service"
  # Wait for local JetStream before starting (see scripts/wait-for-local-nats.sh).
  sudo install -d -m 0755 "/etc/systemd/system/$unit.service.d"
  sudo install -m 0644 \
    "$REPO_ROOT/shared/systemd/10-nats-ready.conf" \
    "/etc/systemd/system/$unit.service.d/10-nats-ready.conf"
done
install_unit avena-health-metrics.service
sudo install -m 0644 \
  "$REPO_ROOT/shared/systemd/avena-health-metrics.timer" \
  /etc/systemd/system/avena-health-metrics.timer
sudo install -m 0644 "$BUNDLE/config.alloy" \
  /etc/containers/systemd/config.alloy
sudo install -m 0644 "$BUNDLE/alloy.container" \
  /etc/containers/systemd/alloy.container
sudo install -m 0644 "$REPO_ROOT/shared/alloy.volume" \
  /etc/containers/systemd/alloy.volume

# The live camera relay, on boxes with a camera: its URL is in the camera
# detector's /etc/avena-camera.env or in /etc/avena-camera-live.env.
HAS_CAMERA=false
if sudo test -s /etc/avena-camera.env || sudo test -s /etc/avena-camera-live.env; then
  HAS_CAMERA=true
  install_unit avena-camera-live.service
  sudo install -d -m 0755 /etc/systemd/system/avena-camera-live.service.d
  sudo install -m 0644 \
    "$REPO_ROOT/shared/systemd/10-nats-ready.conf" \
    /etc/systemd/system/avena-camera-live.service.d/10-nats-ready.conf
fi

# Extra devices (profile `extra_sources`): a reader, an archiver and an exporter
# each, as instances `<binary>.<source id>` of avena-source@.service.
EXTRA_UNITS=()
while read -r kind sid; do
  [[ -n "$sid" ]] || continue
  for binary in "$kind" archiver exporter; do
    sudo install -m 0644 "$BUNDLE/$binary.$sid.env.json" "/etc/avena-rs/$binary.$sid.env.json"
    EXTRA_UNITS+=("avena-source@$binary.$sid.service")
  done
done < <(jq -r '.extra_sources[]? | "\(.type) \(.id)"' "$PROFILE")
if [[ ${#EXTRA_UNITS[@]} -gt 0 ]]; then
  install_unit avena-source@.service
  sudo install -d -m 0755 /etc/systemd/system/avena-source@.service.d
  sudo install -m 0644 \
    "$REPO_ROOT/shared/systemd/10-nats-ready.conf" \
    /etc/systemd/system/avena-source@.service.d/10-nats-ready.conf
fi

sudo systemctl daemon-reload
# Holds time-sync.target until chrony has synced (see the reader units).
sudo systemctl enable chrony-wait.service
sudo systemctl enable avena-streamer avena-archiver avena-exporter
if [[ ${#EXTRA_UNITS[@]} -gt 0 ]]; then
  sudo systemctl enable "${EXTRA_UNITS[@]}"
fi
if [[ "$HAS_CAMERA" == true ]]; then
  sudo systemctl enable avena-camera-live
fi
sudo systemctl enable --now avena-health-metrics.timer

if [[ "$START_SERVICES" == true ]]; then
  sudo systemctl restart avena-streamer
  sudo systemctl restart avena-archiver avena-exporter
  sudo systemctl restart alloy
  if [[ ${#EXTRA_UNITS[@]} -gt 0 ]]; then
    sudo systemctl restart "${EXTRA_UNITS[@]}"
  fi
  if [[ "$HAS_CAMERA" == true ]]; then
    sudo systemctl restart avena-camera-live
  fi
fi

echo "Installed persistent Avena services for $BOX_ID."
if [[ "$START_SERVICES" == false ]]; then
  echo "Services were enabled but not started. Start after seeding and validating KV."
fi
