# SPDX-License-Identifier: AGPL-3.0-or-later
# shellcheck shell=bash
# shellcheck disable=SC2154
# (globals such as HOST are set by collect.sh)
# hardware: fan speeds and voltages from every hwmon chip, and the battery. One
# grep over the chips' files (a file that cannot be read is skipped) and one awk.
# A fan or a voltage is reported when it reads something or has a name: boards list
# empty headers at 0 rpm and unused inputs at 0 V. A reading the hub would refuse
# (rpm outside 0..1e6, a voltage outside ±1000 V: a glitched count, a driver's error
# value) is skipped, so one bad sensor never costs the whole snapshot.
# Each part is null when the host has none (most servers have no battery; many
# chips need a driver that sensors-detect loads).

hardware_json() {
  local hw=$HOST/sys/class/hwmon rows bats="" b cap st en ef cn cf
  # from inside the hwmon directory, so a path holds no HOST_ROOT (which may hold a ":")
  rows=$(cd "$hw" 2>/dev/null && grep -sH '' hwmon*/name hwmon*/fan*_input hwmon*/fan*_label \
           hwmon*/in*_input hwmon*/in*_label 2>/dev/null | LC_ALL=C awk '
    {
      i = index($0, ":"); path = substr($0, 1, i - 1); val = substr($0, i + 1)
      j = index(path, "/"); dir = substr(path, 1, j - 1); file = substr(path, j + 1)
      if (!(dir in seen)) { seen[dir] = 1; dirs[++nd] = dir }
      if (file == "name") { name[dir] = val; next }
      if (match(file, /^(fan|in)[0-9]+_(input|label)$/)) {
        kind = (substr(file, 1, 3) == "fan") ? "fan" : "in"
        num = substr(file, length(kind) + 1) + 0
        if (num > top[dir, kind]) top[dir, kind] = num
        if (file ~ /_label$/) label[dir, kind, num] = val; else value[dir, kind, num] = val
      }
    }
    END {
      # the kernel numbers its chips: hwmon2 before hwmon10 (the glob sorts them as text)
      for (d = 2; d <= nd; d++) {
        x = dirs[d]; xn = substr(x, 6) + 0
        for (e = d - 1; e >= 1 && substr(dirs[e], 6) + 0 > xn; e--) dirs[e + 1] = dirs[e]
        dirs[e + 1] = x
      }
      for (d = 1; d <= nd; d++) {
        dir = dirs[d]
        # a chip without a name (or an empty one) goes by its directory
        nm = (dir in name && name[dir] != "") ? name[dir] : dir
        for (kind_i = 1; kind_i <= 2; kind_i++) {
          kind = kind_i == 1 ? "fan" : "in"
          for (k = 0; k <= top[dir, kind]; k++) {
            if (!((dir, kind, k) in value) || value[dir, kind, k] !~ /^-?[0-9]+$/) continue
            # an empty label is no name: the input goes by the chip name
            v = value[dir, kind, k] + 0; named = ((dir, kind, k) in label) && label[dir, kind, k] != ""
            if (v == 0 && !named) continue
            l = named ? label[dir, kind, k] : nm " " kind k
            gsub(/\t/, " ", l)
            if (kind == "fan") { if (v < 0 || v > 1000000) continue; out = v; t = "fan" }
            else { if (v < -1000000 || v > 1000000) continue; out = sprintf("%.3f", v / 1000); t = "volt" }
            n++; rt[n] = t; rl[n] = l; rv[n] = out; rd[n] = dir; uses[t, l]++
          }
        }
      }
      # two rows of one name (two chips of a kind, without labels): each says its chip
      for (r = 1; r <= n; r++) print rt[r] "\t" rl[r] (uses[rt[r], rl[r]] > 1 ? " (" rd[r] ")" : "") "\t" rv[r]
    }')
  # the batteries: power supplies that are one (type Battery, or named BAT*), a
  # ThinkPad's BAT0 and BAT1 both; "name<TAB>capacity<TAB>status<TAB>energy now, full,
  # charge now, full" each, the counters kept only when they are plain integers
  for b in "$HOST"/sys/class/power_supply/*; do
    [ -r "$b/capacity" ] || continue
    line_of "$b/type"   # line_of: agent/lib/temp.sh
    case ${b##*/} in BAT*) ;; *) [ "$REPLY" = Battery ] || continue ;; esac
    # a wireless mouse or game pad is a Battery too, of the device's own scope
    line_of "$b/scope"; [ "$REPLY" = Device ] && continue
    line_of "$b/capacity"; cap=$REPLY; [[ $cap =~ ^[0-9]{1,3}$ ]] || continue
    line_of "$b/status"; st=${REPLY//$'\t'/ }
    line_of "$b/energy_now"; en=$REPLY; line_of "$b/energy_full"; ef=$REPLY
    line_of "$b/charge_now"; cn=$REPLY; line_of "$b/charge_full"; cf=$REPLY
    bats+="${b##*/}"$'\t'"$cap"$'\t'"$st"$'\t'"$en"$'\t'"$ef"$'\t'"$cn"$'\t'"$cf"$'\n'
  done
  jq -R -s -c --arg bats "$bats" '
    def rows: split("\n") | map(select(length > 0) | split("\t"));
    def int: if test("^[0-9]{1,15}$") then tonumber else null end;
    rows as $r
    | ([$r[] | select(.[0] == "fan") | {label: .[1], rpm: (.[2] | tonumber)}]) as $fans
    | ([$r[] | select(.[0] == "volt") | {label: .[1], value: (.[2] | tonumber)}]) as $volts
    | ($bats | rows | map({name: .[0][:32], capacity: ([(.[1] | tonumber), 100] | min), status: .[2][:16],
                          en: (.[3] | int), ef: (.[4] | int), cn: (.[5] | int), cf: (.[6] | int)})) as $b
    # all of them as one: stored energy over full energy (or charge), when every battery
    # counts it; else the mean. Draining while any drains, else charging while any charges.
    | def stored($now; $full): if all($b[]; .[$now] != null and .[$full] != null) and ($b | map(.[$full]) | add) > 0
        then ([($b | map(.[$now]) | add) * 100 / ($b | map(.[$full]) | add), 100] | min) else null end;
      def anyst($s): any($b[]; .status == $s);
      {fans: (if $fans == [] then null else $fans[:32] end),
       voltages: (if $volts == [] then null else $volts[:32] end),
       battery: (if $b == [] then null else
         {capacity: (stored("en"; "ef") // stored("cn"; "cf") // ($b | map(.capacity) | add / length) | . + 0.5 | floor),
          status: (if anyst("Discharging") then "Discharging" elif anyst("Charging") then "Charging" else $b[0].status end)} end),
       batteries: (if $b == [] then null else $b[:8] | map({name, capacity, status}) end)}' <<< "$rows"
}
