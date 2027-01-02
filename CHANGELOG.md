# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.0] - 2027-01-02

### Added
- "log out everywhere" in settings → login ends every session on every
  device, this browser too (`POST /__ctl/logout-all` raises the login
  generation). The name and password stay. `[logout]` still ends only the
  session in the browser it is pressed in.
- Watch several servers: `servitals-ctl node add|list|rename|revoke` and
  `servitals-agent join|status`. The dashboard shows a fleet grid and node
  tabs once there is a second server; container controls stay on the hub's
  own host. Server names refuse control characters, bidi marks and
  zero-width spaces (zero-width joiners stay, for emoji).
- Link a server by code on HTTPS hubs: `servitals-agent link https://hub`
  prints a short code, a person approves it on the hub's `/link` page, and the
  agent joins with a secret it made itself (RFC 8628 pattern).
  `servitals-agent unlink` forgets the hub again.
- `HUB_HEADERS` (for example a Cloudflare Access service token) and
  `HUB_CA_FILE` for agents; `docs/networking.md`.
- Alerts (spec 8.1, 8.2): the hub judges the default rules on each push and
  once a minute: node offline, disk full and critical, memory, cpu,
  temperature, a container that stopped, failed units, a needed reboot and
  security updates. Each fires after its time (counted only over pushes
  while the server is online), resolves past its clear value (no flapping),
  repeats daily while it lasts, and stays quiet while its node is offline or
  the rule or node is muted. State and the last 1000 events live under the
  state directory's `alerts/`. `GET /__ctl/alerts` lists what is firing and
  what happened; `POST /__ctl/alerts/mute` mutes a rule or a node.
- Alerts on the page (spec 10.1): the header, the node tabs and the fleet
  cards carry a badge with each server's firing alerts, coloured by the
  worst. `[a]` opens the alerts view: what is firing, the mutes still
  running and the last 50 events, with why an event stayed quiet. A rule or
  a server is muted from there for an hour, a day or a week, and unmuted.
- Alert rules (spec 8.1): the alerts view's "rules" tab changes a default
  rule's threshold, time, clear value and severity, or turns it off; adds
  rules of one's own on any metric the defaults watch, for all servers, one
  server or a tag, and optionally one disk or container; and sets per-server
  or per-tag overrides (another threshold, or off; a server's own wins over
  its tag's). Turning "offline" off for a laptop or phone stops it paging.
  Rules are kept in the state directory's `alerts/rules.json`, checked on
  save, and applied at once; `GET` and `POST /__ctl/alerts/rules`. A save
  made from a copy another tab has saved over since is refused (409) and the
  page offers to reload.
- Alert channels (spec 8.3, 8.4): ntfy, webhooks (JSON, signed with
  `X-Servitals-Signature` when a secret is set), Gotify, Telegram, Discord,
  Slack, Microsoft Teams (a Workflows webhook), Pushover, Matrix, email and
  Apprise each get the alerts at or above their minimum severity. Quiet hours
  hold warnings (critical always goes through) and send one summary of what
  still fires when they end; info events go to one digest a day at 07:00. A
  failed send is tried again after 2, 10 and 30 s, then logged as
  `alert.notify_failed`; what waits to be sent survives a restart
  (`notify-state.json`, at most 100 per channel). The alerts view's
  "channels" tab adds, edits, tests and removes them, sets each one's level
  and whether it gets the digest, quiet hours and the digest's time, and
  shows each one's last send or error. Secrets stay masked, a URL's
  `user:password@` too, which is sent as Basic auth and never in the request
  line; a name in a message cannot ping (Discord) or link (Slack). Channels live in the state
  directory's `alerts/channels.json` (mode 0600); `GET` and
  `POST /__ctl/alerts/channels`, `POST /__ctl/alerts/channels/test`.
- Email over SMTP with STARTTLS or TLS (the server's certificate checked, a
  login only over TLS; plain SMTP only to a relay on the hub's own host), from
  a small client of the hub's own (`hub/lib/smtp.js`); a new email channel
  starts at critical. Apprise reaches everything else, through an Apprise API
  or the `apprise` command (`Suggests: apprise`), which gets the URLs in its
  environment, never on its command line.
- Phone notifications (Web Push, spec 8.5): settings has "enable
  notifications" for each phone or computer; alerts then arrive as system
  notifications, one per alert, and a tap opens that server's view. Enabling a
  device adds a "phone notifications" channel (warning and up) when there is
  none; settings lists the devices, each with "remove". VAPID keys
  (`vapid.json`) and subscriptions (`push-subscriptions.json`) live in the
  state directory (0600); expired subscriptions are removed. The encryption
  (aes128gcm) and the VAPID signature use Node's crypto only and are tested
  against RFC 8291's test vector. Needs HTTPS: `docs/networking.md` explains
  how; `VAPID_SUBJECT` can be set in `hub.env`. `servitals-ctl rotate vapid`
  makes new keys; each device then enables notifications again.
- Outbound proxy (spec 8.4): every call the hub makes goes through
  `HTTPS_PROXY` / `HTTP_PROXY` from `hub.env` unless `NO_PROXY` says
  otherwise, with a `CONNECT` tunnel for HTTPS.
- History (spec 7): the hub keeps every node's series (cpu, memory, swap,
  temperature, load, iowait, pressure, network, each disk's use and I/O,
  each container) in ring files under the state directory's `history/`:
  1-minute points for 24 h, 10-minute for 7 days and hourly for 90 days,
  each with average, low and high (containers: 1-minute averages for 24 h
  only). About 2 MB per node; written every minute and on stop, so a restart
  loses nothing. `GET /__ctl/history?node=&series=&range=1h|24h|7d|30d|90d`
  answers the page; `series=list` names a node's series. A revoked node's
  history goes, and a series silent for 90 days is swept. A mount longer than
  128 characters is named, here and in alerts, by its first 119, `~` and 8
  hex digits of a hash of the whole mount.
- History graph (spec 10.1): a "history" panel in each node's view charts
  any of its series over 1 h, 24 h, 7 d, 30 d or 90 d (containers 1 h and
  24 h): the average line, the low-high band, and gaps shaded.
- Hardware (spec 9): a new panel shows fan speeds (a named fan that stopped
  in red), voltages and each battery under their combined charge, from hwmon
  and `/sys/class/power_supply`; it hides on hosts with none. Fleet cards can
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
  device reads and writes, from `/proc/diskstats` (LVM, dm and btrfs too;
  network shares and zfs have no block device and show none).
- Waiting shows (spec 9): the cpu panel adds iowait and steal (time the cpu
  sat idle waiting on disk, and time a hypervisor took) and the kernel's
  pressure stall information for cpu, memory and io. A server stuck on its
  disk no longer looks idle at "11% cpu". Fleet cards can show iowait.
  `COLLECT_PRESSURE=0` in `agent.env` turns pressure off.
- Backups and rotation (spec 17): `servitals-ctl backup [--encrypt]`
  (AES-256-GCM with a scrypt key; a changed backup is refused;
  `SERVITALS_BACKUP_PASSPHRASE` without a terminal), `restore [--etc]`
  (stops and starts the hub and checks both; `--stopped` for a hub stopped
  by hand, as on Docker; the 3 newest copies of the replaced state are kept,
  and purging the package removes them), daily backups on a timer
  (`backup enable`, 7 kept), `node rotate <id|--all>` (the old secret works
  for 24 hours), `rotate session-key`; `docs/backup.md`. The backups
  directory (`/var/lib/servitals/backups`) must be root's with mode 0700 and
  not a link, or backups refuse to use it.
- Config as code (spec 12): `/etc/servitals/conf.d/*.json` (or `CONFD_DIR`
  in `hub.env`; Docker mounts `./conf.d`) sets dashboard defaults and server
  tags or names, keyed by a server's id or name; `fleet.pinned` and
  `fleet.hidden` take names too. File values win and show as "managed by
  file"; a bad file is skipped whole and logged; `servitals-ctl config check`
  reads the same directory as the hub.
- Customize (spec 10.4): units (°C/°F, 1024/1000 sizes, bits or bytes per
  second, 12/24 hour clock); rename, tag, pin, hide and revoke servers from
  settings; sort and group the fleet and choose the numbers on its cards;
  panels and sizes per server; up and down buttons for the panel order;
  import settings from an exported file (servers named, not by id, are
  matched by name).
- Styles: phosphor, e-ink, high contrast, nord, gruvbox, dracula,
  catppuccin and solarized join classic and 8bit. Each loads only when chosen
  (at most 3 KB); text contrast is checked for every style and mode.
- Mode switch with a system setting (the default), density (compact,
  comfortable, large), a hub-wide default for each (a browser can go back to
  it with "hub default"), and kiosk mode (`/?kiosk`). An open page picks up
  a change to the hub's settings within 5 minutes, and at once when shown
  again.
- Every word servitals shows comes from one dictionary, `hub/lib/i18n.js`
  (spec 10.3): the dashboard, its settings and the hub's login, blocked and
  link pages. English only for now; a translation is a copy with the values
  changed. The settings panel lists the panels by their titles, not their ids.
- Install servitals on a phone or desktop (spec 10.3): a web app manifest,
  icons and a service worker that keeps an offline copy of the page (network
  first; data and API answers are never cached). Over HTTPS (or on the hub
  itself) only; logging out removes the copy.
- CI takes screenshots of every style and mode and fails on page errors.

### Changed
- Agent protocol: snapshots are fully validated (schema 1); agents send
  counters and the hub derives network rates, container CPU and the trend.
  Snapshot `ts` is in milliseconds. Upgrade the hub and its agents together:
  the hub refuses snapshots from older agents (`invalid_snapshot`). With
  Docker, rebuild both images (`docker compose up -d --build`).
- An optional group in a snapshot that is invalid (a glitched sensor, a bad
  value) is left out, named in the reply and logged (once an hour at most
  while the same groups fail), instead of the whole push being refused with
  422. Only a bad `schema`, `ts`, `interval` or `host` still refuses it.
- The agent stops asking a hub that no longer knows it (`unknown_node`) and
  resends a too-large snapshot without its lists.
- Logins and saves are refused under a name the hub does not know; if you
  open the dashboard under a name that is not local, add it to the new
  `ALLOWED_HOSTS` (see Security).
- The page follows the system's light or dark setting until someone picks a
  mode (it used to start dark). The 8bit style moved out of the page into
  `styles/8bit.css`; its light colours are darker so text stays readable.
- The page is split into files under a strict Content-Security-Policy (see
  Security). Each file the page loads carries the build's id (`?v=<id>`) and
  every file is sent with `cache-control: no-cache`, so an upgrade replaces
  the whole page at once (native and package installs; Docker's nginx serves
  the files as they are); a page left open across an upgrade reloads when it
  first opens settings. The start log line names the build.
- The settings panel is tidier: sections are separated, fields have captions
  and line up, every button, checkbox and password field matches the page
  (also in dark mode), and nothing is squeezed on a phone. Each panel's box
  reads "shown" or "hidden", with a hint to untick a panel to hide it.
- Export downloads a `servitals-settings.json` file instead of showing a
  text box.

### Fixed
- `servitals-ctl restore` of a plain (gzip) backup no longer prints
  "warning: command substitution: ignored null byte in input".
- `install-local.sh` tells an upgraded install whose hub.env has no
  `ALLOWED_HOSTS` line which names need one (a Tailscale `*.ts.net` name,
  for example); IP addresses, local names, PUBLIC_URL and a tunnel on the
  host work as before.
- Hiding a panel now sticks: closing settings without saving (Escape, close,
  a tap beside the panel) puts back what was saved instead of keeping the
  unsaved layout until a reload, and asks first when something changed. The
  save bar stays in sight at the bottom of settings and says when changes are
  not saved yet. Each panel also has its own small hide button, which saves at
  once; settings → panels shows it again.
- Closing the alerts view with a rule or a new channel not saved asks first.
- An alert threshold its metric can never reach (disk full at 150 %) is
  refused when saved, with the range in words; the boxes carry it too.
- A kiosk screen on a phone or the installed app has a way out: a tap shows a
  small "leave kiosk" button for a few seconds.
- The installed app opened offline on a server's view says the hub is
  unreachable, not "connecting…" for ever.
- Dialogs keep the keyboard: the focus moves into one when it opens, Tab stays
  inside, and the focus goes back to what opened it. The services sort and
  "more", the network's 30d / 24h and the fleet cards answer Enter and Space.
- Reset to defaults asks first and says that nothing more needs saving.
- Why a channel or rule save failed stays beside the form, with the box the
  hub named marked; "change login" with nothing typed says what is missing.
- Empty world clocks and weather panels say how to add one and open settings
  there; with no channels the alerts view says alerts are sent nowhere yet.
- Clearer words: the mode key reads "system mode", containers read "3/3
  containers up", the container controls note is in plain words, a blank
  "clears at" says what it means, and the [r]-style key hints are left out on
  touch screens.
- Settings refuse a refresh or kiosk time out of its range (a kiosk every 1 s)
  instead of saving it changed; the fields say their range.
- An alert rules or channels file edited by hand while the hub runs is no
  longer overwritten by the next save from the page: the hub reads it again
  and the page is told it changed since it was loaded.
- The agent no longer fails a tick on a host with ~700 containers or hundreds
  of ZFS datasets (a group over the 128 KiB a command-line argument holds now
  goes through a file), nor when one source cannot be read (`/proc/stat` on
  Android) or one group's output is not valid JSON: that group alone is null.
- An agent that starts before its hub (at boot) or meets a hub that is
  restarting tries again after 5, 10, 20 s… instead of a whole interval
  later.
- CPU: use on virtual machine hosts no longer reads low (guest time was
  counted twice); total and per-core usage are null on the first tick and
  after a reboot, instead of a 0% that read as idle.
- Temperatures came only from a fixed list of chips (no `acpitz`, NVMe,
  `drivetemp`, `amdgpu`); every chip is read now and the CPU stays the
  headline. `servitals-agent` suggests `lm-sensors`. A sensor value too long
  for bash arithmetic is dropped, not wrapped into a plausible temperature.
- Disks: mountpoints with a space (a USB drive under `/media`) or a
  backslash are found; a mount listed twice in `DISKS` is reported once; a
  cciss device is named `cciss/c0d0p1`.
- Without vnStat and `NET_IFACE`, the network panel disappeared; the agent
  now takes the interface of the default route (again when it goes away),
  and the panel shows the live rate with a hint to install vnStat for
  history.
- A malformed weather place or clock in `config.json` is dropped when it is
  saved and served, so one bad entry can no longer make the settings panel
  unopenable.
- The weather no longer shows the old places' forecast for 10 minutes after
  the places change and a fetch fails, nor lets a slow older answer paint
  over a newer one; a forecast with a bad date shows a dash.
- Requests: bodies are decoded once, so non-ASCII text split across network
  chunks is no longer saved as `�`; every JSON save that is too large answers
  `413` and closes the connection; a malformed session cookie or container
  name answers 400 or the login page instead of 500; a Docker or upstream
  answer cut off midway ends the page's request instead of leaving it
  hanging.
- A symlinked directory in the page's files that leads back into one above it
  no longer stops the hub at start (`www_missing`); at shutdown, kept-alive
  connections of answered long polls close.
- A save that gets the login page back (the session ended) or a proxy's page
  says so, never "saved"; an ended session reads "logged out" in the login
  form.
- Dashboard: Enter on a focused cancel or close in the confirm dialog no
  longer confirms a container stop; a snapshot without the cpu's load or
  usage still draws every panel; sensors and vnStat bars without a label or
  value read a dash, not "undefined" or "NaN"; the thermal unit shows before
  the first snapshot; long values wrap instead of spilling out of narrow
  panels; a container row keeps the keyboard's focus across a refresh.
- Keyboard and screen readers: the header controls, the container row that
  shows its controls (with `aria-expanded`), the weather and clock removers
  and the place search's answers are buttons; Escape closes settings while
  the focus is in a field; toast messages are read out and each dialog's
  [esc] close can be reached with the keyboard.
- `servitals-ctl unban` or `whitelist` with a damaged file left it empty; a
  failed update now leaves the file as it was, and `whitelist` no longer
  joins the new address to a last line without a newline. A `MAX_FAILS` that
  is not a whole number from 1 falls back to 3 with a warning instead of
  switching the lockout off.

### Security
- Failed logins and bans count an IPv6 address by its /64 (link-local and
  unique local addresses one by one): a host with a whole
  /64 got `MAX_FAILS` guesses per address before, so a ban never stopped it.
  `servitals-ctl unban` takes any address of a banned /64 (or the /64); old
  bans of an exact IPv6 address still hold and are lifted the same way;
  `servitals-ctl whitelist` of one address no longer lifts its /64's ban. Bans
  and failures are kept in memory (read again when `bans.json` or
  `fails.json` changes; one that does not parse is logged and not written
  over), at most 10,000 of each (expired, then timed, then the oldest
  permanent bans dropped first; logged as `auth.state_trimmed`): a huge
  `bans.json` no longer slowed every request. 30 failed logins across all
  addresses within a minute pause remote logins (429) until the oldest is a
  minute old (`auth.slowdown`; `LOGIN_SLOWDOWN`, 0 for off); whitelisted LAN
  clients are not affected.
- Host check against DNS rebinding: a login or save must use one of the
  hub's names: PUBLIC_URL's, one in the new `ALLOWED_HOSTS` (comma or space
  separated, a port or brackets allowed), an IP address, localhost or a local
  name (one label, or `.local`, `.lan`, `.home`, `.home.arpa`, `.internal`,
  `.intranet`, `.localdomain`, `.corp`, `.fritz.box`). A page on a name an
  attacker points at the hub can no longer log in from a LAN browser, where
  failed logins are never blocked. A trusted proxy's forwarded name is
  checked too; only a trusted proxy on the hub's own host (loopback, such as
  a tunnel) may pass another name, and a request that relies on that is never
  whitelisted: its logins are counted and banned, and container controls and
  revoking are refused. A proxy on the hub's host that serves the LAN under
  such a name needs the name in `ALLOWED_HOSTS`.
- Login guesses sent at the same time no longer get past the ban, on the
  login form and the account form's current password: checks still running
  count against `MAX_FAILS`, a guess over that answers `429`, and a right
  password checked while its address was banned gets no session. At most 32
  password checks wait for a slot; more answer `503`. A failed login counts
  for 24 hours, then it is forgotten. `fails.json` and `bans.json` are
  written atomically, so a crash mid-write cannot lift bans.
- The hub never writes through a link planted in its state directory: atomic
  writes (nodes, admin login, state, history files) use a random temp name
  created exclusively, first-start files are created only where nothing is,
  and the audit and alert logs and history rings are opened with O_NOFOLLOW.
- `servitals-ctl` and the packages, running as root, no longer follow links
  that the hub's user (which owns `/var/lib/servitals`) can put there: a
  dangling `whitelist.txt` link no longer makes root create the file it
  names; rewrites in the state directory (`whitelist`, `unban`, `passwd`,
  `import-docker`, `rotate session-key`) create their temp file exclusively
  and set its mode and owner through the open file; `node` commands and the
  package's postinst change the owner of a link, not of its target, and pair
  the local agent from `local-agent.env` only when that is a plain file.
- The package installed `/etc/servitals/hub.env`, with the admin's password
  hash, readable by every local user; it is 0640 root:_servitals now, also
  after an upgrade that keeps an edited file. `/etc/servitals/agent.env`
  (`HUB_HEADERS` tokens, proxy passwords) is root-only (0600), also an
  existing one on upgrade.
- Node secrets and password hashes no longer reach the command line of
  `sed`, `grep` or `jq`, where any local user could read them (`node rotate`,
  `restore`, `passwd`, `servitals-agent link`, `install-local.sh`).
- A channel setting `$SERVITALS_NOTIFY_<NAME>` is read from the hub's
  environment (no other name, so the hub's own settings never leave it). A
  save from the page keeps such a name only where the same channel (id and
  type) already had it and its server, URL or mail host did not change;
  otherwise the value itself is typed, or the name set in `channels.json` by
  hand, so a page session cannot send another channel's token to a server of
  its choosing.
- The dashboard runs under a strict Content-Security-Policy (spec 10.5): no
  inline script, no inline styles, only the hub itself and the weather service
  (`api.open-meteo.com`, `geocoding-api.open-meteo.com`). The page is now
  `index.html` (markup), `app.css`, `boot.js` and `js/app.js`; the settings
  panel (`js/settings.js`) loads when first opened. Login, ban and `/link`
  pages run no script at all. Docker's nginx sends the same policy.
- An address that keeps failing agent authentication gets `429` for a
  minute. The last accepted request time per node survives a hub restart,
  and a captured request sent again while the original is still in flight is
  refused, so captured requests cannot be replayed.
- Logout answers `Clear-Site-Data: "cache"`, so the browser drops the hub's
  files from its HTTP cache (over HTTPS or on localhost); the page's logout
  script still removes the service worker's offline copy.
- Web Push keys are always 32 bytes; one key pair in 256 lost a leading zero
  byte, which the hub refused at its next start, turning push off. Such a
  file still loads.
- Fixed: a backup, which runs as root, could copy a file from outside the
  state directory into the archive (`/etc/shadow`, say) when the hub's user
  named a directory with a newline next to a link; a restore then gave it to
  the hub's user. Names are now read NUL-separated, a name with control
  characters is skipped with a warning, and each file is copied only when the
  file opened is where its name says, inside the state directory, with no
  link on the way. A restore refuses a backup holding such a name, and checks
  each member's whole name, spaces included.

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
