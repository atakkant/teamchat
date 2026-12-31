#!/usr/bin/env bash
# TeamChat server agent: run every minute (systemd timer installed by install.sh).
#  - Pings a TeamChat heartbeat, so you get an alert if this server stops (down, frozen, network gone).
#  - Watches services, failed systemd units, Docker containers, disk and memory, and posts
#    to a TeamChat webhook when something breaks, and RESOLVED when it recovers.
# Each problem is reported once when it starts, not every minute.
#
# Config: /etc/teamchat-agent.conf (or TEAMCHAT_AGENT_CONF)
#   HEARTBEAT_URL=...         TeamChat heartbeat URL
#   WEBHOOK_URL=...           TeamChat webhook URL
#   SERVICES="nginx postgresql"   systemd services that must be running (optional)
#   CONTAINERS="app db"       Docker containers that must be running (optional)
#   DISK_WARN=90  DISK_CRIT=97    disk usage % per filesystem
#   MEM_WARN=10               alert when available memory drops below this %
#   SERVER_NAME=...           name used in alerts (default: hostname)
#   SEND_LOGS=yes             "no" leaves log lines out of alerts (they can contain personal data)
# Usage: teamchat-agent [--test]
set -uo pipefail

CONF="${TEAMCHAT_AGENT_CONF:-/etc/teamchat-agent.conf}"
# shellcheck disable=SC1090
[ -r "$CONF" ] && . "$CONF"
STATE_DIR="${STATE_DIR:-/var/lib/teamchat-agent}"
SERVER_NAME="${SERVER_NAME:-$(hostname)}"
DISK_WARN="${DISK_WARN:-90}"
DISK_CRIT="${DISK_CRIT:-97}"
MEM_WARN="${MEM_WARN:-10}"
SERVICES="${SERVICES:-}"
CONTAINERS="${CONTAINERS:-}"
SEND_LOGS="${SEND_LOGS:-yes}"
mkdir -p "$STATE_DIR"
# One run at a time: overlapping runs would both see "new problem" and post it twice.
if command -v flock >/dev/null; then
  exec 9>"$STATE_DIR/lock"
  flock -n 9 || exit 0
fi

json_escape() {
  local s
  # Log output often has colour codes and other control characters, which aren't allowed in JSON
  # strings: drop colour sequences, then any control character except tab and newline.
  s=$(printf '%s' "$1" | sed -E $'s/\x1b\\[[0-9;?]*[ -\\/]*[@-~]//g' | LC_ALL=C tr -d '\000-\010\013-\037\177')
  s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\t'/\\t}; s=${s//$'\n'/\\n}
  printf '%s' "$s"
}

# The URLs are secrets, so give them to curl on stdin instead of the command line, where any user
# on this server could read them with `ps`.
curl_url() { printf 'url = "%s"\n' "$1"; }

# post_alert <severity> <key> <title> <text>
post_alert() {
  [ -n "${WEBHOOK_URL:-}" ] || return 0
  local body
  body=$(printf '{"severity":"%s","key":"%s","title":"%s","text":"%s"}' \
    "$1" "$(json_escape "$2")" "$(json_escape "$3")" "$(json_escape "${4:0:3000}")")
  curl_url "$WEBHOOK_URL" | curl -fsS -m 15 --retry 2 -o /dev/null -H 'Content-Type: application/json' --data-binary "$body" --config - \
    || echo "teamchat-agent: failed to post alert: $3" >&2
}

ping_heartbeat() {
  [ -n "${HEARTBEAT_URL:-}" ] || return 0
  curl_url "$HEARTBEAT_URL" | curl -fsS -m 10 --retry 3 -o /dev/null --config - || echo "teamchat-agent: heartbeat ping failed" >&2
}

if [ "${1:-}" = "--test" ]; then
  post_alert info "$SERVER_NAME:test" "Test from $SERVER_NAME" "teamchat-agent is installed and can reach TeamChat."
  ping_heartbeat
  echo "Sent a test alert and a heartbeat ping."
  exit 0
fi

# ---- Collect current problems: one line per problem, "severity<TAB>key<TAB>title<TAB>detail" ----
ISSUES=$(mktemp); trap 'rm -f "$ISSUES"' EXIT
oneline() { printf '%s' "$1" | tr '\t\n\r' '   '; }
issue() { printf '%s\t%s\t%s\t%s\n' "$1" "$SERVER_NAME:$(oneline "$2")" "$(oneline "$3")" "$(oneline "$4")" >> "$ISSUES"; }
# Only an exact "yes" sends log lines, so a typing mistake keeps them on the server.
logs_for() {
  [ "$SEND_LOGS" = yes ] || { printf 'To see why, run on the server: journalctl -u %s -n 50' "$1"; return; }
  command -v journalctl >/dev/null && journalctl -u "$1" -n 8 --no-pager -o cat 2>/dev/null | tail -c 1500
}
container_logs() {
  [ "$SEND_LOGS" = yes ] || { printf 'To see why, run on the server: docker logs --tail 50 %s' "$1"; return; }
  docker logs --tail 8 "$1" 2>&1 | tail -c 1500
}

if command -v systemctl >/dev/null; then
  for s in $SERVICES; do
    st=$(systemctl is-active "$s" 2>/dev/null); st=${st:-unknown}
    [ "$st" = "active" ] || issue critical "service:$s" "$s is $st on $SERVER_NAME" "$(logs_for "$s")"
  done
  while read -r unit _; do
    [ -n "$unit" ] || continue
    case " $SERVICES " in *" ${unit%.service} "*) continue ;; esac   # already reported above
    issue critical "unit:$unit" "$unit failed on $SERVER_NAME" "$(logs_for "$unit")"
  done < <(systemctl list-units --state=failed --no-legend --plain 2>/dev/null)
fi

if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
  while read -r name state health; do
    [ -n "$name" ] || continue
    if [ "$state" = "restarting" ]; then
      issue critical "container:$name" "Container $name keeps restarting on $SERVER_NAME" "$(container_logs "$name")"
    elif [ "$health" = "unhealthy" ]; then
      issue critical "container:$name" "Container $name is unhealthy on $SERVER_NAME" "$(container_logs "$name")"
    fi
  done < <(docker ps -a --format '{{.Names}} {{.State}} {{.Status}}' 2>/dev/null \
           | awk '{h="ok"; if ($0 ~ /\(unhealthy\)/) h="unhealthy"; print $1, $2, h}')
  for c in $CONTAINERS; do
    st=$(docker inspect -f '{{.State.Status}}' "$c" 2>/dev/null | head -1); st=${st:-missing}
    case "$st" in running|restarting) ;; *)
      issue critical "container:$c" "Container $c is $st on $SERVER_NAME" "$(container_logs "$c")" ;;
    esac
  done
fi

while read -r use mount; do
  use=${use%\%}
  [[ "$use" =~ ^[0-9]+$ ]] || continue
  if [ "$use" -ge "$DISK_CRIT" ]; then
    issue critical "disk:$mount" "Disk $mount is ${use}% full on $SERVER_NAME" "$(df -h "$mount" | tail -1)"
  elif [ "$use" -ge "$DISK_WARN" ]; then
    issue warning "disk:$mount" "Disk $mount is ${use}% full on $SERVER_NAME" "$(df -h "$mount" | tail -1)"
  fi
done < <(df -P -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null | awk 'NR>1 {print $5, $6}')

if [ -r /proc/meminfo ]; then
  read -r total avail < <(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{print t, a}' /proc/meminfo)
  if [ "${total:-0}" -gt 0 ] && [ $((avail * 100 / total)) -lt "$MEM_WARN" ]; then
    issue warning "memory" "Low memory on $SERVER_NAME: $((avail * 100 / total))% available" \
      "$(ps -eo pid,comm,%mem --sort=-%mem 2>/dev/null | head -6)"
  fi
fi

# ---- Report what changed since the last run ----
STATE="$STATE_DIR/issues"
touch "$STATE"
declare -A OLD_SEV=() OLD_TITLE=()
while IFS=$'\t' read -r sev key title _; do
  [ -n "$key" ] && OLD_SEV[$key]=$sev && OLD_TITLE[$key]=$title
done < "$STATE"
declare -A NOW=()
while IFS=$'\t' read -r sev key title detail; do
  NOW[$key]=1
  # New problem, or it got worse/better (e.g. disk warning -> critical): report it.
  [ "${OLD_SEV[$key]:-}" = "$sev" ] || post_alert "$sev" "$key" "$title" "$detail"
done < "$ISSUES"
for key in "${!OLD_SEV[@]}"; do
  [ -n "${NOW[$key]:-}" ] || post_alert resolved "$key" "Recovered: ${OLD_TITLE[$key]}" "OK again on $SERVER_NAME."
done
cp "$ISSUES" "$STATE"

# ---- Reboots ----
if [ -r /proc/sys/kernel/random/boot_id ]; then
  boot=$(cat /proc/sys/kernel/random/boot_id)
  if [ -f "$STATE_DIR/boot_id" ] && [ "$(cat "$STATE_DIR/boot_id")" != "$boot" ]; then
    post_alert info "$SERVER_NAME:reboot" "$SERVER_NAME rebooted" "Up since $(uptime -s 2>/dev/null || echo 'just now')."
  fi
  echo "$boot" > "$STATE_DIR/boot_id"
fi

ping_heartbeat
