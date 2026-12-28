# servitals threat model

Scope: the `servitals` hub, the `servitals-agent` collector, the hosted
service at `servitals.prabzo.com`, the relay between them, and the release
pipeline. Protocol details are in `docs/protocol.md`.

## Invariants

These hold in every version. A change that breaks one needs its own review.

1. **The agent never executes anything a hub sends.** The only instruction a
   hub can give is "sample now". Replies are signed; unsigned or badly signed
   replies are ignored.
2. **A node's secret never crosses the network**, with one documented
   exception: code-based linking sends it once, inside TLS, on HTTPS hubs
   only. Otherwise it is typed or pasted by an admin and used only as an HMAC
   key.
3. **Snapshots are untrusted input.** The hub validates them against the
   schema before storing, and the page escapes every string it renders.
4. **Container control exists only for the hub's own host**, only for
   whitelisted (LAN) clients by default, and only when the admin enabled
   Docker access. The hosted service has no control features at all.
5. **Secrets are never logged**: passwords, cookies, node secrets, relay keys,
   signatures, tokens, push subscription keys.
6. **Zero runtime dependencies.** No package registry is in the supply chain
   of an installed system.

## Assets, attackers, defences

| asset | attacker | impact | defence |
| --- | --- | --- | --- |
| client IP identity | anyone reaching the port directly | forge a LAN address, skip lockout, get container control | proxy headers honoured only from peers in `TRUSTED_PROXIES` (loopback by default); a proxy's own address is never whitelisted; compose pins its gateway address |
| login and saves | a web page the admin visits, on a name its owner points at the hub (DNS rebinding) | guess the password from a whitelisted browser (no lockout), then act with that session | a login or save must use one of the hub's names (PUBLIC_URL's, `ALLOWED_HOSTS`, an IP address, localhost, a local name); a proxy on the hub's own host chooses its names, another trusted proxy's forwarded name is checked; a request under a name none of these, sent by a proxy on the hub's own host, is never whitelisted by the address it forwards (a rebinding page in a browser on that host writes its own `X-Forwarded-For`) |
| hosted outbound requests | hosted user | SSRF into the hosting network or cloud metadata | destination resolved, private and special ranges refused, IP pinned, no redirects |
| proxy credentials | anyone reading logs or status pages | use of the organisation's proxy | credentials only in env files (0640/0600); logs and the UI show the proxy host, never `user:password` |
| code-based linking | code guessing | link a device into someone's account | 8-character codes from a 32-symbol alphabet, 10-minute life, single use, stored hashed, 10 attempts per account and IP per 10 minutes |
| code-based linking | social engineering: the victim approves an attacker's code, or gives their code to an attacker | the attacker's device shows fake data in the victim's account, or the victim's metrics go to the attacker's account | approval page shows host, OS, source IP and start time; the agent prints the account it joined; `servitals-agent unlink`; warning text on both sides |
| backup files | anyone who copies one | admin hash, node secrets, channel tokens | written 0600; `--encrypt` option; hosted backups always encrypted |
| admin login | internet bots | dashboard access | scrypt; lockout after `MAX_FAILS` per IPv4 address or IPv6 /64 (one host often owns a whole /64; link-local and unique local addresses count one by one); at most 10,000 bans and failure records, kept in memory (expired, then timed, then the oldest permanent bans dropped first, logged as `auth.state_trimmed`); `LOGIN_SLOWDOWN` (30) failed logins across all addresses within a minute pause every remote login (429) until the oldest ages out, LAN clients exempt (an attacker can keep remote logins paused: the price of a global cap); LAN whitelist; 800 ms delay on failure; TOTP on hosted |
| browser session | XSS, CSRF | act as the admin | escaping plus schema validation; `HttpOnly`, `SameSite=Lax`, `Secure` on HTTPS; `Origin` check on state changes; strict CSP (no inline script or style) |
| node secret | LAN sniffer | forge that node's data | HMAC only; secret never sent; replay and skew checks |
| hub page | compromised node | script injection into the admin's browser | schema validation (types, ranges, lengths, unknown keys dropped); escaping; Playwright test with hostile strings in every field |
| hub availability | compromised node, bots | resource exhaustion | size limits before parsing; one push per 5 s; one wait per node; 10 bad signatures per minute per IP then `429` |
| agents | rogue or compromised hub, DNS hijack | control of nodes | invariant 1; reply signatures |
| hub host | anyone with container control | root on the hub host | Docker access off by default; LAN-only control; root equivalence stated in docs and in `docker enable` output |
| hosted database | breach, stolen backup | every account's data | scrypt passwords; node secrets and TOTP secrets AES-256-GCM encrypted with a master key held only in the environment; backups encrypted |
| relay key | leak | fake nodes in one hosted account | scoped to one account and its node limit; revocable in the hosted UI |
| push subscriptions | leak | spam notifications to one browser | stored 0600; endpoints never shown to the page or logged; VAPID key rotation invalidates them; a device can be removed in settings |
| VAPID private key | anyone reading the state dir | send pushes to subscribed browsers | `vapid.json` 0600; an unreadable file turns Web Push off instead of silently making new keys |
| alert channel secrets (tokens, webhook URLs, SMTP password) | a stolen page session; anyone reading logs | the token itself, or alert content sent elsewhere | `channels.json` 0600; shown to the page only masked, a server URL's `user:password@` too; a masked secret or password is kept only while the channel's server, URL or SMTP host stays the same; a `$SERVITALS_NOTIFY_*` name is set in `channels.json` by hand: a page save keeps one only in the field of the same channel (id and type) that had it, while its server, URL and SMTP host stay the same, and never takes a new one (so a page session cannot point another channel's token at its own server); `$NAME` reads only `SERVITALS_NOTIFY_*` (never the hub's own settings); never logged, nor are channel URLs |
| alert content in transit | network observer | server names and failures | HTTPS to channels with certificates checked; SMTP only with STARTTLS or TLS (plain only to a relay on the hub's host, never with a login); STARTTLS response injection refused; Web Push end-to-end encrypted |
| messages built from names | a node or container that names itself | links, mentions or markup in someone's chat | Slack text escaped, Discord with no mentions and Markdown shown as text, Teams text escaped, Telegram and Matrix as plain text; the push service worker opens only the hub's own views |
| release pipeline | supply chain | malicious package | GPG signing key only in CI secrets; signed `SHA256SUMS`; GitHub Actions pinned by commit; zero dependencies |
| user privacy (hosted) | operator, breach | exposure of infrastructure details | latest snapshot plus capped history only; no analytics; IPs kept 30 days; inactive accounts deleted |

## Browser hardening

The dashboard is served with a strict Content-Security-Policy: scripts,
styles, fonts and images only from the hub (plus `data:` images for the
favicon), network requests only to the hub and the weather service, no inline
script or style, no framing, no `<base>`, forms only to the hub. Anything a
server reports reaches the page as text; even a markup injection could not run
script, or fetch or load subresources from elsewhere (a link a person clicks
still navigates; the policy has no say over navigation). The login, ban and `/link` pages run no
script at all (`default-src 'none'`).

## Known and accepted risks

- Metrics sent over plain HTTP on a LAN can be read by anyone on that LAN.
  They cannot be forged. Guides recommend Tailscale or TLS across networks.
- A local user on a node who can read `/etc/servitals/agent-credentials.env`
  is already root or the agent user, and can forge that node's data. The file
  is 0600.
- Delivery metadata of Web Push (that a notification went to a device, and
  when) is visible to the browser vendor's push service. The content is
  end-to-end encrypted.
- A logged-in person can make a self-hosted hub send requests to any address
  (a webhook channel and its "send test", a push subscription's endpoint).
  On a hub with one admin this gives them nothing they could not do from the
  hub host; the hosted service guards outbound requests (see above).
- Alert messages go to the services a person chose (ntfy, Telegram, Slack,
  email…), which then hold server names and failure text.
- Cloudflare Bot Fight Mode can block agents that report through a tunnel.
  This is an availability issue documented in the tunnel guide.
- Code-based linking can be abused by talking someone into approving a code
  they did not start. The approval page shows the requesting host, system,
  agent version and source address and says to approve only a code started
  just now; the agent prints the account it joined, so a person tricked the
  other way round (a code approved in someone else's account) sees the wrong
  account and runs `servitals-agent unlink`. Codes are single use, valid 10
  minutes, stored hashed, and rate limited per address and per account.

## Compromise and recovery

**A node is compromised.** Revoke it (`servitals-ctl node revoke <id>`) or rotate
its secret. The attacker could only have sent that node's data.

**A self-hosted hub is compromised.** The attacker has every node secret and
can forge data from any node, read all history, and, if Docker access was
enabled, control the hub host. They cannot run anything on other nodes. Clean
the host, restore from a backup taken before the compromise, then run
`servitals-ctl node rotate --all`, `servitals-ctl passwd`,
`servitals-ctl rotate session-key` and `servitals-ctl rotate vapid`, and
re-run `join` on each node.

**The hosted service is compromised.** Rotate the master key and re-encrypt,
force password resets, revoke all sessions and relay keys, notify users and
tell them to rotate node secrets. Snapshots and history already taken are
exposed.

**A release signing key leaks.** Revoke the key, publish the revocation,
publish a new key through the GitHub repository and the PPA, and rebuild the
latest release.

## Rotation

| secret | command | effect |
| --- | --- | --- |
| node secret | `servitals-ctl node rotate <id\|--all>` | old and new accepted for 24 h, then old rejected |
| admin password | `servitals-ctl passwd` | all sessions end |
| session signing key | `servitals-ctl rotate session-key` | all sessions end |
| VAPID keys | `servitals-ctl rotate vapid` | subscriptions removed; each device enables notifications again |
| a channel's token | change it in the channels tab (or its `$SERVITALS_NOTIFY_…` variable) | the old one is replaced at once |
| relay key | hosted UI (hosted service, later; the self-hosted hub has no relay yet) | old key rejected at once |
| hosted master key | operator runbook | re-encrypts stored secrets |

Commands and details: [backup.md](backup.md).
