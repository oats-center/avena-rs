#!/usr/bin/env bash
# Sends a PiKVM's own system metrics, and its WattDog (PowerMon) readings when it
# runs WattDog, to central Prometheus. Run as root on the PiKVM:
#
#   install-pikvm-metrics.sh <box id> [--wattdog]
#
# It installs prometheus-node-exporter (localhost only) and Prometheus in agent
# mode as pikvm-metrics.service. The agent's buffer lives in /run, so the root
# filesystem stays read-only, and the PiKVM keeps reporting while the box is off.
# Labels, the same on every PiKVM:
#   system metrics  job="avena-rs", instance=nodename="pikvm-<box id>"
#   WattDog         job="thornwave_exporter", instance="<box id>-kvm"
set -euo pipefail

BOX_ID="${1:?usage: install-pikvm-metrics.sh <box id> [--wattdog]}"
WATTDOG=false
[[ "${2:-}" == "--wattdog" ]] && WATTDOG=true
NAME="pikvm-$BOX_ID"
REMOTE_WRITE="${REMOTE_WRITE:-http://100.64.0.174:9090/api/v1/write}"

rw >/dev/null 2>&1 || true
trap 'sync; ro >/dev/null 2>&1 || true' EXIT

pacman -Sy >/dev/null
pacman -S --noconfirm --needed prometheus prometheus-node-exporter >/dev/null

cat > /etc/conf.d/prometheus-node-exporter <<'EOF'
NODE_EXPORTER_ARGS="--web.listen-address=127.0.0.1:9100 --collector.filesystem.mount-points-exclude=^/(sys|proc|dev|run|tmp|var/log|var/tmp|var/lib/systemd|var/lib/private|var/lib/containers)($|/)"
EOF

install -d -m 0755 /etc/pikvm-metrics
{
  cat <<EOF
# Written by avena-rs scripts/install-pikvm-metrics.sh. Do not edit by hand.
global:
  scrape_interval: 15s
  scrape_timeout: 10s
scrape_configs:
  - job_name: pikvm-node
    static_configs: [{targets: ["127.0.0.1:9100"]}]
    relabel_configs:
      - {target_label: job, replacement: avena-rs}
      - {target_label: instance, replacement: $NAME}
      - {target_label: server, replacement: $NAME}
    metric_relabel_configs:
      - {source_labels: [__name__], regex: node_uname_info, target_label: nodename, replacement: $NAME}
EOF
  if [[ "$WATTDOG" == true ]]; then
    cat <<EOF
  - job_name: thornwave_exporter
    static_configs: [{targets: ["127.0.0.1:9107"], labels: {instance: $BOX_ID-kvm}}]
EOF
  fi
  cat <<EOF
remote_write:
  - url: $REMOTE_WRITE
EOF
} > /etc/pikvm-metrics/agent.yml
promtool check config --agent /etc/pikvm-metrics/agent.yml >/dev/null

cat > /etc/systemd/system/pikvm-metrics.service <<'EOF'
[Unit]
Description=Send PiKVM metrics to central Prometheus (Prometheus agent mode)
Wants=network-online.target prometheus-node-exporter.service
After=network-online.target prometheus-node-exporter.service tailscaled.service

[Service]
User=prometheus
Group=prometheus
RuntimeDirectory=pikvm-metrics
ExecStart=/usr/bin/prometheus --agent --config.file=/etc/pikvm-metrics/agent.yml --storage.agent.path=/run/pikvm-metrics --web.listen-address=127.0.0.1:9095
Restart=always
RestartSec=10
MemoryMax=200M

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable prometheus-node-exporter pikvm-metrics >/dev/null 2>&1
systemctl restart prometheus-node-exporter pikvm-metrics
echo "$NAME: sending to $REMOTE_WRITE (wattdog: $WATTDOG)"
