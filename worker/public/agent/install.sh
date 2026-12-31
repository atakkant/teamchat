#!/usr/bin/env bash
# Installs the TeamChat server agent and runs it every minute with a systemd timer.
#
#   curl -fsSL https://YOUR-WORKER/agent/install.sh | sudo SERVICES='nginx docker' bash
#
# It asks for the heartbeat and webhook URLs (they're secrets, so typing them keeps them out of your
# shell history and the process list). You can also pass HEARTBEAT_URL=... WEBHOOK_URL=... like SERVICES.
# Re-running it updates the agent; existing settings are kept unless you pass new ones.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo)." >&2; exit 1; }
command -v curl >/dev/null || { echo "curl is required." >&2; exit 1; }
command -v systemctl >/dev/null || { echo "systemd is required." >&2; exit 1; }

# The agent is downloaded from the same TeamChat server the heartbeat URL points at.
# (Re-running without arguments uses the heartbeat URL saved by the first install.)
BEAT="${HEARTBEAT_URL:-}"
if [ -z "$BEAT" ] && [ -r /etc/teamchat-agent.conf ]; then BEAT=$(. /etc/teamchat-agent.conf; echo "${HEARTBEAT_URL:-}"); fi
if [ -z "$BEAT" ] && [ -z "${AGENT_BASE_URL:-}" ] && [ -r /dev/tty ]; then
  read -r -s -p "Heartbeat URL (from the channel's Integrations): " BEAT </dev/tty; echo >/dev/tty
  HEARTBEAT_URL=$BEAT
fi
BASE="${AGENT_BASE_URL:-${BEAT%%/api/*}/agent}"
# The agent runs as root, so only download it over HTTPS (AGENT_ALLOW_HTTP=1 for a local test server).
case "$BASE" in
  https://*) ;;
  http://*) [ "${AGENT_ALLOW_HTTP:-}" = 1 ] || { echo "Use an https:// URL (the agent runs as root)." >&2; exit 1; } ;;
  *) echo "Pass HEARTBEAT_URL=... (or AGENT_BASE_URL=https://your-server/agent)." >&2; exit 1 ;;
esac
CONF=/etc/teamchat-agent.conf

curl -fsSL "$BASE/teamchat-agent.sh" -o /usr/local/bin/teamchat-agent.new
bash -n /usr/local/bin/teamchat-agent.new
chmod 755 /usr/local/bin/teamchat-agent.new
mv /usr/local/bin/teamchat-agent.new /usr/local/bin/teamchat-agent

# Keep earlier settings, but anything passed in now (even an empty value) wins.
VARS="HEARTBEAT_URL WEBHOOK_URL SERVICES CONTAINERS DISK_WARN DISK_CRIT MEM_WARN SERVER_NAME SEND_LOGS"
for v in $VARS; do if [ -n "${!v+x}" ]; then printf -v "PASSED_$v" '%s' "${!v}"; fi; done
if [ -r "$CONF" ]; then . "$CONF"; fi
for v in $VARS; do p="PASSED_$v"; if [ -n "${!p+x}" ]; then printf -v "$v" '%s' "${!p}"; fi; done
if [ -z "${WEBHOOK_URL:-}" ] && [ -r /dev/tty ]; then
  read -r -s -p "Webhook URL (from the channel's Integrations): " WEBHOOK_URL </dev/tty; echo >/dev/tty
fi
: "${HEARTBEAT_URL:?Pass HEARTBEAT_URL=...}"
: "${WEBHOOK_URL:?Pass WEBHOOK_URL=...}"
for v in DISK_WARN DISK_CRIT MEM_WARN; do
  case "${!v:-0}" in *[!0-9]*) echo "$v must be a number." >&2; exit 1 ;; esac
done
case "${SEND_LOGS:-yes}" in yes|no) ;; *) echo "SEND_LOGS must be yes or no." >&2; exit 1 ;; esac
umask 077
# The agent sources this file as root, so every value is shell-quoted (%q): a quote or $(...) in a
# setting stays text instead of running.
{
  echo "# TeamChat agent settings. These URLs are secrets: anyone with them can post to your channel."
  printf 'HEARTBEAT_URL=%q\nWEBHOOK_URL=%q\n' "$HEARTBEAT_URL" "$WEBHOOK_URL"
  echo "# systemd services that must be running, space separated (failed units are always reported)"
  printf 'SERVICES=%q\n' "${SERVICES:-}"
  echo "# Docker containers that must be running (unhealthy/restarting containers are always reported)"
  printf 'CONTAINERS=%q\n' "${CONTAINERS:-}"
  printf 'DISK_WARN=%q\nDISK_CRIT=%q\nMEM_WARN=%q\n' "${DISK_WARN:-90}" "${DISK_CRIT:-97}" "${MEM_WARN:-10}"
  printf 'SERVER_NAME=%q\n' "${SERVER_NAME:-$(hostname)}"
  echo "# yes: alerts include the last 8 log lines. no: log lines never leave this server"
  printf 'SEND_LOGS=%q\n' "${SEND_LOGS:-yes}"
} > "$CONF"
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
