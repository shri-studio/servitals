# servitals agent protocol, version 1

This is the contract between an agent and a hub. The bash agent, any later
agent, the self-hosted hub, the hosted service and the relay all implement
it; `test/agentsig.test.js` (the hub) and `test/agent-push.test.js` (the bash
agent) check them against the vectors at the end of this file.

## 1. Transport

- HTTP/1.1 over TCP. HTTPS whenever the hub is reached over the internet.
- JSON bodies, UTF-8, `Content-Type: application/json`.
- The agent only makes outbound requests. The hub never connects to agents.

## 2. Credentials

- **Node id:** 12 characters from the RFC 4648 base32 alphabet, lowercase
  (`a-z2-7`), random. For relayed nodes the id seen upstream is
  `<relay-id>/<node-id>`.
- **Node secret:** 32 random bytes, written as 64 lowercase hex characters.
- **Join string:** `<node-id>:<secret-hex>`, shown once by the hub.
- The secret never appears in a request. It is only used as the HMAC key.
- Agent API requests carry no query string; the hub rejects one that does.
- The size limit for a request body is 256 KiB. The hub stops reading a body
  at the limit and answers `413` without buffering the rest.

## 3. Request headers

Every request carries:

| header | value |
| --- | --- |
| `X-Servitals-Proto` | protocol version, `1` |
| `X-Servitals-Agent` | agent name and version, for example `bash/1.0.0` |
| `X-Servitals-Node` | node id |
| `X-Servitals-Ts` | Unix time in milliseconds, decimal |
| `X-Servitals-Sig` | signature, 64 lowercase hex characters |

## 4. Signature

```
body_hash = lowercase_hex(SHA-256(raw request body bytes))   # empty body: SHA-256 of ""
message   = METHOD + "\n" + PATH + "\n" + TS + "\n" + body_hash
signature = lowercase_hex(HMAC-SHA256(key = secret bytes, message))
```

- `METHOD` is upper case. `PATH` is the request path without query string,
  exactly as sent (`/api/v1/agent/push`). `TS` is the `X-Servitals-Ts`
  value as sent.
- The hub compares signatures in constant time.

### 4.1 Hub checks, in this order

1. `X-Servitals-Proto` is supported, else `426`.
2. The node id is known and not revoked, else `401 unknown_node`.
3. `|hub_now_ms − TS| ≤ 120000`, else `401 clock_skew` (the reply includes
   the hub's time so the agent can log the offset).
4. `TS` is greater than the last accepted `TS` for this node **on this
   endpoint** (push, wait and relay wait are tracked separately, because an
   agent's wait and push run concurrently), else `401 replay`.
5. The body is within the size limit, else `413`.
6. The signature matches, else `401 bad_signature`.
7. For push: the required parts (`schema`, `ts`, `interval`, `host`) validate
   against the snapshot schema, else `422 invalid_snapshot` with the first
   failing path. An optional group that fails is left out and the rest is
   stored: the reply is `200 {"ok": true, "dropped": ["$.fans[0].rpm"]}` with
   the first failing path of each group left out, and the hub logs each new
   set once per node.

Only after all checks pass does the hub store the new last `TS`.
During a secret rotation's overlap window, the hub accepts a signature made
with either the old or the new secret.

### 4.2 Reply signature

Every `2xx` reply from the hub carries `X-Servitals-Sig`:

```
reply_message = "reply" + "\n" + request TS + "\n" + lowercase_hex(SHA-256(reply body))
reply_sig     = lowercase_hex(HMAC-SHA256(secret, reply_message))
```

The agent ignores any `2xx` reply whose signature does not match, and treats
it like a network error. A `204` has an empty body.

## 5. Endpoints

### 5.1 `POST /api/v1/agent/push`

- Body: one snapshot (section 6).
- `200 {"ok": true}` when stored; `200 {"ok": true, "dropped": [...]}` when an
  optional group failed validation and was left out (rule 7).
- `429` when the node pushes more often than once per 5 seconds;
  `Retry-After` gives seconds.

### 5.2 `GET /api/v1/agent/wait`

- Long poll. The hub holds the request up to 55 seconds, or up to the value
  of the optional `X-Servitals-Wait` request header (whole seconds, clamped
  to 5..55) for agents behind proxies that drop idle connections. The header
  is not part of the signature; it can only shorten the hold.
- `200 {"sample": true}` when someone asked for fresh data.
- `204` when the time ran out.
- A new wait from a node that already has one open replaces it: the older
  request is answered with `204`. A reconnecting agent is never locked out.
- After `200` the agent samples, pushes, and opens a new wait. After `204` it
  opens a new wait at once. After an error it backs off 5 s, doubling to at
  most its heartbeat interval.

### 5.3 Code-based linking

Unsigned (the agent has no node id yet). JSON bodies of at most 2 KiB.

HTTPS only, else `403 https_required`: the connection itself is TLS, or comes
from a trusted proxy whose `X-Forwarded-Proto` says `https`, or, only with
`LINK_ALLOW_LOOPBACK=1` (tests), comes straight from the hub's own host with no
forwarding header at all (a local proxy that adds none looks the same, so this
is off by default). An `https://`
`PUBLIC_URL` alone is not enough, because the request itself may still have
travelled as plain HTTP. Pending requests live in the hub's memory; a hub
restart expires them.

`POST /api/v1/link/start`

```jsonc
// request
{ "secret": "<64 hex chars, generated by the agent>", "host": "nas",
  "os": "linux", "agent": "bash/1.0.0" }
// 200
{ "device_code": "<43 chars base64url>", "user_code": "WXKP-4M7R",
  "verify_url": "https://servitals.prabzo.com/link",
  "expires_in": 600, "interval": 5 }
```

Other answers: `400 invalid_request` (a field is missing or out of range:
`secret` 64 lowercase hex, `host` 1-64 characters without control characters,
`os` and `agent` 1-32 of `A-Za-z0-9._-` and, for `agent`, `/+`),
`429 rate_limited` with `Retry-After` (5 requests from this address are already
waiting, or 20 started in the last hour; IPv6 addresses count per /64),
`503 busy` with `Retry-After` (100 requests already waiting). A start refused
as busy does not count. On `/link`, 10 wrong codes per address and per account
in 10 minutes lock code entry for the rest of those 10 minutes; right codes
never count.

`POST /api/v1/link/poll` with `{ "device_code": "…" }`:

| status | body | agent action |
| --- | --- | --- |
| 202 | `{"status":"pending"}` | poll again after `interval` |
| 200 | `{"node_id":"…","account":"r***@gmail.com","name":"nas"}` | write credentials, start, print the account |
| 410 | `{"error":"expired"}` or `{"error":"denied"}` | stop, tell the person |
| 429 | `{"error":"slow_down"}` | add 5 s to the interval |

After the first `200` a poll with the same `device_code` gets the same
`200` for 10 minutes (an agent whose reply was lost polls again and still
gets its node id); after that the code is spent and gets `410`. The node's first push uses the normal signed protocol with the secret
the agent sent in `link/start`.

### 5.4 `GET /api/v1/relay/wait`

(hosted/relay, not in the self-hosted hub yet)

- Used by a self-hosted hub that relays nodes to the hosted service.
- Signed with the relay key; `X-Servitals-Node` carries the relay id alone.
- `200 {"sample": ["<node-id>", …]}` lists the relayed nodes to wake; `204`
  when the time ran out. Same 55-second hold and replacement rule as 5.2.
- Relayed pushes use `POST /api/v1/agent/push` with
  `X-Servitals-Node: <relay-id>/<node-id>`, signed with the relay key. The
  replay check tracks each relayed node separately.

### 5.5 Errors

Error replies are JSON: `{"error": "<code>", "message": "<text>"}` plus, for
`clock_skew`, `"hub_ms": <number>`, and for `invalid_snapshot`, `"path"`. Error replies are not signed.

| status | code | agent action |
| --- | --- | --- |
| 400 | `query_not_allowed` | the URL has a query string: log, back off |
| 404 | `not_found` | not an agent endpoint (wrong `HUB_URL` path?): log, back off |
| 405 | `method_not_allowed` | push is `POST`, wait is `GET`: log, back off |
| 401 | `unknown_node` | log, stop until the credentials change |
| 401 | `bad_signature` | log, back off |
| 401 | `clock_skew` | log the offset, back off |
| 401 | `replay` | use a fresh timestamp and retry once |
| 413 | `too_large` | log, drop optional groups (processes, containers) and retry once |
| 422 | `invalid_snapshot` (with `"path"`, the first field that failed) | log the path, back off |
| 426 | `unsupported_protocol` | log, stop |
| 403 | `node_limit` | relay only (hosted/relay, not in the self-hosted hub yet): log, stop mirroring that node |
| 429 | `rate_limited` | wait `Retry-After`: a push sooner than the hub accepts, or 30 failed authentications from one address (per node for a known node) in a minute, refused for the rest of that minute |

## 6. Snapshot, schema 1

Required: `schema`, `ts`, `interval`, `host`. Every other group is optional
and may be `null`. Unknown keys are dropped by the hub. Limits apply after
parsing; a value outside its range fails validation: in a required part it
refuses the snapshot, in an optional group it drops that group (section 4.1, rule 7).

```jsonc
{
  "schema": 1,                         // integer
  "ts": 1790000000000,                 // ms, sample time
  "interval": 60,                      // s, agent heartbeat, 5..3600
  "agent": "bash/1.0.0",               // ≤ 32 chars
  "host": {
    "name": "nas",                     // ≤ 64 chars
    "os": "linux",                     // linux | darwin | windows | freebsd
    "distro": "Ubuntu 26.04.1 LTS",    // ≤ 64
    "kernel": "7.0.0-31-generic",      // ≤ 64
    "uptime": 1350466                  // s, ≥ 0
  },
  "mem":  { "total": 0, "used": 0, "available": 0, "free": 0, "cache": 0,
            "swapTotal": 0, "swapUsed": 0 },                        // bytes, ≥ 0
  "cpu":  { "usage": 12, "iowait": 34, "steal": 0,                 // % 0..100 of the tick
            "cores": 8, "per": [10, 14],                            // per ≤ 1024 entries
            "load": [0.5, 0.4, 0.3] },
  "pressure": { "cpu": { "some": 0.4, "full": null },               // PSI avg10, % 0..100;
                "mem": { "some": 0, "full": 0 },                    // a resource or "full" the
                "io":  { "some": 14.9, "full": 13.3 } },            // kernel lacks is null
  "temp": { "package": 46, "max": 51,                               // °C, -50..150 or null
            "sensors": [ { "label": "Package id 0", "value": 46 } ] }, // ≤ 64
  "fans": [ { "label": "fan1", "rpm": 1200 } ],                     // rpm 0..1e6, ≤ 32
  "voltages": [ { "label": "Vcore", "value": 1.216 } ],             // V, -1000..1000, ≤ 32
  "battery": { "capacity": 87, "status": "Discharging" },           // % 0..100, status ≤ 16
  "batteries": [ { "name": "BAT0", "capacity": 87,                  // ≤ 8, name ≤ 32
                   "status": "Discharging" } ],
  "disks": [ { "mount": "/srv", "mounted": true, "source": "/dev/sdb1",
               "model": "WD Red", "fstype": "ext4", "rotational": true,
               "size": 0, "used": 0, "avail": 0, "pct": 94,
               "device": "sdb1" } ],                                 // ≤ 32, strings ≤ 128
  "io":   [ { "device": "sdb1", "readBytes": 0, "writeBytes": 0 } ], // counters, ≤ 32
  "net":  { "iface": "eno1", "rxBytes": 0, "txBytes": 0,            // counters
            "vnstat": { "today": {}, "month": {}, "total": {}, "days": [], "hours": [] } },
  "docker": [ { "name": "jellyfin", "id": "…", "state": "running",
                "status": "Up 3 days", "health": null,
                "cpuUsec": 0, "mem": 0 } ],                         // ≤ 200, cpuUsec is a counter
  "processes": { "cpu": [ { "pid": 1, "name": "…", "cpuPct": 1.2, "rss": 0 } ],
                 "mem": [ /* same shape */ ] },                     // ≤ 5 each, names ≤ 64
  "ubuntu": { "updates": 2, "security": 0, "rebootRequired": false,
              "rebootPkgs": ["linux-image-…"], "failedUnits": ["…"] } // lists ≤ 32
}
```

Rules that apply to every field:

- Numbers must be finite. Byte and counter fields are integers `0 ≤ n ≤ 2^53`.
- Strings are single-line after the hub strips control characters.
- `disks[].mount` longer than 128 characters is kept as its first 119, `~`
  and 8 hex digits of the SHA-256 of the whole mount, so two mounts alike in
  their first 128 characters stay apart in alerts and history.
- `vnstat` sub-objects keep the shape the current collector produces; their
  numbers follow the rules above and `days`/`hours` hold at most 31 and 24
  entries with `label`/`title` strings ≤ 32.
- Rates are never sent. The hub derives them from counters. The cpu shares
  (`usage`, `iowait`, `steal`, `per`) are the agent's own delta over its tick,
  and `pressure` is the kernel's 10-second average: both are shares of time,
  not rates of a counter the hub holds.
- `disks[].device` is the kernel's block device behind the mount (from its
  device number, so LVM and dm show as `dm-N`). A btrfs mount has no device
  number of its own: its device is the one its mount names (`/dev/mapper/…`
  as `dm-N`) when `/sys/fs/btrfs` lists it, so a btrfs on several devices
  shows that one. Without `/sys/dev/block` (a container without the host's
  sysfs) the name comes from `/proc/diskstats` by device number. It is
  absent for network shares and zfs. A name holds a `/` where sysfs writes `!`
  (`cciss/c0d0p1`, as `/proc/diskstats` has it). `io` holds the counters of
  the devices the reported disks name, each once, in bytes (`/proc/diskstats`
  sectors × 512); a disk left out (its `statvfs` timed out) takes its device
  along, and `io` is null when the disks could not be read. The hub derives
  the rates.
- `processes` holds the five busiest processes by cpu and the five largest by
  memory (`rss` in bytes); a list is shorter when fewer processes used cpu
  since the last tick or hold memory (kernel threads hold none). `name` is
  the kernel's `comm`, at most 15 bytes. `cpuPct` is the share of one core
  since the agent's last tick (as `top` shows it, so above 100 for a busy
  multi-threaded process), or null when there is nothing to compare: the
  first tick, the first after a reboot, or after a gap longer than twice the
  interval plus five minutes (the agent was stopped).
- `ubuntu` counts updates as update-notifier last wrote them (the agent never
  runs apt): `updates` and `security` (standard and ESM security updates) are
  absent when that file is missing, or written in a language or wording the
  agent does not know (it reads English). `rebootRequired` and `rebootPkgs`
  are present only on a host with dpkg, the one family that writes the flag.
  `failedUnits` comes from the agent's own host's systemd and is absent where
  it cannot ask (a container agent, no bus, no answer within 5 s). The group
  is null on a host with neither dpkg nor the agent's own systemd.
- `fans`, `voltages`, `battery` and `batteries` are null on a host without
  them. A fan is listed when it spins or has a name (boards list empty
  headers at 0 rpm). Chips come in the kernel's order (hwmon2 before
  hwmon10); an input without a label (or with an empty one) is named after
  its chip, or the chip's directory when the chip has no name, and two rows
  of the same name each add their chip's directory, as in `it87 fan1 (hwmon2)`.
- `batteries` lists every system battery (a ThinkPad has BAT0 and BAT1);
  `battery` is all of them as one: stored energy over full energy (or
  charge) when every battery reports it, else the mean capacity, and
  `Discharging` while any drains, else `Charging` while any charges. An older
  agent sends `battery` alone, for its first battery.
- `cpu.usage`, `cpu.iowait` and `cpu.steal` are null when there is nothing to
  compare yet: the agent's first tick, and the first after a reboot.
  `pressure` is null without PSI, or when no pressure file holds a line the
  agent can read.
- `cpu.usage` is time neither idle nor waiting on I/O; `cpu.iowait` is idle
  time with I/O outstanding. A server stuck on its disk shows a low `usage`
  with a high `iowait` and `pressure.io`.

Schema versioning: the hub accepts the current schema and the one before it.
A new optional field does not change the schema number; a changed meaning or a
new required field does.

## 7. Browser endpoints related to nodes

These require the browser session cookie (not HMAC), and are listed here so the
UI and hosted service agree on them.

| method and path | purpose |
| --- | --- |
| `GET /__ctl/nodes` | node list with status and summary numbers |
| `GET /__ctl/node/<id>` | latest validated snapshot of one node |
| `POST /__ctl/refresh?node=<id\|all>` | wake the node(s) |
| `GET /__ctl/history?node=<id>&series=<name>&range=<1h\|24h\|7d\|30d\|90d>` | history points; `404 {"error":"containers keep 24 h"}` for a `ctr.*` series over 7d, 30d or 90d. A disk's series is `disk.<mount>.used`, its mount as the hub keeps it (a long one cut with a hash of the whole mount, see section 6) |
| `GET /data.json` | latest snapshot of the local node, kept for old scripts |
| `GET /__ctl/alerts` | firing alerts, the last 50 events, running mutes, each rule's name and metric, and the hub's `now` (ms) |
| `POST /__ctl/alerts/mute` | `{rule\|node, for\|until}`: mute for a time (the hub's clock), or until 0 to unmute |
| `GET`/`POST /__ctl/alerts/rules` | the alert rules a person set (changes, rules of their own, overrides) |
| `GET`/`POST /__ctl/alerts/channels` | alert channels (secrets, and a server URL's password, masked as `********`), quiet hours, the digest's time; a POST keeps a `$SERVITALS_NOTIFY_*` name only where the same channel had it |
| `POST /__ctl/alerts/channels/test` | `{id}`: send one test message, answered at once |
| `GET /__ctl/push` | Web Push: the public VAPID key and the subscribed devices (never an endpoint) |
| `POST /__ctl/push/subscribe`, `/unsubscribe` | a browser's push subscription; unsubscribe takes an endpoint or a device id |

A GET of the rules or the channels carries `rev`, the saved file's revision: an opaque
string, new at each save (and when the file is edited by hand), kept across a restart, and
made from the file's inode, time and size, so it tells nothing of a secret. A POST may send it back as `rev` in its JSON body; if another save came first, the
hub refuses it with `409 {"error":"changed since it was loaded","rev":"<the current one>"}`
and keeps what is saved. The page then says so and offers to load the current version; it
never sends its edits again over the other save. A POST without `rev` (an older page, a
script) is saved as before. A file edited by hand since the hub read it is read again
first, and the POST, with `rev` or without, gets the same 409; a GET reads it too. A saved POST answers `{"ok":true,"rev":"<the new one>"}`.
A POST the hub refuses answers `400 {"error"}` in the hub's words; for the common
mistakes it also gives `code` (`name`, `threshold`, `for`, `clear`, `server`, `twice`,
`needed`, `retype`, `envref`, `long`, `quiet`, `digest`), `at` (the rule or channel, as `error`
names it) and `field` (a channel's setting), which the page shows in its own words.

## 8. Test vectors

Secret (hex): `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f`

Push:

```
body        {"schema":1,"ts":1790000000000,"host":{"name":"nas","os":"linux"}}
body_sha256 0fa1448a21a0a6a62894effa6272130a82718c810984c5c7f8714b5d6e6e0ffb
TS          1790000000123
message     POST\n/api/v1/agent/push\n1790000000123\n0fa1448a…0ffb
signature   a2ca87da11ec97e2133ebdae553a888ae899fe9ea32fc4798a626b3eb3331f03
```

Wait (empty body, `body_sha256` of the empty string):

```
TS          1790000000456
message     GET\n/api/v1/agent/wait\n1790000000456\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
signature   194b6dc9c936d5c7b8c8802d22836053af2cc8ef63e93d497f09506bd3ba9293
```

Reply to the push above, body `{"ok":true}`:

```
reply_message  reply\n1790000000123\n<sha256 of {"ok":true}>
reply_sig      11e9e5a365260ee327629ca9ada7e6afeeb357ad09b9f7810f1052ba9da0dc57
```

The push body in the vector is shorter than a valid snapshot on purpose: it
tests the signature only, and a hub under conformance test runs the signature
check before schema validation.
