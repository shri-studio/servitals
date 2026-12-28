# Networking: how agents reach the hub

Agents only make outbound HTTPS (or HTTP) requests to the hub. A watched
server needs no public address and no open port; only the hub must be
reachable by its agents. Everything below is about making the hub
reachable, and about the proxies and tunnels in between.

## Pair a server

On the hub:

```bash
sudo servitals-ctl node add nas --tag home
# added "nas" as node k3j7q2m4x5ab. On that server, run once (the secret is shown only now):
#   sudo servitals-agent join http://hub.lan:20002 k3j7q2m4x5ab:9f0c…
```

On the server (after `apt install servitals-agent`), run the printed line.
`join` sends one test push and says `ok`, or what went wrong (see
[Troubleshooting](#troubleshooting)). Set `PUBLIC_URL` in
`/etc/servitals/hub.env` when agents should use another address than the
hub's host name, for example a tunnel hostname.

### Or link with a short code (HTTPS hubs)

When the hub is reachable over HTTPS (a tunnel, a reverse proxy with TLS, or
Tailscale with `tailscale cert`), skip the copying. On the server:

```bash
sudo servitals-agent link https://dash.example.org
#   Open https://dash.example.org/link and enter:  WXKP-4M7R
#   Only enter this code on that site, in your own account.
#   Waiting for approval... (expires in 10 min)
```

Open `/link` on the hub, log in, type the code, check the host name, system
and address shown, pick a name and tags, and approve. The agent then tests
a push, saves its credentials and starts:
`Linked as "nas" to a***n on dash.example.org.` If that is not your hub,
run `sudo servitals-agent unlink`.

The server makes its own secret and sends it to the hub once, inside TLS.
For that reason `link` refuses `http://` addresses (except this machine
itself), and the hub refuses link requests that did not arrive over HTTPS.
Plain-HTTP hubs on a LAN keep using `join`.

## Pick a setup

| situation | what to do |
| --- | --- |
| all servers on one LAN | agents use the hub's LAN address: `http://hub.lan:20002` |
| servers on different sites | Tailscale or WireGuard; agents use the hub's private overlay address (recommended) |
| hub behind a Cloudflare tunnel | agents use the tunnel hostname; turn off Bot Fight Mode for it; Cloudflare Access needs a service token in `HUB_HEADERS` |
| hub behind a reverse proxy | TLS at the proxy; set `TRUSTED_PROXIES` in `hub.env` to the proxy's address |
| server with no outbound internet except one allowed destination | allow outbound 443 to the hub hostname only |
| server that reaches the internet through an HTTP proxy | `HTTPS_PROXY` in `agent.env` (and in `hub.env` for a hub that sends alerts); lower `WAIT_SECONDS` if the proxy drops idle connections |
| many private servers in a closed network | run a self-hosted hub inside it (relaying chosen nodes to the hosted service comes later) |
| phone notifications (Web Push) | the hub must be served over HTTPS (tunnel, Tailscale certificate, or reverse proxy) |

### Same LAN

Nothing to set up. Use the address `servitals-ctl node add` prints, or put
`PUBLIC_URL=http://<lan address>:20002` in `hub.env` first.

### Tailscale or WireGuard

Install Tailscale on the hub and the servers. Use the hub's Tailscale name
or address: `http://hub.tailnet-name.ts.net:20002`. To log in and save
settings under the `.ts.net` name, put it in `ALLOWED_HOSTS` (or
`PUBLIC_URL`) in `hub.env`: the hub accepts those only under its own names,
and a `.ts.net` name is not one by default (the Tailscale IP address is). With
`tailscale cert` and a reverse proxy the hub can also serve HTTPS; plain
HTTP inside the tailnet is already encrypted by WireGuard.

### Cloudflare tunnel

1. Point a public hostname of the tunnel at `http://localhost:20002` on the
   hub (loopback: the hub then trusts the tunnel's `X-Forwarded-For`).
2. **Turn off Bot Fight Mode** for that hostname. It cannot be bypassed with
   WAF rules and blocks the agent's requests.
3. With Cloudflare Access in front, create a service token and give it to
   each agent in `/etc/servitals/agent.env`:

   ```sh
   HUB_HEADERS=CF-Access-Client-Id: <id>.access; CF-Access-Client-Secret: <secret>
   ```

   Headers are separated by `;`. They are sent with every request and never
   written to the log.
4. Set `PUBLIC_URL=https://dash.example.org` in `hub.env`, so
   `servitals-ctl node add` prints the tunnel address.

### Reverse proxy

Terminate TLS at the proxy and forward to the hub. Put the proxy's address
in `TRUSTED_PROXIES` in `hub.env` (loopback is the default); forwarding
headers from any other address are ignored. A proxy on the hub's own host
that serves a name the hub does not know (not an IP address, `localhost`, a
local name, `PUBLIC_URL`'s or one in `ALLOWED_HOSTS`) still works, but the
addresses it forwards are never the LAN: logins from them are counted and
banned, and container controls are refused (a page in a browser on the hub's
host could otherwise claim a LAN address). Name it in `ALLOWED_HOSTS` when the
LAN reaches the hub through it. From such a proxy both the `Host` it passes on
(nginx's default, `127.0.0.1:20002`, is fine) and any `X-Forwarded-Host` must
be names of the hub.

Failed logins are counted by the address the hub sees: an IPv4 address on its
own, an IPv6 address by its /64, since one line or VPS usually has a whole /64
(a link-local or unique local address, `fe80::` or `fd..`, on its own: those are
the LAN's devices).
`MAX_FAILS` wrong passwords from a /64 block all of it (`servitals-ctl bans`
lists it as `2001:db8:1:2::/64`; `servitals-ctl unban` takes any address in it;
`servitals-ctl whitelist` of one address exempts that address only).
When 30 logins from anywhere fail within a minute (`LOGIN_SLOWDOWN`), the hub answers every
further remote login with 429 until the oldest of them is a minute old;
whitelisted LAN clients log in as usual. Someone failing 30 logins a minute
can keep remote logins refused that way for as long as they keep at it: set
`LOGIN_SLOWDOWN` higher, or `0` for off, if that matters more than the cap. Behind a proxy whose address is not
in `TRUSTED_PROXIES`, every client looks like the proxy and shares its count.

A hub with a certificate from a
private CA: give agents that CA in `HUB_CA_FILE=/etc/servitals/hub-ca.pem`.

### Outbound HTTP proxy

In `/etc/servitals/agent.env`:

```sh
HTTPS_PROXY=http://user:password@proxy.example:3128
NO_PROXY=.internal.example
```

`curl` tunnels HTTPS through the proxy with `CONNECT`. The agent always adds
`localhost,127.0.0.1,::1` to `NO_PROXY`, so the hub's own agent never uses
the proxy.

The hub's alert channels and Web Push use the same `HTTPS_PROXY`,
`HTTP_PROXY` and `NO_PROXY`, read from `/etc/servitals/hub.env`. Only `http://`
proxy URLs work; HTTPS goes through a `CONNECT` tunnel, so the proxy never
sees the message and the destination's certificate is checked as usual; an
`http://` destination goes through `HTTP_PROXY` in plain text, so the proxy
reads that alert whole, with any token in it.
`NO_PROXY` takes host names, domain suffixes (`.example.com`), IPv4 CIDRs
(`10.0.0.0/8`), IPv6 addresses and `*`; `localhost` is always direct. The
hub's log names the proxy host at start, never its credentials. Email goes
straight to the SMTP server: SMTP does not go through an HTTP proxy, so a
hub behind one needs a mail relay it can reach (on its own host, the
"none" security setting is allowed for that). Proxies and firewalls often cut idle connections before the
55-second long poll ends: set `WAIT_SECONDS=25` (5 to 55) if waits keep
failing.

### HTTPS (for phone notifications)

Browsers give notifications (Web Push) and the installable app only to a site
served over HTTPS. Any of these works:

- **Tailscale:** `tailscale cert <name>.<tailnet>.ts.net`, then a reverse
  proxy (Caddy, nginx) on the hub with that certificate, or `tailscale serve
  https / http://127.0.0.1:20002`.
- **Cloudflare tunnel:** the tunnel's hostname is HTTPS already (see above).
- **Reverse proxy:** Caddy gets a certificate on its own; set `PUBLIC_URL` and
  `TRUSTED_PROXIES` in `hub.env` (see above).

Then open the dashboard at its `https://` address, open settings, and press
"enable notifications" on each phone or computer. On iPhone and iPad, add
servitals to the home screen first (iOS 16.4 or later) and enable them from
there. `VAPID_SUBJECT` in `hub.env` (a `mailto:` or `https:` address) tells
push services who runs the hub; it defaults to `PUBLIC_URL`.

## Troubleshooting

**"this hub does not answer to that name"** on login or save: the dashboard
was opened straight under a name the hub does not know (it refuses those
against DNS rebinding). IP addresses, `localhost`, local names (`nas`,
`nas.local`, `.lan`, `.home`, `.fritz.box`, …), PUBLIC_URL's name and any
proxy on the hub's own host always work; add other names to `ALLOWED_HOSTS`
in `hub.env` (comma separated; a port or brackets are ignored) and restart
the hub.


`servitals-agent join` and `servitals-agent status` report one of these:

| result | likely cause | fix |
| --- | --- | --- |
| `ok` | | |
| `unreachable` | wrong address or port, a firewall, DNS, the proxy, or TLS (untrusted certificate) | `curl -v <hub-url>/__auth/health` from the server; check `HTTPS_PROXY` and `HUB_CA_FILE` |
| `bad secret: copy the whole join string again` | a typo, or a secret from an older `node add` | run `servitals-ctl node add` again, or copy the line exactly |
| `bad secret: the hub does not know this node id` | the node was revoked, or the join line is for another hub | `servitals-ctl node list` on the hub |
| `clock skew` | the server's clock is more than 2 minutes off | enable NTP: `timedatectl set-ntp true` |
| `unsupported protocol` | the agent and hub versions do not share a protocol | update both packages |
| `the hub only links over HTTPS` | `link` reached the hub over plain HTTP, or through a proxy that does not send `X-Forwarded-Proto: https` | use the `https://` address; check `TRUSTED_PROXIES`; or use `join` |
| `the code expired (or the hub restarted)` | not approved within 10 minutes, or the hub restarted meanwhile | run `servitals-agent link` again |

Protocol errors in the agent's log (`journalctl -u servitals-agent`):

| log line | meaning | what the agent does |
| --- | --- | --- |
| `status=401 error=unknown_node` | node revoked or unknown | stops asking for 10 minutes at a time until the credentials change |
| `status=401 error=bad_signature` | wrong secret | backs off |
| `status=401 error=clock_skew` | clock off by more than 2 minutes | backs off; fix NTP |
| `status=401 error=replay` | a request was sent twice | retries once with a new timestamp |
| `status=413 error=too_large` | snapshot over 256 KiB | resends without the container and process lists |
| `status=422 error=invalid_snapshot` | a bad `schema`, `ts`, `interval` or `host` | report a bug with the log line |
| `status=426` | unsupported protocol | stops; update |
| `status=429` | pushing more often than every 5 s, or too many failed requests from this address | waits `Retry-After` |
| `status=000` | no answer (network, DNS, proxy, TLS) | backs off from 5 s up to the heartbeat |
| `status=bad_reply_signature` | a reply the hub did not sign: an impostor, or a proxy that rewrites bodies | treats it as a failure |

A panel that stays empty on one node while the push succeeds can be a group
the hub left out because a value in it was out of range (a glitched sensor):
the hub logs `event=api.groups_dropped node=… paths=…` when that set of paths
changes and at most once an hour while it stays the same, and the agent's log
shows a normal push.
