# SPDX-License-Identifier: AGPL-3.0-or-later
# shellcheck shell=bash
# shellcheck disable=SC2154
# (globals such as HOST, STATE and NCPU are set by collect.sh)
# cpu: total and per-core usage from /proc/stat deltas, the share spent waiting on
# disk (iowait) and taken by the hypervisor (steal), load averages

# a share of dt in whole percent, 0..100, into REPLY (no subshell per share)
cpu_share() { REPLY=$(( (100 * $1) / $2 )); [ "$REPLY" -lt 0 ] && REPLY=0; [ "$REPLY" -gt 100 ] && REPLY=100; }

cpu_json() {
  local line idle total wait steal v pct=null iowait=null stolen=null dt pt pi pw ps
  # missing or denied (Android forbids /proc/stat to apps): null, like any group without its source
  line=$(grep '^cpu ' "$HOST/proc/stat" 2>/dev/null)
  # cpu user nice system idle iowait irq softirq steal guest guest_nice: guest and
  # guest_nice are already inside user and nice, so the total stops at steal
  set -- $line
  [ "$#" -ge 5 ] || { echo null; return; }
  idle=$(( $5 + $6 )); wait=$6; steal=${9:-0}
  total=0; shift
  for v in "${@:1:8}"; do total=$((total + v)); done
  # the shares need a previous tick, and time since it: null on the first tick, and
  # after a reboot (the counters start again below the saved ones)
  dt=0
  if [ -f "$STATE/cpu" ]; then read -r pt pi < "$STATE/cpu"; dt=$((total - ${pt:-total})); fi
  if [ "$dt" -gt 0 ]; then
    cpu_share $((dt - (idle - pi))) "$dt"; pct=$REPLY
    # iowait and steal counters live in their own file, so "cpu" keeps the shape an
    # older agent reads (a rollback keeps working); without it they start next tick
    if [ -f "$STATE/cpu-wait" ]; then
      read -r pw ps < "$STATE/cpu-wait"
      cpu_share $((wait - pw)) "$dt"; iowait=$REPLY; cpu_share $((steal - ps)) "$dt"; stolen=$REPLY
    fi
  fi
  # a state directory it may not write: the shares stay null, without an error each tick
  { echo "$total $idle" > "$STATE/cpu"; echo "$wait $steal" > "$STATE/cpu-wait"; } 2>/dev/null

  # per-core usage from cpuN lines, delta vs previous tick; null, like usage, while a
  # core has nothing to compare (first tick, a reboot, a core brought online): 0 reads as idle
  local cn rest ct ci ppt ppi cp known=1
  local per_vals=()
  while read -r cn rest; do
    case "$cn" in cpu[0-9]*) ;; *) continue ;; esac
    set -- $rest
    ci=$(( $4 + $5 )); ct=0
    for v in "${@:1:8}"; do ct=$((ct + v)); done
    cp=0
    if [ -f "$STATE/$cn" ]; then
      read -r ppt ppi < "$STATE/$cn"
      local cdt cdi
      cdt=$((ct - ppt)); cdi=$((ci - ppi))
      if [ "$cdt" -gt 0 ]; then cp=$(( (100 * (cdt - cdi)) / cdt )); else known=0; fi
    else
      known=0
    fi
    { echo "$ct $ci" > "$STATE/$cn"; } 2>/dev/null
    [ "$cp" -lt 0 ] && cp=0; [ "$cp" -gt 100 ] && cp=100
    per_vals+=("$cp")
  done < "$HOST/proc/stat"
  local per=null
  if [ "$pct" != null ] && [ "$known" = 1 ]; then
    per="[$(IFS=,; echo "${per_vals[*]-}")]"   # integers -> JSON array, no jq per core
  fi

  local load
  load=$(cut -d' ' -f1-3 "$HOST/proc/loadavg" 2>/dev/null || echo "0 0 0")
  set -- $load
  jq -cn --argjson pct "$pct" --argjson iowait "$iowait" --argjson steal "$stolen" --argjson n "$NCPU" \
     --argjson per "$per" --argjson l1 "${1:-0}" --argjson l5 "${2:-0}" --argjson l15 "${3:-0}" \
     '{usage:$pct, iowait:$iowait, steal:$steal, cores:$n, per:$per, load:[$l1,$l5,$l15]}'
}
