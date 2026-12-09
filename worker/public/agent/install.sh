#!/usr/bin/env bash
# Installs the TeamChat server agent and runs it every minute with a systemd timer.
#
#   curl -fsSL https://YOUR-WORKER/agent/install.sh | sudo \
#     HEARTBEAT_URL='...' WEBHOOK_URL='...' SERVICES='nginx docker' bash
#
# Re-running it updates the agent; existing settings are kept unless you pass new ones.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo)." >&2; exit 1; }
command -v curl >/dev/null || { echo "curl is required." >&2; exit 1; }
command -v systemctl >/dev/null || { echo "systemd is required." >&2; exit 1; }

# The agent is downloaded from the same TeamChat server the heartbeat URL points at.
# (Re-running without arguments uses the heartbeat URL saved by the first install.)
BEAT="${HEARTBEAT_URL:-}"
if [ -z "$BEAT" ] && [ -r /etc/teamchat-agent.conf ]; then BEAT=$(. /etc/teamchat-agent.conf; echo "${HEARTBEAT_URL:-}"); fi
BASE="${AGENT_BASE_URL:-${BEAT%%/api/*}/agent}"
case "$BASE" in http://*|https://*) ;; *) echo "Pass HEARTBEAT_URL=... (or AGENT_BASE_URL=https://your-server/agent)." >&2; exit 1;; esac
CONF=/etc/teamchat-agent.conf

curl -fsSL "$BASE/teamchat-agent.sh" -o /usr/local/bin/teamchat-agent.new
bash -n /usr/local/bin/teamchat-agent.new
chmod 755 /usr/local/bin/teamchat-agent.new
mv /usr/local/bin/teamchat-agent.new /usr/local/bin/teamchat-agent

# Keep earlier settings, but anything passed in now (even an empty value) wins.
VARS="HEARTBEAT_URL WEBHOOK_URL SERVICES CONTAINERS DISK_WARN DISK_CRIT MEM_WARN SERVER_NAME"
for v in $VARS; do if [ -n "${!v+x}" ]; then printf -v "PASSED_$v" '%s' "${!v}"; fi; done
if [ -r "$CONF" ]; then . "$CONF"; fi
for v in $VARS; do p="PASSED_$v"; if [ -n "${!p+x}" ]; then printf -v "$v" '%s' "${!p}"; fi; done
: "${HEARTBEAT_URL:?Pass HEARTBEAT_URL=...}"
: "${WEBHOOK_URL:?Pass WEBHOOK_URL=...}"
umask 077
cat > "$CONF" <<CONF
# TeamChat agent settings. These URLs are secrets: anyone with them can post to your channel.
HEARTBEAT_URL='${HEARTBEAT_URL}'
WEBHOOK_URL='${WEBHOOK_URL}'
# systemd services that must be running, space separated (failed units are always reported)
SERVICES='${SERVICES:-}'
# Docker containers that must be running (unhealthy/restarting containers are always reported)
CONTAINERS='${CONTAINERS:-}'
DISK_WARN=${DISK_WARN:-90}
DISK_CRIT=${DISK_CRIT:-97}
MEM_WARN=${MEM_WARN:-10}
SERVER_NAME='${SERVER_NAME:-$(hostname)}'
CONF
chmod 600 "$CONF"

cat > /etc/systemd/system/teamchat-agent.service <<'UNIT'
[Unit]
Description=TeamChat server agent (heartbeat + health checks)
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/teamchat-agent
TimeoutStartSec=50
UNIT

cat > /etc/systemd/system/teamchat-agent.timer <<'UNIT'
[Unit]
Description=Run the TeamChat agent every minute

[Timer]
OnBootSec=30
OnUnitActiveSec=60
AccuracySec=5

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now teamchat-agent.timer >/dev/null
/usr/local/bin/teamchat-agent --test   # the timer runs the real checks within a minute
echo
echo "Installed. The agent runs every minute:  systemctl list-timers teamchat-agent.timer"
echo "Settings: $CONF    Logs: journalctl -u teamchat-agent"
