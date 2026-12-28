# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- `servitals-ctl rotate vapid`: new Web Push keys; the subscriptions made
  with the old ones are removed and each device enables notifications again.
  The threat model and the protocol notes now cover alerts, channels and
  Web Push.
- Phone notifications (Web Push, spec 8.5): settings has "enable
  notifications" for each phone or computer; alerts then arrive as system
  notifications, one per alert, and a tap opens that server's view. Enabling a
  device adds a "phone notifications" channel (warning and up) to the channels
  tab when there is none; settings lists the devices, each with "remove". VAPID keys (`vapid.json`) and subscriptions (`push-subscriptions.json`)
  live in the state directory (0600); expired subscriptions are removed. The
  encryption (aes128gcm) and the VAPID signature use Node's crypto only and are
  tested against RFC 8291's test vector. Needs HTTPS: `docs/networking.md`
  explains how; `VAPID_SUBJECT` can be set in `hub.env`.
- Email and Apprise channels (spec 8.4): email over SMTP with STARTTLS or
  TLS (the server's certificate checked, a login only over TLS; plain SMTP
  only to a relay on the hub's own host), from a small client of the hub's
  own (`hub/lib/smtp.js`). Apprise reaches everything else, through an
  Apprise API or the `apprise` command (`Suggests: apprise`), which gets the
  URLs in its environment, never on its command line. A new email channel
  starts at critical, as spec 8.3 suggests.
- More alert channels and their settings (spec 8.4): Gotify, Telegram,
  Discord, Slack, Microsoft Teams (a Workflows webhook), Pushover and Matrix
  join ntfy and webhooks. The alerts view's "channels" tab adds, edits and
  removes them, sets each one's level and whether it gets the digest, quiet
  hours and the digest's time, sends a test, and shows each channel's last
  send or error. Secrets stay masked; a name in a message cannot ping
  (Discord) or link (Slack); a Matrix retry is never a second message.
- Alert channels (spec 8.3, 8.4): ntfy and webhooks (JSON, signed with
  `X-Servitals-Signature` when a secret is set) get each alert at or above
  their minimum severity. Quiet hours hold warnings (critical always goes
  through) and send one summary of what still fires when they end; info
  events go to one digest a day at 07:00. A failed send is tried again after
  2, 10 and 30 s, then logged as `alert.notify_failed`. Channels live in the
  state directory's `alerts/channels.json` (mode 0600); a value
  `$SERVITALS_NOTIFY_<NAME>` is read from the hub's environment (no other
  name, so the hub's own settings never leave it). `GET` and `POST /__ctl/alerts/channels`, and
  `POST /__ctl/alerts/channels/test` to send a test. The page's channel
  settings follow.
- Outbound proxy (spec 8.4): every call the hub makes goes through
  `HTTPS_PROXY` / `HTTP_PROXY` from `hub.env` unless `NO_PROXY` says
  otherwise, with a `CONNECT` tunnel for HTTPS.
- Alert rules (spec 8.1): the alerts view's "rules" tab changes a default
  rule's threshold, time, clear value and severity, or turns it off; adds
  rules of one's own on any metric the defaults watch, for all servers, one
  server or a tag, and optionally one disk or container; and sets per-server
  or per-tag overrides (another threshold, or off; a server's own wins over
  its tag's). Turning "offline" off for a laptop or phone stops it paging.
  Rules are kept in the state directory's `alerts/rules.json`, checked on
  save, and applied at once; `GET` and `POST /__ctl/alerts/rules`.
- Alerts on the page (spec 10.1): the header, the node tabs and the fleet
  cards carry a badge with each server's firing alerts, coloured by the
  worst. `[a]` opens the alerts view: what is firing, the mutes still
  running and the last 50 events, with why an event stayed quiet. A rule or
  a server is muted from there for an hour, a day or a week, and unmuted.
  The node view now refreshes the tabs' lamps every 30 seconds.
- Alerts (spec 8.1, 8.2): the hub judges the default rules on each push and
  once a minute: node offline, disk full and critical, memory, cpu,
  temperature, a container that stopped, failed units, a needed reboot and
  security updates. Each fires after its time, resolves past its clear value
  (no flapping), repeats daily while it lasts, and stays quiet while its node
  is offline or the rule or node is muted. State and the last 1000 events
  live under the state directory's `alerts/`. `GET /__ctl/alerts` lists what
  is firing and what happened; `POST /__ctl/alerts/mute` mutes a rule or a
  node. Events go to the hub's log for now; channels follow.
- History graph (spec 10.1): a "history" panel in each node's view charts
  any of its series (cpu, memory, temperature, load, iowait, pressure,
  network, each disk and device, each container) over 1 h, 24 h, 7 d, 30 d
  or 90 d: the average line, the low-high band, and gaps shaded. Its script
  loads when the panel is first shown.
- History (spec 7): the hub keeps every node's series (cpu, memory, swap,
  temperature, load, iowait, pressure, network, each disk's use and I/O,
  each container) in ring files under the state directory's `history/`:
  1-minute points for 24 h, 10-minute for 7 days and hourly for 90 days,
  each with average, low and high (containers: 1-minute averages). About
  2 MB per node; written every minute and on stop, so a restart loses
  nothing. `GET /__ctl/history?node=&series=&range=1h|24h|7d|30d|90d`
  answers the page; `series=list` names a node's series. A revoked node's
  history goes, and a series silent for 90 days is swept.
- Hardware (spec 9): a new panel shows fan speeds (a named fan that stopped
  in red), voltages and the battery, from hwmon and
  `/sys/class/power_supply`; it hides on hosts with none. Fleet cards can
  show the battery. `COLLECT_HARDWARE=0` turns it off.
- System (spec 9): a new panel shows pending and security updates (as
  update-notifier counted them; the agent never runs apt), whether the system
  asks for a reboot and which packages ask, and systemd's failed units. Fleet
  cards can show updates, with ↻ when a reboot is needed. The counts are read
  in English: a server whose update notice is in another language shows a dash.
  `COLLECT_UBUNTU=0` turns it off.
- Processes (spec 9): a new panel lists the five busiest processes by cpu
  (share of one core since the last tick, as `top` shows it) and the five
  largest by memory, so a busy server shows what keeps it busy even outside
  containers. `COLLECT_PROCESSES=0` turns it off.
- Disk activity (spec 9): each disk in the storage panel shows how fast its
  device reads and writes, from `/proc/diskstats` (LVM and dm devices too;
  network shares, btrfs and zfs have no block device and show none).
- Waiting shows (spec 9): the cpu panel adds iowait and steal (time the cpu
  sat idle waiting on disk, and time a hypervisor took) and the kernel's
  pressure stall information for cpu, memory and io. A server stuck on its
  disk no longer looks idle at "11% cpu". Fleet cards can show iowait.
  `COLLECT_PRESSURE=0` in `agent.env` turns pressure off.
- Every word servitals shows comes from one dictionary, `hub/lib/i18n.js`
  (spec 10.3): the dashboard, its settings and the hub's login, blocked and
  link pages. English only for now; a translation is a copy with the values
  changed. The one change on screen: the settings panel lists the panels by
  their titles (memory, thermal, services, world clocks), not their ids.
- Install servitals on a phone or desktop (spec 10.3): a web app manifest,
  icons and a service worker that keeps an offline copy of the page (network
  first; data and API answers are never cached). Over HTTPS (or on the hub
  itself) only; logging out removes the copy.
- Backups and rotation (spec 17): `servitals-ctl backup [--encrypt]`,
  `restore [--etc]` (stops and starts the hub, keeps the state it replaces),
  daily backups on a timer (`backup enable`, 7 kept), `node rotate <id|--all>`
  (the old secret works for 24 hours), `rotate session-key`; `docs/backup.md`.
- Config as code (spec 12): `/etc/servitals/conf.d/*.json` sets dashboard
  defaults and server tags or names; file values win and show as "managed by
  file"; a bad file is skipped whole and logged; `servitals-ctl config check`.
- Customize (spec 10.4): units (°C/°F, 1024/1000 sizes, bits or bytes per
  second, 12/24 hour clock); rename, tag, pin, hide and revoke servers from
  settings; sort and group the fleet and choose the numbers on its cards;
  panels and sizes per server; up and down buttons for the panel order;
  import settings from an exported file.
- Link a server by code on HTTPS hubs: `servitals-agent link https://hub`
  prints a short code, a person approves it on the hub's `/link` page, and the
  agent joins with a secret it made itself (RFC 8628 pattern).
  `servitals-agent unlink` forgets the hub again.
- Styles: phosphor, e-ink, high contrast, nord, gruvbox, dracula,
  catppuccin and solarized join classic and 8bit. Each loads only when chosen
  (at most 3 KB); text contrast is checked for every style and mode.
- Mode switch with a system setting (the default), density (compact,
  comfortable, large), a hub-wide default look, and kiosk mode (`/?kiosk`).
- CI takes screenshots of every style and mode and fails on page errors.
- Watch several servers: `servitals-ctl node add|list|rename|revoke` and
  `servitals-agent join|status`. The dashboard shows a fleet grid and node
  tabs once there is a second server; container controls stay on the hub's
  own host.
- `HUB_HEADERS` (for example a Cloudflare Access service token) and
  `HUB_CA_FILE` for agents; `docs/networking.md`.

### Changed
- The hub keeps a node's snapshot when one optional group in it is invalid (a
  glitched sensor, a bad value): that group is left out, named in the reply
  and logged once, instead of the whole push being refused with 422. Only a
  bad `schema`, `ts`, `interval` or `host` still refuses it.
- The page follows the system's light or dark setting until someone picks a
  mode (it used to start dark). The 8bit style moved out of the page into
  `styles/8bit.css`; its light colours are darker so text stays readable.
- Agent protocol: snapshots are fully validated (schema 1); agents send
  counters and the hub derives network rates, container CPU and the trend.
  Snapshot `ts` is in milliseconds. Upgrade the hub and its agents together:
  the hub refuses snapshots from older agents (`invalid_snapshot`). With
  Docker, rebuild both images (`docker compose up -d --build`).
- The agent stops asking a hub that no longer knows it (`unknown_node`) and
  resends a too-large snapshot without its lists.

### Fixed
- Every `413` closes its connection (the controls, `/link` and the link API
  read a too-large body to its end before), and `/link` answers a too-large
  form with `413` instead of treating it as empty.
- `ALLOWED_HOSTS` entries written with a port (`hub.example.com:8443`) or
  brackets match; a `MAX_FAILS` that is not a whole number from 1 falls back to
  3 with a warning instead of switching the lockout off.
- Revoking a node ends its open long poll (`401 unknown_node`) and drops its
  replay marks from `replay.json`.
- A symlinked directory in the page's files that leads back into one above it
  no longer stops the hub at start (`www_missing`).
- At shutdown, kept-alive connections of the long polls just answered close
  once the answer is sent.
- A channels file the hub cannot read at start keeps the alerts waiting to
  be sent in `notify-state.json`; they were dropped for good. With the file
  fixed by hand, the next start sends them (a save from the page instead
  sends those of the channels it saves with the same ids, and drops the rest).
- A mute request naming both a rule and a server is refused (`400`); it
  muted the rule and ignored the server.
- An email channel with a login and a password from `$SERVITALS_NOTIFY_*` is
  refused with `security: none` to another host, as a typed password is.
- `servitals-ctl restore` gives the hub's own agent the restored credentials
  only when that agent reports to this hub (a localhost address, or the local
  node of the hub before the restore); one that reports to another hub keeps
  its file. `restore --etc` puts conf.d where the restored `hub.env` reads it
  (`CONFD_DIR`), not where the one it replaces did.
- `servitals-ctl whitelist` no longer joins the new address to the last line
  of a whitelist that ends without a newline.
- The agent's per-core CPU usage is null, like the total, on the first tick
  and after a reboot, instead of a row of 0 % that read as idle cores.
- The agent no longer fails every tick on a host with ~700 containers or
  hundreds of ZFS datasets: each group reached jq as one command-line
  argument, and Linux takes at most 128 KiB in one. A group that large now
  goes through a file in the state directory.
- A mount listed twice in an explicit `DISKS` list (`/srv,/srv`) is reported
  once, as `DISKS=auto` already did.
- A refused save of the alert rules or channels is told in the page's own
  words for the common mistakes (a name, a threshold, "for", "clears at", a
  server no longer there, a missing or too long channel setting, quiet hours,
  the digest's time): the hub's answer carries a `code` beside its English
  `error`, which is still shown for any other mistake.
- conf.d's `fleet.pinned` and `fleet.hidden` also take a server's name: a
  name that is exactly one server's stands for that server's id.
- A node's previous secret is removed from `nodes.json` once its 24 hours
  after `servitals-ctl rotate` are over, when the hub starts, rereads the
  file or saves it; it was already refused, but stayed in the file.
- The alerts view counts how long an alert has fired from the hub's clock:
  `GET /__ctl/alerts` returns the hub's `now` (ms), so a browser whose clock
  is off no longer shows a wrong or negative "for <time>".
- A host with several batteries (a ThinkPad's BAT0 and BAT1) shows each one
  by name under the combined charge in the hardware panel.
- Two tabs editing the alert rules or channels no longer lose one tab's
  changes: a save made from a copy that another tab has saved over since is
  refused (409), and the page says so and offers to reload the current
  version. A save without a revision (an older page, a script) still works.
- History: a hub restart within a minute kept only that minute's samples
  from after the restart; the ones written before it are now merged in, each
  side weighted by its part of the minute.
- Two disks whose mounts are alike in their first 128 characters shared one
  alert and one history series. The hub now keeps such a long mount as its
  first 119 characters, `~` and 8 hex digits of a hash of the whole mount, for
  the page, alerts and history alike; mounts of 128 characters or fewer keep
  their names and their history. A longer mount's history starts again under
  its new name. An alert rule may name such a disk by its whole mount; a rule
  saved with the old 128-character cut finds it no more and is set again.
- History: a query read the series' whole file (55 KB) each time; it now
  reads the header and the points it answers with (under 1 KB for an hour).
- Disks: a btrfs root (Fedora's default) shows its read and write rates; the
  agent finds its device through `/sys/fs/btrfs` (in LUKS too). The io list
  holds only the devices of the disks reported, so a disk left out after a
  `statvfs` timeout no longer leaves its device behind; without the host's
  `/sys` a disk's device is named from `/proc/diskstats`.
- Processes: a host with more processes than one command line holds (past
  about 75,000) lists them instead of two empty lists; a cpu share is no longer
  taken across a reboot or a gap of more than twice the interval plus five minutes.
- Updates: update-notifier's older wording "N updates can be installed
  immediately" (Ubuntu 20.10 and 21.04) is counted.
- Page: a kiosk screen picked up a change to the hub's settings (look, panels,
  clocks, weather, kiosk time) only when someone reloaded it. It now reads
  `config.json` again every 5 minutes and applies a change in place; a check
  that cannot reach the hub, or gets an error answer, keeps what the screen
  shows, and a setting a conf.d file stopped managing is free again in
  settings.
- Page: settings that took long to load could open after the person had
  closed them again. A load still under way then opens nothing.
- Page: a bar or meter whose `data-w` / `data-h` changed after it was drawn
  kept its old size; the size observer now follows those attributes too.
- Page: in the e-ink style every alert badge was the same black, and the
  header's count had no words for a screen reader. Warning badges are now an
  outline and critical ones square with a "!"; every badge, and the header's
  alerts button, names its count and worst severity.
- Settings: pinned and hidden servers in an imported file had to be ids. A
  name of exactly one known server now becomes its id (two servers with the
  same name stay as written). Files in conf.d still take ids.
- Settings: one "everyone's default" box saved style, mode and density
  together, and a conf.d file that set only one of them locked all three.
  Each now has its own box.
- Alerts: a rule waiting out its time (for example 15 minutes of high CPU)
  counted the time across a gap in the pushes, so a server back after being
  off fired at once on a condition nobody saw hold. The wait now runs only over
  pushes that arrive while the server is online (within three intervals); a
  gap, or a hub restart, starts it again.
- Alerts: memory is judged as the page shows it, a whole percent, so 89.6%
  (shown as 90%) meets a threshold of 90.
- Alerts: `state.json` now carries a version. A file without one is read as
  before; one written by a newer hub (after a downgrade) is neither read nor
  overwritten, and the alerts start empty.
- Alert channels: messages waiting to be sent, and the one being tried again,
  survive a restart (kept in `notify-state.json`, at most 100 per channel) and
  are sent after the start; the one under way at a stop may arrive twice.
- Email channels: the "to" field refused addresses with an apostrophe
  (`o'brien@example.org`) that the mail client sends to; both now use one
  address check.
- Agent: a laptop with two batteries (a ThinkPad's BAT0 and BAT1) showed
  the first alone. Every battery is now in a new `batteries` list, and
  `battery` is all of them as one (stored over full energy, or the mean).
- Agent: hwmon chips come in the kernel's order (hwmon2 before hwmon10);
  two unlabelled chips of one kind no longer give identical rows (each adds
  its directory, `it87 fan1 (hwmon2)`); an empty label or a chip without a
  name file no longer gives an empty or " fan1" label; and a `HOST_ROOT`
  holding a ":" no longer loses every fan and voltage.
- Agent: cpu usage, iowait and steal are null on the first tick (and the
  first after a reboot) rather than a 0 that read as an idle machine; pressure
  files with nothing readable give a null pressure group, not three nulls.
- Agent: a group whose output is not valid JSON is null alone; before, one
  that only started like JSON cost the whole tick.
- Agent: a cciss device (sysfs `cciss!c0d0p1`) has one name, `cciss/c0d0p1`,
  in `disks` and `io`, and its model is found; `io` reads the `DISKS` entries
  exactly as `disks` does, so a disk shown there is never missing from `io`.
- Agent: the processes group is null, without an error each tick, when the
  state directory cannot be written (it was two empty lists).
- Agent: `HOST_ROOT=//` counts as the native host (failed units are asked
  for); a NUL byte in `/run/reboot-required.pkgs` no longer makes bash warn
  every tick.
- Agent: a sensor value too long for bash arithmetic (over 9 digits) is
  dropped, not wrapped into a plausible temperature.
- A container series asked for over 7d, 30d or 90d answers
  `404 {"error":"containers keep 24 h"}` instead of "no such series".
- A HEAD request for the app manifest or an icon is answered like GET
  (without a body), not with the login page.
- Dictionary strings on the hub's own pages (login, blocked, link) escape
  quotes too, not only `&`, `<` and `>`.
- Revoking a server removes its own panel set from the saved settings and
  what the agent API kept about it.
- A conf.d file with a `"__proto__"` node key is skipped and logged like any
  other mistake (the key was dropped silently); the hub remembers only the
  files bad at the last read, so the memory of logged files stays bounded.
- Server names refuse bidi marks and overrides (U+202E and friends),
  zero-width spaces and C1 control characters (zero-width joiners stay, for
  emoji). A name saved before keeps its tags editable.
- A settings save from a page opened before a server was revoked no longer
  brings that server's panel set back.
- A flapping sensor (bad, good, bad) logs `api.groups_dropped` once an hour
  at most, not on every bad push.
- On SIGTERM the hub stops taking pushes before it writes the history, so a
  push answered in the last seconds is not lost.
- The audit log names the alert rules a save added, changed or removed, and
  a server's rename or new tags with the old and new values.
- `servitals-ctl restore` refused a backup made by a pre-release of this
  version (`1.0.0-rc1` sorted after `1.0.0`); a pre-release now counts as
  older than its release.
- `restore --etc` merged the backup's `conf.d` into the current one, so a
  file added since stayed and still won. It now replaces `conf.d` whole and
  keeps the current `hub.env` and `conf.d` with the copy of the state; the
  restored `hub.env` keeps the current file's mode and owner.
- `restore` went on when systemd had not stopped the hub (or there was no
  `servitals.service`, as on a Docker install), and said nothing when the hub
  stopped right after starting. It now checks both and changes nothing when
  the hub still runs; `--stopped` is for a hub the admin stopped (Docker).
- Every restore kept a copy of the state before it, for ever; the 3 newest
  stay now.
- `node rotate` said the hub's own agent was updated when its credentials
  named another node, and `--all` ran the node store three times per server.
  It now prints a join line in that case, says when the agent needs a
  restart (Docker), and reads the server list once.
- `config check` checked `/etc/servitals/conf.d` even when `hub.env` sets
  `CONFD_DIR`; it, backups and `restore --etc` now use the `conf.d` the hub
  reads (`CONFD_DIR`, else the checkout's on a Docker install).
- The Docker example had no `conf.d`: the gateway now mounts `./conf.d`
  read-only. `install-local.sh` refreshes `conf.d/README` on every run.
- The package installed `/etc/servitals/hub.env`, with the admin's password
  hash, readable by every local user; it is 0640 root:_servitals now, also
  after an upgrade that keeps an edited file.
- After an upgrade a browser could pair the new page with scripts and the
  word list it had kept from before, showing raw keys such as `panel.hist`
  and settings without the new panels. The hub now names every file the
  page loads with the build's id (`?v=<id>`, a hash of the page's files) and
  puts it in the offline cache's name, so each upgrade replaces the whole
  set at once (native and package installs; Docker's nginx serves the files
  as they are). The start log line says which build runs.
- On a narrow phone the history panel's series list and range buttons ran
  past the panel (up to 142 px at 390 px wide); they now wrap under the
  title.
- Web Push: one new key pair in 256 had a 31-byte private key (a leading
  zero byte dropped), which the hub refused at its next start, turning push
  off for good. New keys are always 32 bytes, and such a file still loads.
- A malformed weather place or clock is dropped when the config is saved
  and when it is served (also from a file saved before), so one bad entry
  can no longer make the settings panel unopenable on every browser.
- A Docker or upstream answer cut off midway ends the page's request
  instead of leaving it hanging.
- Request bodies are decoded once, so non-ASCII text split across network
  chunks (titles, labels, rule names) is no longer saved as `�`. Every JSON
  save answers `413` when it is too large.
- A malformed session cookie or container name answers 400 or the login
  page instead of 500.
- Agent API: a captured request sent again while the original is still in
  flight is refused, and overlapping requests never move the replay mark
  back; a flood of failing addresses no longer resets the slow-down of an
  address that earned it while unblocked entries remain to drop.
- A node whose save failed (a full disk) is not kept in memory, so retrying
  an approval adds it once.
- Linking: an approval the hub fails to save leaves the code usable, so the
  person can try again instead of the agent waiting out ten minutes; tags
  given twice when linking are kept once.
- Alerts and channels: a threshold raised above a firing alert's value ends it
  at the next push; server URLs keep their path and query; Matrix room ids
  without a server part (room v12) are taken; an Apprise API 424 is tried
  again; `root@localhost` is an address and QUIT is answered before the
  connection closes; `NO_PROXY` matches `[ipv6]:port` and names with a
  trailing dot; a rules or channels save over 64 KiB is 413, not "invalid
  json"; quiet hours turned off keep their times; a double click mutes once;
  an alerts view that fails to load says so.
- Dashboard: Enter on a focused cancel or close in the confirm dialog no
  longer confirms (a container stop, a server revoke); a server's own panel
  set applies when switching to it; a snapshot without the cpu's load or
  usage still draws every panel; fans, voltages, sensors and vnStat bars
  without a label or value read a dash, not "undefined" or "NaN"; a time in
  the future reads 0m; one server reads "1 node"; the fleet draws at once
  when the hub returns after an offline start; an answer for a server the
  page already left is dropped; the refresh control is never silent.
- Keyboard and screen readers: the header controls, the container row that
  shows its controls (with `aria-expanded`), the weather and clock removers
  and the place search's answers are buttons.
- Settings: an import keeps only weather places and clocks it can draw (a
  `null` entry no longer leaves settings unopenable); reset and import keep
  what conf.d files manage; a server rename or revoke that cannot reach the
  hub says so; an ended session reads "logged out" in the login form; kiosk
  on or off, or its time, takes effect at once; turning notifications on
  checks the hub's key before dropping the old subscription.
- A save that gets the login page back (the session ended) or a proxy's
  page says so, never "saved"; the notifications section draws again.
- A container row keeps the keyboard's focus across a refresh; a tab switch
  while a rules or channels save is on its way keeps the rows being saved; a
  page open across an upgrade reloads when it first opens settings, alerts
  or history.
- Settings, history and alerts files that loaded without running (the login
  page came back) are asked for again on the next use.
- Alerts: a saved optional secret can be cleared; a rules or channels save
  never reloads over edits made meanwhile, and a late load never draws over
  a newer one.
- A rules or channels file the hub cannot read (edited by hand, say) is
  reported in its tab and kept aside as `*.ignored-<time>` on the next save,
  never overwritten.
- Channels: a `$SERVITALS_NOTIFY_…` name left as it was must be typed again
  when the channel's server, URL or mail host changes, as a masked secret
  must (a webhook's URL counts for its signing secret); a full send queue
  drops an alert's start and end together, and a full quiet hours hold first
  drops alerts that fired and ended inside it, never an older one still
  firing; the summary sent by an event right after quiet hours is not sent
  again after a restart.
- A repeat or an end of an alert carries the severity it fired with, also
  after its rule's severity changed.
- Outbound calls: `user:password@` in a channel URL is sent as Basic auth and
  never in the request line, nor is a `#hash`, direct or through a proxy; a
  proxy's 2xx answer to CONNECT other than 200 opens the tunnel.
- A history sweep skips a file or server directory it cannot read instead of
  stopping.
- The installed app shows its saved page when the network answers nothing
  for 6 s (instead of a white screen), and shows the fleet again when the hub
  comes back after an offline start.
- `?kiosk=false` (or no, off) and a `"kiosk": "false"` in config.json turn
  kiosk off; the history ranges are buttons the keyboard reaches; the status
  line gives no 1970 time when no snapshot was ever seen; an ended session
  in the alerts view says logged out; tags typed with capitals are kept in
  lower case; no "1 alerts".
- Encrypted backups are AES-256-GCM (scrypt key): a backup that was changed
  is refused before anything is restored. Older AES-CBC backups still restore,
  with a note. A backup that fails leaves no partial file, and without a
  terminal the passphrase prompt says to set `SERVITALS_BACKUP_PASSPHRASE`.
- Disks whose mountpoint has a space (a USB drive under `/media`) are found,
  by name and with `DISKS=auto`.
- CPU use on virtual machine hosts no longer reads low: guest time was
  counted twice.
- Update counts beyond a million are capped instead of dropping the group;
  a status marker before a failed unit's name is not taken for the name.
- An agent that starts before its hub (at boot) or meets a hub that is
  restarting tries again after 5, 10, 20 s… instead of a whole interval
  later, so the dashboard is not empty for a minute.
- A source the agent cannot read (missing, or denied as `/proc/stat` is on
  Android) now gives null for its group instead of failing the whole tick.
- The settings panel is tidier: sections are separated, fields have captions
  and line up, every button and checkbox matches the page (also in dark
  mode), and nothing is squeezed on a phone. CI checks it at 390 and 1280 px.
- Password fields in settings look like the other fields.
- Long values (load, sensors, network totals) wrap instead of spilling out of
  narrow panels on phones and tablets.
- Browsers check for a newer page and style files on every load
  (`cache-control: no-cache`), so an upgrade shows at once.
- Without vnStat and `NET_IFACE`, the network panel disappeared; the agent
  now takes the interface of the default route, and the panel shows the live
  rate with a hint to install vnStat for history.
- Temperatures came only from a fixed list of chips (no `acpitz`, NVMe,
  `drivetemp`, `amdgpu`); every chip is read now and the CPU stays the
  headline. `servitals-agent` suggests `lm-sensors`.
- Agent and admin secrets: `/etc/servitals/agent.env` (`HUB_HEADERS` tokens,
  proxy passwords) is root-only (0600), also an existing one on upgrade;
  `hub.env` is private from its first byte, also when `restore --etc` creates
  it. Node secrets and password hashes no longer reach the command line of
  `sed`, `grep` or `jq`, where any local user could read them (`node rotate`,
  `restore`, `passwd`, `servitals-agent link`, `install-local.sh`).
- `servitals-ctl unban` or `whitelist` with a damaged file left it empty; a
  failed update now leaves the file as it was.
- A package upgrade paired the hub's own agent again after
  `servitals-agent unlink`.
- A mountpoint with a backslash in its name was not found under gawk or
  busybox awk; the agent picks the network interface again when its interface
  goes away, and reads mountinfo once per tick for disks and I/O.
- `build-deb.sh` and `autopkgtest.sh` stopped without a word when the last
  listed source file was missing.
- A browser that picked its own style, mode or density can go back to the
  hub's default: each list in settings starts with "hub default".
- A refused answer from the server list (a ban, 403) said "hub unreachable";
  it now says the hub refused this browser, and a login page there says the
  session ended. A late server list no longer draws over a newer one.
- The header's alert count left in servers hidden from the fleet.
- A fifth card number was dropped without a word on save; with four ticked
  the others cannot be ticked and say why.
- Export downloads a `servitals-settings.json` file instead of showing a text
  box; import refuses a file over 512 KB before reading it. Neither a copy
  saved in the browser nor an export carries the hub's `_managed` list.
- The installed app (no browser reload button) shows a `[reload]` key while
  the hub cannot be reached or the session ended.
- The offline worker kept every page query (`/?kiosk=1`...) as its own copy
  and saved them outside `waitUntil` with no error handling; the page is now
  kept once, as `/`.
- History time labels read in minutes, with the date when the points span
  days; iowait and pressure scale to their own highest value instead of
  0-100. A container series offers 1h and 24h only (the longer ranges say
  containers keep 24 hours).
- Small page fixes: a share that rounds to 0.0 or 10.0 reads 0% or 10%; a
  forecast with a bad date shows a dash, not `day.NaN`; the thermal unit
  shows before the first snapshot; a wrapped disk rate line no longer starts
  with "·"; a process row's title gives its whole name; battery colours
  follow "discharging" in any case; the fleet card's reboot mark comes from
  the dictionary.
- Settings → panels: each panel's box now reads "shown" or "hidden", and a
  screen reader hears which panel it is ("show memory on the dashboard"). A
  hint above the list says to untick a panel to hide it. A panel that a
  conf.d file manages is now marked like the other managed settings.
- A conf.d file that sets the history, processes, system or hardware panel,
  or the iowait, updates or battery card number, is no longer skipped whole.
- An open alerts view is fetched and redrawn at most every 30 s while the
  page refreshes. It used to be redrawn on each of up to 15 polls, which took
  the focus off its buttons. Refreshing by hand still reloads it at once.
- The weather no longer shows the old places' forecast for 10 minutes after
  the places change and a fetch fails. A slow older answer no longer paints
  over a newer one.
- A kiosk screen that wakes reads config.json again at once.
- Escape closes settings or alerts while the focus is in a field.
- Closing settings after an import and a reset keeps the reset.
- Messages in the toast are read out by screen readers, and each dialog's
  [esc] close can be reached with the keyboard.
- Export waits a second before releasing the file, so browsers that start
  the download late still get it.

### Security
- The hub never writes through a link planted in its state directory: atomic
  writes (nodes, admin login, state, history files) use a random temp name
  created exclusively, first-start files are created only where nothing is,
  and the audit and alert logs and history rings are opened with O_NOFOLLOW.
- DNS rebinding from a browser on the hub's own host: a request under an
  outside name passes the name check only because a proxy on this host (a
  tunnel) may have sent it, and then the address in its `X-Forwarded-For` is
  never whitelisted: its logins are counted and banned, container controls
  and revoking refused. A tunnel under a public name keeps working; a local
  proxy serving the LAN under such a name needs the name in `ALLOWED_HOSTS`.
- A wrong current password on the account form counts like a login guess
  for a burst too: guesses still being checked count against `MAX_FAILS`.
- A save from the page takes a `$SERVITALS_NOTIFY_*` name only where the
  same channel (id and type) already had it, sending where it sent; a new
  one is set in `channels.json` by hand. A page session could point a new
  channel, a channel of another type or a moved one at its own server with
  another channel's token from the environment.
- A server URL's `user:password@` (ntfy, Gotify, Telegram, Pushover, Matrix,
  Apprise API) is shown to the page with the password masked, and kept on a
  save while the rest of the URL stays the same; it was shown in clear.
- `servitals-ctl` and the packages, running as root, no longer follow links
  that the hub's user (which owns `/var/lib/servitals`) can put there: the
  daily backup unit and `backup enable` chmodded and chowned `backups`
  through a link (`backups -> /etc` made `/etc` 0700 every day), and now
  refuse a `backups` that is a link or not root's with mode 0700
  (`servitals-ctl backup prepare` replaces `install -d` in the unit). A
  dangling `whitelist.txt` link no longer makes root create the file it
  names. Rewrites in the state directory (`whitelist`, `unban`, `passwd`,
  `import-docker`, `rotate`) create their temp file exclusively and set its
  mode and owner through the open file. `node` commands and the package's
  postinst change the owner of a link, not of its target, and pair the local
  agent from `local-agent.env` only when that is a plain file.
- Purging the package also removes `/var/lib/servitals.before-restore-*`
  and `/var/lib/servitals.restore-*`, which hold the admin hash and the
  node secrets.
- A retried link poll after approval gets the same answer for 10 minutes
  (the agent's reply may have been lost) instead of `410`, which left a
  linked server the agent never knew about.
- Logout answers `Clear-Site-Data: "cache"`, so the browser drops the hub's
  files from its HTTP cache (over HTTPS or on localhost). The offline copy the
  service worker keeps is still removed by the page's logout script.
- A login or save must use one of the hub's names: PUBLIC_URL's, one in the
  new `ALLOWED_HOSTS`, an IP address, localhost or a local name (`nas`,
  `nas.local`, `.lan`, `.home`, `.home.arpa`, `.internal`, `.intranet`,
  `.localdomain`, `.corp`, `.fritz.box`). A page on a name an attacker
  points at the hub (DNS rebinding) can no longer log in from a LAN
  browser, where failed logins are never blocked. A proxy on the hub's own
  host (a tunnel, nginx) chooses its names itself; another trusted proxy's
  forwarded name is checked. If you open the dashboard straight under
  another name, add it to `ALLOWED_HOSTS`.
- The dashboard runs under a strict Content-Security-Policy (spec 10.5): no
  inline script, no inline styles, only the hub itself and the weather service
  (`api.open-meteo.com`, `geocoding-api.open-meteo.com`). The page is now
  `index.html` (markup), `app.css`, `boot.js` and `js/app.js`; the settings
  panel (`js/settings.js`) loads when first opened. Login, ban and `/link`
  pages run no script at all. Docker's nginx sends the same policy.
- An address that keeps failing agent authentication gets `429` for a
  minute. The last accepted request time per node survives a hub restart,
  so captured requests cannot be replayed after it.
- Login guesses sent at the same time no longer get past the ban: checks
  still running count against the tries left, a guess over that answers
  `429`, and a right password checked while its address was banned gets no
  session. At most 32 password checks wait for a slot; more answer `503`.
- A failed login counts for 24 hours, then it is forgotten. `fails.json` and
  `bans.json` are written atomically, so a crash mid-write cannot lift bans.

## [0.1.0] - 2026-09-26

### Added
- Ubuntu packages `servitals` and `servitals-agent` (noble, resolute) with a
  random first password in `/var/lib/servitals/initial-password`, the local
  agent paired on install, man pages, and autopkgtests.
- Change the admin name and password under settings → login or with
  `servitals-ctl passwd [--user NAME]`; both end every other session.
- Native install without Docker: hardened systemd units, `_servitals` and
  `_servitals-agent` system users, `/etc/servitals/*.env`, and
  `packaging/install-local.sh`.
- The gateway serves the page itself when `UPSTREAM` is unset.
- Agent protocol v1: the agent pushes signed snapshots to
  `/api/v1/agent/push` and waits on `/api/v1/agent/wait`; the dashboard's
  refresh wakes it.
- `servitals-agent` CLI (`run`, `test`, `docker enable|disable`) and
  `servitals-ctl docker enable|disable`.
- Metric groups can be turned off with `COLLECT_<GROUP>=0`.
- `DISKS=auto` (now the default) finds every real disk and network
  filesystem; disks without a label show a short default name.
- `servitals-ctl import-docker <dir>` and `install-local.sh --import-docker`
  bring a Docker install's login, settings, whitelist and disks to a native
  install. The installer asks for the admin name (default: the user who ran
  sudo) and prints it at the end.
- Product name, version and source link in the dashboard footer, and a
  one-time notice after an update. The version is shown only after login.
- scrypt password hashes (`bin/servitals-ctl hash-password`).
- `bin/servitals-ctl` for bans, unban, whitelist and password hashing.
- License: AGPL-3.0-or-later.

### Changed
- The admin login can live in `STATE_DIR/admin.json`, which wins over
  `AUTH_USER`/`AUTH_PASS_HASH`.
- The systemd units are hardened further: `systemd-analyze security` rates
  them 1.4 (hub) and 1.5 (agent), down from 7.8 and 7.9.
- State lives in `STATE_DIR` (`/var/lib/servitals` natively, `./data` in
  Docker); `config.json` moves there from `www/`.
- The agent lists containers through the Docker API with `curl` and reads
  their CPU from cgroup counters (no Docker CLI, no `docker stats`).
- Default agent heartbeat is 60 s (was 300 s).
- Renamed from systemdashboard to **servitals**. The session cookie is now
  `sv_session`, so everyone logs in once after upgrading.
- Source tree: `auth/` is now `hub/`, `collector/` is now `agent/`. Compose
  services are `gateway`, `web` and `agent`.
- Proxy headers are trusted only from `TRUSTED_PROXIES` peers, using the
  rightmost `X-Forwarded-For` entry. `TRUST_PROXY` is deprecated.
- Logs are structured (logfmt or JSON) with levels; security events also go
  to `data/audit.log`.

### Fixed
- A cifs share mounted over autofs was reported as autofs.
- A dead network share in `DISKS` could hang the agent.
- `DISKS` entries that are not mounted repeated the parent filesystem;
  they now show "not mounted".

### Security
- Fixed: a client that could reach the port directly could fake a LAN address
  with a forwarding header, skipping lockout and getting container controls.
- Fixed: an empty `AUTH_PASS` allowed logging in with an empty password. The
  gateway now refuses to start without a password.
- Fixed: logout and control requests could be triggered by other sites. They
  now require a same-origin `Origin` header, and logout is POST-only.

### Upgrading a Docker install
1. `docker compose down` in your install directory.
2. Pull the new version, then copy `docker-compose.example.yml` over your
   `docker-compose.yml` again and re-apply your own edits.
3. In `.env`, remove `TRUST_PROXY`. If a proxy in another container reaches
   the gateway, set `TRUSTED_PROXIES` to its address.
4. Optionally replace `AUTH_PASS` with `AUTH_PASS_HASH` from
   `bin/servitals-ctl hash-password`.
5. The gateway needs the new `LOCAL_HUB_URL` and `WWW_DIR` lines and the
   `./www:/www:ro` mount, and the agent service and `volumes:` block are new:
   take the whole `services:` section from the example.
6. `docker compose up -d --build`. `data/` is kept; `www/config.json` moves
   into it on the first start.
