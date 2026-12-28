# SPDX-License-Identifier: AGPL-3.0-or-later
# shellcheck shell=bash
# shellcheck disable=SC2154
# (globals such as HOST, STATE and NCPU are set by collect.sh)
# disks: usage per DISKS entry, source and model from mountinfo and sysfs; io: bytes
# read and written by the block devices behind them, from /proc/diskstats

# mountinfo writes a space as \040, a tab as \011, a newline as \012 and a backslash as \134
MOUNT_UNESC='function unesc(s,   o, i) { o = ""; while ((i = index(s, "\\")) > 0 && substr(s, i + 1, 3) ~ /^[0-7][0-7][0-7]$/) { o = o substr(s, 1, i - 1) sprintf("%c", substr(s, i + 1, 1) * 64 + substr(s, i + 2, 1) * 8 + substr(s, i + 3, 1)); s = substr(s, i + 4) } return o s }'

mount_infos() {  # $1 = mountpoints, one per line -> "mountpoint<TAB>fstype source maj:min" each
  # One pass for all of them. A mountpoint can appear several times (cifs stacked
  # on autofs); its LAST line is the mount on top, the one a path lookup reaches.
  # The list goes through the environment: awk -v would read a backslash in it as an escape.
  SV_LIST=$1 awk "$MOUNT_UNESC"'
    BEGIN { n = split(ENVIRON["SV_LIST"], ms, "\n"); for (i = 1; i <= n; i++) want[ms[i]] = 1 }
    { mp = unesc($5) }
    mp in want { for (i = 7; i <= NF; i++) if ($i == "-") { v[mp] = $(i+1) " " unesc($(i+2)) " " $3; break } }
    END { for (m in v) print m "\t" v[m] }' "$HOST/proc/1/mountinfo" 2>/dev/null
}

auto_disks() {  # real filesystems from mountinfo, comma separated: DISKS=auto
  # Whole mounts only ($4 == "/"; bind mounts of a subdirectory are skipped), a
  # disk or network filesystem type, and not under system paths. For a stacked
  # mountpoint the top line wins, so cifs over autofs is kept.
  awk "$MOUNT_UNESC"'
    $4 != "/" { next }
    { for (i = 7; i <= NF; i++) if ($i == "-") { fs = $(i+1); break }; mp = unesc($5) }
    fs !~ /^(ext[234]|xfs|btrfs|zfs|f2fs|fuseblk|ntfs3?|exfat|cifs|smb3|nfs4?)$/ { next }
    mp ~ /^\/(boot|snap|proc|sys|dev|run|tmp|var\/lib\/docker|var\/snap)(\/|$)/ { next }
    mp ~ /[,\t\n]/ { next }   # a comma would split the list, a tab the row
    !seen[mp]++ { order[++n] = mp }
    END { for (i = 1; i <= n; i++) printf "%s%s", (i > 1 ? "," : ""), order[i] }
  ' "$HOST/proc/1/mountinfo" 2>/dev/null
}

disk_entries() {  # $1 = DISKS list -> DISK_ENTRIES: each entry trimmed, once, in bash (no fork per disk)
  local m
  local -a words=()
  local -A seen=()
  DISK_ENTRIES=()
  IFS=',' read -r -d '' -a words <<< "$1"   # -d '': a newline inside the list is not its end
  for m in "${words[@]}"; do
    m="${m#"${m%%[![:space:]]*}"}"; m="${m%"${m##*[![:space:]]}"}"; m=${m//$'\t'/ }   # a tab would split the row
    # a newline inside one would split the lists and rows below (DISKS=auto skips such mounts too)
    [ -n "$m" ] && [[ $m != *$'\n'* ]] && [ -z "${seen[$m]+x}" ] && { seen[$m]=1; DISK_ENTRIES+=("$m"); }
  done
}

btrfs_device() {  # $1 = a btrfs mount's source -> BTRFS_DEV: its kernel name, if /sys/fs/btrfs lists it
  # (a btrfs on several devices: only the one its mount names, as disks[].device holds one)
  # (globs and read only: no fork). /dev/mapper/NAME (LUKS, LVM) is the dm-N whose dm/name is NAME.
  local k=${1#/dev/} f n
  BTRFS_DEV=""
  if [ "${k#mapper/}" != "$k" ]; then
    for f in "$HOST"/sys/block/dm-*/dm/name; do
      { read -r n < "$f"; } 2>/dev/null && [ "$n" = "${k#mapper/}" ] && { k=${f%/dm/name}; k=${k##*/}; break; }
    done
  fi
  k=${k//\//!}
  for f in "$HOST"/sys/fs/btrfs/*/devices/"$k"; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    BTRFS_DEV=${k//!//}; return 0
  done
  return 1
}

disks_json() {  # [list]: the DISKS entries (collect.sh resolves auto once per tick for disks and io)
  local lines="" m p info fstype src majmin link dev base parent model rota k v
  local bs blocks bfree bavail size used avail pct t="${STAT_TIMEOUT:-5}"
  [[ $t =~ ^[0-9]+$ ]] && [ "$t" -ge 1 ] || t=5
  local list=${1-$DISKS}
  if [ "$list" = auto ]; then list=$(auto_disks); fi
  # the entries, then one mountinfo pass for all
  local -a words=()
  local -A info_of=() stat_dev=()
  disk_entries "$list"; printf -v k '%s\n' "${DISK_ENTRIES[@]}"   # printf -v: no subshell
  while IFS=$'\t' read -r k v; do info_of[$k]=$v; done < <(mount_infos "$k")
  for m in "${DISK_ENTRIES[@]}"; do
    if [ "$m" = "/" ]; then p="$HOST"; else p="$HOST$m"; fi
    info=${info_of[$m]-}
    if [ -z "$info" ]; then
      # not a mountpoint: say so instead of reporting the parent filesystem
      lines+="$m"$'\t0\n'
      continue
    fi
    read -r fstype src majmin <<< "$info"
    [ -n "$src" ] || src="?"
    # the block device behind it, by device number (works for LVM and dm-crypt too);
    # btrfs has major 0 and the device its mount names; network shares and zfs have none
    dev=""
    # sysfs writes a "/" in a name as "!" (cciss!c0d0p1); diskstats and /dev keep the "/"
    case $majmin in
      "") ;;
      0:*) [ "$fstype" = btrfs ] && btrfs_device "$src" && dev=$BTRFS_DEV ;;
      *) link=$(readlink "$HOST/sys/dev/block/$majmin" 2>/dev/null); dev=${link##*/}; dev=${dev//!//}
         # no sysfs (a container without the host's): /proc/diskstats names it by number, read once
         if [ -z "$dev" ]; then
           if [ -z "${stat_dev[.]-}" ]; then
             stat_dev[.]=1
             { while read -r k v link _; do stat_dev[$k:$v]=$link; done < "$HOST/proc/diskstats"; } 2>/dev/null
           fi
           dev=${stat_dev[$majmin]-}
         fi ;;
    esac

    # statvfs: %S block size, %b total, %f free, %a avail. A dead network share
    # can block here forever, so bound it; a share that does not answer is left out.
    # -k 1: KILL a stat that ignores TERM; read -t: never wait on the pipe longer than that
    read -r -t $((t + 2)) bs blocks bfree bavail < <(timeout -k 1 "$t" stat -f -c '%S %b %f %a' "$p" 2>/dev/null || echo "0 0 0 0")
    [ "${blocks:-0}" -gt 0 ] || continue
    size=$(( bs * blocks ))
    avail=$(( bs * bavail ))
    used=$(( bs * (blocks - bfree) ))
    if [ $(( used + avail )) -gt 0 ]; then
      pct=$(( 100 * used / (used + avail) ))
    else
      pct=0
    fi

    model=""; rota=""
    if [ "${src#/dev/}" != "$src" ]; then
      base=${src#/dev/}; base=${base//\//!}
      if [ -e "$HOST/sys/class/block/$base/partition" ]; then
        link=$(readlink -f "$HOST/sys/class/block/$base/.." 2>/dev/null); parent=${link##*/}
      else
        parent=$base
      fi
      # read, not cat: no fork; the words joined with one space, as xargs did
      words=(); { read -ra words < "$HOST/sys/class/block/$parent/device/model"; } 2>/dev/null; model="${words[*]}"
      { read -r rota < "$HOST/sys/class/block/$parent/queue/rotational"; } 2>/dev/null || rota=""
    fi
    lines+="$m"$'\t1\t'"$src"$'\t'"$model"$'\t'"$fstype"$'\t'"$rota"$'\t'"$size"$'\t'"$used"$'\t'"$avail"$'\t'"$pct"$'\t'"$dev"$'\n'
  done
  # one jq for all disks
  printf '%s' "$lines" | jq -R -s -c '[ split("\n")[] | select(length > 0) | split("\t") |
    if .[1] == "0" then { mount: .[0], mounted: false }
    else { mount: .[0], mounted: true, source: .[2], model: .[3], fstype: .[4],
           rotational: (.[5] == "1"), size: (.[6] | tonumber), used: (.[7] | tonumber),
           avail: (.[8] | tonumber), pct: (.[9] | tonumber) }
         + (if (.[10] // "") != "" then { device: .[10] } else {} end) end ]'
}

io_json() {  # [list] [disks]: bytes read and written by the devices the reported disks name, each once
  # disks: disks_json's output for the same list (collect.sh passes it; without it, it runs
  # here), so a disk left out (a stat that timed out) takes its device along
  [ -r "$HOST/proc/diskstats" ] || { echo null; return; }
  local disks
  if [ $# -ge 2 ]; then disks=$2; else disks=$(disks_json "${1-$DISKS}"); fi
  # diskstats: major minor name, then $6 sectors read and $10 sectors written, of 512 bytes
  # a disks group that failed (not a list) leaves io unknown too: null
  # the disks list on stdin, not as an argument: it can be larger than one may be (128 KiB)
  jq -R -s -c --rawfile disks /dev/stdin '
    ($disks | try fromjson catch null) as $d
    | if ($d | type) != "array" then null else
    (reduce ($d[] | objects | .device | strings) as $n ({}; .[$n] = true)) as $want
    | [split("\n")[] | [splits(" +") | select(length > 0)] | select(length >= 10 and $want[.[2]])
      | {device: .[2], readBytes: (.[5] | tonumber * 512), writeBytes: (.[9] | tonumber * 512)}] end' "$HOST/proc/diskstats" 2>/dev/null <<< "$disks"
}
