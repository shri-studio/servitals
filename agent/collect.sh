#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# servitals agent: samples this host every INTERVAL seconds, or at once when
# the hub asks, and pushes the snapshot to the hub over the signed agent API
# (docs/protocol.md). One file per metric group in lib/. HOST_ROOT is / on a
# normal install; the Docker agent reads the host through /host.
#   OUT_FILE=<path>  write snapshots to this file instead of pushing (debugging)
#   ONCE=1           one tick, then exit
# shellcheck disable=SC2034
# (IFACE_ENV, VNSTAT_DB, AGENT_NAME and others are read by the lib/*.sh files)
set -uo pipefail

HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
HOST="${HOST_ROOT:-/}"
INTERVAL="${INTERVAL:-60}"    # heartbeat; the hub wakes the agent for fresh samples on demand
[[ $INTERVAL =~ ^[0-9]+$ ]] && [ "$INTERVAL" -ge 5 ] && [ "$INTERVAL" -le 3600 ] || INTERVAL=60
IFACE_ENV="${NET_IFACE:-}"
DISKS="${DISKS:-auto}"   # "auto": every real filesystem; or a comma-separated list
VNSTAT_DB="$HOST/var/lib/vnstat"
NCPU=$(grep -c '^processor' "$HOST/proc/cpuinfo" 2>/dev/null || echo 1)
[ "${NCPU:-0}" -gt 0 ] 2>/dev/null || NCPU=1
# clock ticks per second and the page size, for the processes group
CLK_TCK=$(getconf CLK_TCK 2>/dev/null || echo 100)
PAGE_SIZE=$(getconf PAGESIZE 2>/dev/null || echo 4096)
# cpu delta counters, last push; systemd's StateDirectory= sets STATE_DIRECTORY
STATE="${STATE_DIR:-${STATE_DIRECTORY:-/var/lib/servitals-agent}}"
mkdir -p "$STATE"
CREDENTIALS_FILE="${CREDENTIALS_FILE:-/etc/servitals/agent-credentials.env}"
AGENT_VERSION=$(cat "$HERE/VERSION" "$HERE/../VERSION" 2>/dev/null | head -n 1)
AGENT_NAME="bash/${AGENT_VERSION:-unknown}"
SNAP="${OUT_FILE:-$STATE/snapshot.json}"
# the hub host's own agent must never go through a proxy
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}localhost,127.0.0.1,::1"
export no_proxy="$NO_PROXY"

for f in "$HERE"/lib/*.sh; do
  # shellcheck source=/dev/null
  . "$f"
done

on() { [ "${1:-1}" != 0 ]; }   # COLLECT_<GROUP>=0 turns a group off; it becomes null
# group VAR FUNCTION [ARG]: VAR gets FUNCTION's output, as it is. collect's one jq
# reads each as JSON, and one that is not an object or a list (no output, an error
# message, a list cut off) is null alone, so one unreadable source never costs the
# whole tick (spec 9: every group degrades). No local here: it would hide a VAR of its name.
group() { printf -v "$1" '%s' "$("$2" "${@:3}")"; }

collect() {  # $1 = destination file
  local host mem=null cpu=null temp=null disks=null io=null net=null docker=null pressure=null processes=null ubuntu=null hardware=null list
  host=$(host_json)
  if on "${COLLECT_MEM:-1}"; then group mem mem_json; fi
  if on "${COLLECT_CPU:-1}"; then group cpu cpu_json; fi
  if on "${COLLECT_PRESSURE:-1}"; then group pressure pressure_json; fi
  if on "${COLLECT_TEMP:-1}"; then group temp temp_json; fi
  if on "${COLLECT_DISKS:-1}"; then
    list=$DISKS
    if [ "$list" = auto ]; then list=$(auto_disks); fi   # one mountinfo pass for both groups
    group disks disks_json "$list"; group io io_json "$list" "$disks"
  fi
  if on "${COLLECT_NET:-1}"; then
    # kept between ticks; picked again when unknown or gone (renamed, unplugged)
    if [ -z "$IFACE" ] || { [ -z "$IFACE_ENV" ] && [ ! -e "$HOST/sys/class/net/$IFACE" ]; }; then
      IFACE=$(pick_iface)
    fi
    group net net_json "$IFACE"
  fi
  if on "${COLLECT_DOCKER:-1}"; then group docker docker_json; fi
  if on "${COLLECT_PROCESSES:-1}"; then group processes processes_json; fi
  if on "${COLLECT_UBUNTU:-1}"; then group ubuntu ubuntu_json; fi
  if on "${COLLECT_HARDWARE:-1}"; then group hardware hardware_json; fi

  # a group goes to jq as an argument, but one too large for that (Linux takes at most
  # 128 KiB in one, MAX_ARG_STRLEN: ~700 containers, hundreds of datasets) through a
  # file: 32 Ki characters is under it even at 4 bytes each, and no file is written
  # most ticks (flash storage)
  local g v args=()
  for g in mem cpu temp disks io net docker processes ubuntu hardware pressure; do
    v=${!g}
    if [ "${#v}" -lt 32768 ]; then args+=(--arg "$g" "$v")
    else printf '%s' "$v" > "$STATE/group.$g" && args+=(--rawfile "$g" "$STATE/group.$g") || return 1
    fi
  done
  jq -cn "${args[@]}" --argjson host "$host" --argjson interval "$INTERVAL" --arg agent "$AGENT_NAME" \
    'def j: (if test("^\\s*$") then null else (try fromjson catch null) end) | if type == "object" or type == "array" then . else null end;
     {schema: 1, ts: (now * 1000 | floor), interval: $interval, agent: $agent,
      host: ($host + {os: "linux"}), mem: ($mem | j), cpu: ($cpu | j), pressure: ($pressure | j), temp: ($temp | j),
      disks: ($disks | j), io: ($io | j), net: ($net | j), docker: ($docker | j), processes: ($processes | j), ubuntu: ($ubuntu | j)}
      + (($hardware | try fromjson catch null | objects) // {fans: null, voltages: null, battery: null, batteries: null})' \
    > "$1.tmp" 2>/dev/null && mv "$1.tmp" "$1"
}

tick() {
  API_STATUS=""
  collect "$SNAP" || { agent_log warn agent.tick_failed; return 1; }
  [ -z "${OUT_FILE:-}" ] || return 0
  if push_held; then
    agent_log info agent.push_held until="$(cat "$STATE/push-hold")"
    return 1
  fi
  push "$SNAP"
}

agent_log info agent.start version="${AGENT_VERSION:-unknown}" interval="$INTERVAL" \
  host_root="$HOST" mode="$([ -n "${OUT_FILE:-}" ] && echo file || echo push)"
if [ -z "${OUT_FILE:-}" ]; then
  until load_credentials "$CREDENTIALS_FILE"; do
    if [ "${CRED_WAIT:-0}" != 1 ]; then
      agent_log error agent.no_credentials file="$CREDENTIALS_FILE"
      exit 1
    fi
    sleep 2   # Docker: the gateway writes the file on its first start
  done
  hmac_init "$NODE_SECRET"
  hub_args
  agent_log info agent.hub url="$HUB_URL" node="$NODE_ID"
fi
IFACE=""   # the network interface, picked by the first tick

if [ "${ONCE:-0}" = 1 ]; then
  tick
  exit $?
fi

# the wait loop sends USR1 when the hub asks for a sample: the sleep ends, a tick runs.
# One that comes during a tick is kept in WOKE, so the next tick follows at once
WOKE=0 SLEEP_PID="" WAIT_PID=""
trap 'WOKE=1; [ -z "$SLEEP_PID" ] || kill "$SLEEP_PID" 2>/dev/null' USR1
trap 'kill ${WAIT_PID:+"$WAIT_PID"} ${SLEEP_PID:+"$SLEEP_PID"} 2>/dev/null; exit 0' TERM INT
if [ -z "${OUT_FILE:-}" ]; then
  wait_loop &
  WAIT_PID=$!
fi
# a push nobody answered (000) or a hub that is starting or behind a proxy (5xx): try
# again in 5, 10, 20 s… up to INTERVAL, not a whole interval later (an agent that starts
# before its hub at boot would show nothing for a minute)
retry=0
while true; do
  if tick; then retry=0
  elif [[ ${API_STATUS:-} =~ ^(000|5[0-9][0-9])$ ]] && ! push_held; then
    retry=$(( retry > 0 ? retry * 2 : 5 ))
    [ "$retry" -gt "$INTERVAL" ] && retry=$INTERVAL
  else retry=0
  fi
  # sleep INTERVAL (or the retry): one sleep, which a wake ends. WOKE is read after the
  # sleep started, so a wake just before it is not lost (its trap ends this sleep)
  sleep "$(( retry > 0 ? retry : INTERVAL ))" &
  SLEEP_PID=$!
  [ "$WOKE" = 1 ] || wait "$SLEEP_PID"
  kill "$SLEEP_PID" 2>/dev/null
  SLEEP_PID="" WOKE=0
done
