// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/*
 * Where alerts go (spec 8.3, 8.4): the channels a person sets, each with a minimum
 * severity; quiet hours that hold warnings (critical always goes through) and send what
 * is still firing as one summary when they end; info events in one digest a day.
 *   <dir>/channels.json (mode 0600, it holds tokens):
 *     { channels: [{ id: "ch_…", type, name, min, on, digest?, config }],
 *       quiet: null | { from: "HH:MM", to: "HH:MM" }, digestAt: "HH:MM" }
 *   <dir>/notify-state.json: what quiet hours hold, the digest so far, the last digest day,
 *     per channel the messages still to send.
 * Times are the hub's local time. A config value "$SERVITALS_NOTIFY_<NAME>" is read from
 * the environment when sent (tokens out of the file); no other name, so a page session
 * cannot send the hub's own settings (AUTH_PASS…) anywhere. Such a name is put in
 * channels.json by hand: a save from the page keeps one only in the field of the same
 * channel (id and type) that had it, while where it sends stays the same, so a page
 * session cannot send another channel's token to a server of its own. What it reads is
 * checked as a typed value would be. A server URL's user:password@ is shown to the page
 * with the password masked, and kept while the rest of the URL stays. Each channel sends one message at a time, in order (at most
 * 100 waiting); a send that fails is tried again after 2, 10 and 30 s (a 4xx other than
 * 408 and 429 is not), then logged alert.notify_failed; a channel's last error is kept
 * for the page. Never logged: tokens, and URLs (a webhook URL is a secret).
 * What waits to be sent, and the send under way, is kept in notify-state.json and sent
 * after a restart (the one under way may go twice). The digest is emptied at its time even
 * when no channel is on (the events stay in the alert log).
 *   createNotifier({ dir, outbound, now, log, sleep, env }) → { onEvent(e), tick(), test(id),
 *     setConfig(input), reload(), rev(), view(), flush() }
 *   reload(): channels.json read again if it changed on disk since (true); a save checks first
 *   rev(): the saved config's revision (fileRev), new at each save; the
 *     page sends it back with a save so the hub can refuse one made from a stale copy
 *   checkChannels(input, old, { file }) → the clean config, or throws a Refused naming the
 *     channel; file: read from channels.json, where any $SERVITALS_NOTIFY_ name may stand
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { writeFileAtomic } = require("./fsutil");
const { tr } = require("./i18n");
const childProcess = require("child_process");
const smtp = require("./smtp");
const { SEVERITY: SEV, isObj } = require("./alerts");
const { fileRev, Refused } = require("./alertrules");

const rank = (s) => (SEV.includes(s) ? SEV.indexOf(s) : 2);
const SECRET = "********";
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const ENVREF = /^\$SERVITALS_NOTIFY_[A-Z0-9_]+$/;
const MAX_QUEUE = 100;
const RETRIES = [2000, 10000, 30000];
const MAX_HELD = 500, MAX_DIGEST = 500;

const keyOf = (e) => `${e.rule}|${e.node}|${e.sub || ""}`;   // one alert: its rule, node and disk or container
const httpUrl = (s) => { try { return /^https?:$/.test(new URL(s).protocol); } catch (_) { return false; } };
// a URL with its password as ******** (the rest as the URL parser writes it), else as it is
function hidePass(v) {
  try { const u = new URL(v); if (!u.password) return v; u.password = SECRET; return u.href; } catch (_) { return v; }
}
const passHidden = (v) => { try { return new URL(v).password === SECRET; } catch (_) { return false; } };
// a saved value as the page sees it: a secret as ********, a URL's password masked
const shown = (f, v) => (f.secret && !ENVREF.test(v) ? SECRET : f.url ? hidePass(v) : v);

// a service's address plus a path: the path joins the URL's own path, its query stays, a hash goes
function at(u, p) {
  const x = new URL(u);
  x.pathname = x.pathname.replace(/\/+$/, "") + p;
  x.hash = "";
  return x.href;
}
// cut to n characters (code points: never half an emoji)
const cut = (s, n) => { const a = Array.from(s); return a.length > n ? a.slice(0, n - 1).join("") + "…" : s; };
// a text cut at a line, saying how many lines more (a digest has every event)
function fit(text, n) {
  const lines = text.split("\n");
  if (Array.from(text).length <= n) return text;
  const out = [];
  let len = 0;
  for (const l of lines) {
    const more = tr("notify.more", { n: lines.length - out.length });
    if (len + Array.from(l).length + 1 + Array.from(more).length + 1 > n) break;
    out.push(l);
    len += Array.from(l).length + 1;
  }
  if (!out.length) return cut(text, n);
  return out.join("\n") + "\n" + tr("notify.more", { n: lines.length - out.length });
}
// Markdown as plain text (Discord, Teams): a name cannot make a link or a heading
const md = (s) => s.replace(/[\\*_~`[\]()>#|]/g, "\\$&");
const pri = (m, crit, warn, info) => (m.severity === "critical" ? crit : m.severity === "warning" ? warn : info);
// how a message reads: "ok" (an end, a test), else its severity
const tone = (m) => (m.resolved || m.kind === "test" ? "ok" : pri(m, "critical", "warning", "info"));
const COLOR = { critical: 0xd03030, warning: 0xe0a020, info: 0x3070d0 };

/* ------------------------------------------------------------------ channels
   fields: { name: { secret?, optional?, url?, re? } }; build(config, message) → the request:
   { method?, url, headers?, json } (sent as JSON), or { url, headers, body } as it is */
const ADAPTERS = {
  // ntfy's JSON publishing: no header has to carry the title's characters
  ntfy: {
    fields: { server: { optional: true, url: true }, topic: { re: /^[A-Za-z0-9_-]{1,64}$/ }, token: { optional: true, secret: true, header: true } },
    build(c, m) {
      const server = (c.server || "https://ntfy.sh").replace(/\/+$/, "");
      const tags = [{ ok: "white_check_mark", critical: "rotating_light" }[tone(m)] || "warning"];
      return { url: server + "/", headers: c.token ? { authorization: "Bearer " + c.token } : {},
        json: { topic: c.topic, title: m.title, message: m.text, priority: pri(m, 5, 4, 3), tags } };
    },
  },
  // a JSON POST to any URL; with a secret, X-Servitals-Signature: sha256=<HMAC of the body>
  webhook: {
    fields: { url: { url: true, secret: true }, secret: { optional: true, secret: true } },
    build(c, m) {
      const body = JSON.stringify({ kind: m.kind, severity: m.severity, title: m.title, text: m.text, ...(m.event ? { event: m.event } : {}) });
      const sig = c.secret ? { "x-servitals-signature": "sha256=" + crypto.createHmac("sha256", c.secret).update(body).digest("hex") } : {};
      return { url: c.url, headers: { "content-type": "application/json", ...sig }, body };
    },
  },
  gotify: {
    fields: { server: { url: true }, token: { secret: true, header: true } },
    build(c, m) {
      return { url: at(c.server, "/message"), headers: { "x-gotify-key": c.token },
        json: { title: cut(m.title, 250), message: fit(m.text, 3500), priority: pri(m, 8, 5, 2) } };
    },
  },
  // the bot token is part of the URL path: its form is checked, so it cannot change the path
  telegram: {
    fields: { token: { secret: true, re: /^[0-9]{1,20}:[A-Za-z0-9_-]{20,100}$/ }, chat: { re: /^(-?[0-9]{1,20}|@[A-Za-z0-9_]{5,32})$/ }, server: { optional: true, url: true } },
    build(c, m) {
      return { url: at(c.server || "https://api.telegram.org", "/bot" + c.token + "/sendMessage"),
        json: { chat_id: c.chat, text: cut(m.title, 250) + "\n" + fit(m.text, 3200), disable_web_page_preview: true } };
    },
  },
  // an embed, and no mentions: a rule or server name with @everyone pings nobody
  discord: {
    fields: { url: { url: true, secret: true } },
    build(c, m) {
      return { url: c.url, json: { allowed_mentions: { parse: [] }, embeds: [{ title: md(cut(m.title, 200)), description: md(fit(m.text, 3000)), color: COLOR[m.severity] || COLOR.info }] } };
    },
  },
  // Slack's markup: &, < and > escaped, so a name cannot make a link or a mention
  slack: {
    fields: { url: { url: true, secret: true } },
    build(c, m) {
      const esc = (x) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      return { url: c.url, json: { text: "*" + esc(cut(m.title, 250)) + "*\n" + esc(fit(m.text, 3200)) } };
    },
  },
  // a Teams Workflows webhook takes an Adaptive Card
  teams: {
    fields: { url: { url: true, secret: true } },
    build(c, m) {
      const block = (text, bold) => ({ type: "TextBlock", text: md(text), wrap: true, ...(bold ? { weight: "Bolder" } : {}) });
      return { url: c.url, json: { type: "message", attachments: [{
        contentType: "application/vnd.microsoft.card.adaptive",
        content: { type: "AdaptiveCard", $schema: "http://adaptivecards.io/schemas/adaptive-card.json", version: "1.4", body: [block(cut(m.title, 250), true), block(fit(m.text, 3200))] } }] } };
    },
  },
  pushover: {
    fields: { token: { secret: true, re: /^[A-Za-z0-9]{30}$/ }, user: { secret: true, re: /^[A-Za-z0-9]{30}$/ }, server: { optional: true, url: true } },
    build(c, m) {
      return { url: at(c.server || "https://api.pushover.net", "/1/messages.json"),
        json: { token: c.token, user: c.user, title: cut(m.title, 250), message: fit(m.text, 1000), priority: pri(m, 1, 0, -1) } };
    },
  },
  // email over SMTP (hub/lib/smtp.js): STARTTLS or TLS; plain only to a relay on this host
  email: {
    // dest: where the password goes; a change there and a saved password must be typed again
    fields: { host: { dest: true, re: /^[A-Za-z0-9.-]{1,253}$|^\[?[0-9a-fA-F:.]{2,45}\]?$/ }, port: { dest: true, re: /^[0-9]{1,5}$/ },
              security: { dest: true, choices: ["starttls", "tls", "none"] },
              login: { optional: true }, pass: { optional: true, secret: true }, from: { re: smtp.ADDRESS },
              to: { re: /^[^,]+(,[^,]+){0,9}$/, list: smtp.ADDRESS } },   // at most ten, each as the SMTP client takes it
    // settings that cannot work are refused on save, not at 3 am
    // ref(k): the field is a $SERVITALS_NOTIFY_ name, its value known only when sent
    check(c, ref) {
      if (c.login && !c.pass) return "pass: needed with a login";
      if (c.security === "none" && ((!ref("host") && !/^(localhost|127\.0\.0\.1|\[?::1\]?)$/.test(c.host)) || c.login))
        return "security: none only to a mail relay on this host, without a login";
      return "";
    },
    send(c, m, ctx) {
      return ctx.sendMail({ host: c.host.replace(/^\[|\]$/g, ""), port: Number(c.port), security: c.security, user: c.login, pass: c.pass,
        from: c.from, to: c.to.split(",").map((a) => a.trim()), subject: cut(m.title, 200), text: fit(m.text, 20000) + "\n\n-- \nservitals" });
    },
  },
  // Apprise, the catch-all: an Apprise API (stateless /notify/), or the apprise CLI with
  // the URLs in its environment (never on its command line, where any user could read them)
  apprise: {
    fields: { urls: { secret: true }, api: { optional: true, url: true } },
    async send(c, m, ctx) {
      const type = { ok: "success", critical: "failure" }[tone(m)] || tone(m);
      if (c.api) {
        const r = await ctx.outbound.request(at(c.api, "/notify/"), { method: "POST", headers: { "content-type": "application/json" }, timeoutMs: 30000,
          body: JSON.stringify({ urls: c.urls, title: cut(m.title, 250), body: fit(m.text, 3200), type }) });
        // 424: a service behind Apprise failed, which a second try may fix
        if (r.status < 200 || r.status >= 300) { const e = new Error(`HTTP ${r.status}`); e.code = r.status === 424 ? "APPRISE_424" : "HTTP_" + r.status; throw e; }
        return;
      }
      await new Promise((ok, fail) => {
        const env = { PATH: process.env.PATH || "/usr/bin:/bin", HOME: process.env.HOME || "/tmp", LANG: "C.UTF-8", APPRISE_URLS: c.urls };
        ctx.execFile("apprise", ["-n", type, "-t", cut(m.title, 250), "-b", fit(m.text, 3200)], { env, timeout: 30000, maxBuffer: 65536 }, (err) => {
          if (!err) { ok(); return; }
          const e = new Error("apprise failed");
          e.code = err.code === "ENOENT" ? "APPRISE_MISSING" : err.killed ? "ETIMEDOUT" : "APPRISE_EXIT_" + (typeof err.code === "number" ? err.code : "x");
          fail(e);
        });
      });
    },
  },
  // Web Push (spec 8.5): to every browser that subscribed (the hub's push store)
  webpush: {
    fields: {},
    send(c, m, ctx) {
      if (!ctx.push) throw Object.assign(new Error("web push is off"), { code: "EPUSH_OFF" });
      // what the service worker shows; one notification per alert (tag), its node's view on a tap.
      // It must fit one push in UTF-8 bytes (any script): the body is cut at a line until it does.
      const e = m.event;
      const make = (n) => JSON.stringify({ title: cut(m.title, 120), body: fit(m.text, n), severity: m.severity,
        tag: e ? keyOf(e).slice(0, 200) : m.kind, url: e && /^[a-z2-7]{12}$/.test(e.node) ? "/#node=" + e.node : "/" });
      let n = 1500, p = make(n);
      while (Buffer.byteLength(p) > 3800 && n > 50) { n = Math.floor(n * 0.7); p = make(n); }
      return ctx.push.sendAll(p, m.severity === "critical" || m.severity === "warning" ? "high" : "normal");
    },
  },
  // a room message: PUT with a transaction id, so a retry is not a second message
  matrix: {
    fields: { server: { url: true }, room: { re: /^![A-Za-z0-9._=-]{1,255}(:[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?)?$/ }, token: { secret: true, header: true } },
    build(c, m) {
      return { method: "PUT", url: at(c.server, `/_matrix/client/v3/rooms/${encodeURIComponent(c.room)}/send/m.room.message/${m.txn}`),
        headers: { authorization: "Bearer " + c.token },
        json: { msgtype: "m.text", body: cut(m.title, 250) + "\n" + fit(m.text, 3200) } };
    },
  },
};

// what is wrong with a field's value, or ""
function fieldError(f, v) {
  if (f.choices && !f.choices.includes(v)) return "one of " + f.choices.join(", ");
  if (f.list && !v.split(",").every((x) => f.list.test(x.trim()))) return "not valid";
  if (f.url && !httpUrl(v)) return "an http or https URL";
  if (f.re && !f.re.test(v)) return "not valid";
  if (f.header && !/^[\x20-\x7e]+$/.test(v)) return "printable ASCII only";
  return "";
}

function checkChannels(input, old = { channels: [] }, { file = false } = {}) {
  if (!isObj(input) || !Array.isArray(input.channels)) throw new Refused("channels: a list");
  if (input.channels.length > 20) throw new Refused("channels: at most 20");
  const ids = new Set();
  const channels = input.channels.map((ch, i) => {
    let at = `channel ${i + 1}`;
    if (!isObj(ch)) throw new Refused(`${at}: not a channel`);
    if (typeof ch.name === "string" && ch.name.trim()) at = ch.name.trim().slice(0, 60);
    if (typeof ch.id !== "string" || !/^ch_[a-z0-9]{1,16}$/.test(ch.id)) throw new Refused(`${at}: id: ch_ and up to 16 letters or digits`);
    if (ids.has(ch.id)) throw new Refused(`${at}: listed twice`);
    ids.add(ch.id);
    const ad = ADAPTERS[ch.type];
    if (!ad) throw new Refused(`${at}: type: one of ${Object.keys(ADAPTERS).join(", ")}`);
    if (typeof ch.name !== "string" || !ch.name.trim() || ch.name.length > 60 || /[\u0000-\u001f\u007f]/.test(ch.name)) throw new Refused(`${at}: name: 1 to 60 characters`, "name", at);
    if (!SEV.includes(ch.min)) throw new Refused(`${at}: min: one of ${SEV.join(", ")}`);
    if (typeof ch.on !== "boolean") throw new Refused(`${at}: on: true or false`);
    if (ch.digest !== undefined && typeof ch.digest !== "boolean") throw new Refused(`${at}: digest: true or false`);
    const cfg = isObj(ch.config) ? ch.config : {};
    const was = (old.channels || []).find((x) => x.id === ch.id && x.type === ch.type);
    const config = {};
    // a field as the page sent it: sent back as it was shown, it is the saved one
    const given = (k, f) => {
      const o = was ? was.config[k] : undefined;
      return o !== undefined && cfg[k] === shown(f, o) ? o : cfg[k];
    };
    // where the channel sends changed
    const moved = !!was && Object.entries(ad.fields).some(([k, f]) => (f.url || f.dest) && (given(k, f) || "") !== (was.config[k] || ""));
    for (const [k, f] of Object.entries(ad.fields)) {
      const v = given(k, f);
      // a saved secret goes only where it went: the address changed, and it must be typed
      // again; so does a masked password in a URL whose rest changed
      if ((f.secret && cfg[k] === SECRET && (moved || v === SECRET)) || (f.url && passHidden(v) && v !== (was && was.config[k])))
        throw new Refused(`${at}: ${k}: type it again`, "retype", at, k);
      if (v === undefined || v === "") {
        if (!f.optional) throw new Refused(`${at}: ${k}: needed`, "needed", at, k);
        continue;
      }
      if (typeof v !== "string" || v.length > 2048 || /[\u0000-\u001f\u007f]/.test(v)) throw new Refused(`${at}: ${k}: text up to 2048 characters`, "long", at, k);
      if (v.startsWith("$") && !ENVREF.test(v)) throw new Refused(`${at}: ${k}: only $SERVITALS_NOTIFY_ names are read from the environment`);
      // from the page, a name only as this channel had it, sending where it sent
      if (!file && ENVREF.test(v) && (moved || !was || v !== was.config[k]))
        throw new Refused(`${at}: ${k}: set a $SERVITALS_NOTIFY_ name in channels.json by hand, or type the value`, "envref", at, k);
      if (!ENVREF.test(v)) {
        const bad = fieldError(f, v);
        if (bad) throw new Refused(`${at}: ${k}: ${bad}`);
      }
      config[k] = v;
    }
    const wrong = ad.check ? ad.check(config, (k) => ENVREF.test(config[k] || "")) : "";
    if (wrong) throw new Refused(`${at}: ${wrong}`);
    return { id: ch.id, type: ch.type, name: ch.name.trim(), min: ch.min, on: ch.on, ...(ch.digest === false ? { digest: false } : {}), config };
  });
  let quiet = null;
  if (input.quiet !== undefined && input.quiet !== null) {
    const q = input.quiet;
    if (!isObj(q) || !TIME.test(q.from) || !TIME.test(q.to) || q.from === q.to) throw new Refused("quiet hours: from and to as HH:MM, not the same", "quiet");
    quiet = { from: q.from, to: q.to };
  }
  const digestAt = input.digestAt === undefined ? "07:00" : input.digestAt;
  if (!TIME.test(digestAt)) throw new Refused("digest: a time as HH:MM", "digest");
  return { channels, quiet, digestAt };
}

/* ------------------------------------------------------------------ messages */
const UNIT = { "disk.used": "%", mem: "%", cpu: "%", temp: " °C" };
function what(e) {
  const k = String(e.rule).replace(/_([a-z])/g, (m, c) => c.toUpperCase());
  const label = e.name || (tr("alert.rule." + k) !== "alert.rule." + k ? tr("alert.rule." + k) : e.rule);
  return label + (e.sub ? " " + e.sub : "");
}
const valueOf = (e) => (typeof e.value === "number" && Number.isFinite(e.value) && !/^(reboot_required|container\.down|offline)$/.test(e.metric || e.rule)
  ? Math.round(e.value * 10) / 10 + (UNIT[e.metric] || "") : "");
const clock = (t) => { const d = new Date(t); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
const kindOf = (e) => (e.ended ? "ended" : e.kind === "resolved" || e.kind === "repeat" ? e.kind : "firing");
// one line for an event: "fired: disk full /srv on nas · 92%"
function line(e) {
  const kind = kindOf(e);
  const v = valueOf(e);
  return tr("notify.line", { kind: tr("alert.kind." + kind), what: what(e), node: e.nodeName || e.node }) + (v ? " · " + v : "");
}
function alertMessage(e) {
  const kind = kindOf(e);
  const title = tr("notify.title", { head: kind === "firing" ? tr("alert.sev." + (SEV.includes(e.severity) ? e.severity : "info")) : tr("alert.kind." + kind),
                                     what: what(e), node: e.nodeName || e.node });
  const v = valueOf(e);
  const text = (v ? tr("notify.value", { value: v }) + "\n" : "") + tr("notify.since", { time: clock(e.since || e.at) });
  return { kind: "alert", severity: e.severity, resolved: e.kind === "resolved", title, text, event: e };
}

/* ------------------------------------------------------------------ the notifier */
function createNotifier({ dir, outbound, now = Date.now, log = { info() {}, warn() {} }, sleep = (ms) => new Promise((r) => setTimeout(r, ms)).then(() => {}), env = process.env,
                          execFile = childProcess.execFile, sendMail = smtp.sendMail, push = null } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const cfgFile = path.join(dir, "channels.json"), stFile = path.join(dir, "notify-state.json");
  let cfg, ignored, revision;
  // channels.json as it is now: at start, and when it was edited by hand since. A file it
  // cannot read: the channels running stay (none at start; an edit half written or with a
  // typo stops nothing), the page is told, and the next save keeps the file aside
  function load(running = { channels: [], quiet: null, digestAt: "07:00" }) {
    cfg = { channels: [], quiet: null, digestAt: "07:00" };
    ignored = "";
    try { cfg = checkChannels(JSON.parse(fs.readFileSync(cfgFile, "utf8")), undefined, { file: true }); }
    catch (e) { if (e.code !== "ENOENT") { cfg = running; ignored = e.message; log.warn("alerts.channels_ignored", { error: e.message }); } }
    revision = fileRev(cfgFile);
  }
  load();
  // the files hold tokens: only the hub reads them, also when an older build or a hand made them
  for (const f of [cfgFile, stFile]) { try { fs.chmodSync(f, 0o600); } catch (_) { /* not there yet */ } }
  let st = { held: [], digest: [], digestDay: null };
  try {
    const f = JSON.parse(fs.readFileSync(stFile, "utf8"));
    if (Array.isArray(f.held)) st.held = f.held;
    if (Array.isArray(f.digest)) st.digest = f.digest;
    if (typeof f.digestDay === "string") st.digestDay = f.digestDay;
    if (isObj(f.queues)) st.queues = f.queues;
  } catch (_) { /* first start */ }
  let saved = JSON.stringify(st);
  const save = () => {
    const s = JSON.stringify(st);
    if (s === saved) return;
    try { writeFileAtomic(stFile, s, 0o600); saved = s; } catch (e) { log.warn("alerts.notify_state_failed", { error: e.code || String(e) }); }
  };
  const status = {};   // id → { lastOk, lastError, at }
  const pending = new Set();

  const mins = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
  function inQuiet(t) {
    if (!cfg.quiet) return false;
    const d = new Date(t), m = d.getHours() * 60 + d.getMinutes(), a = mins(cfg.quiet.from), b = mins(cfg.quiet.to);
    return a < b ? m >= a && m < b : m >= a || m < b;
  }
  const day = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };

  // a channel's config with $SERVITALS_NOTIFY_… read from the environment and checked
  const coded = (code) => { const e = new Error(code); e.code = code; return e; };
  function resolved(ch) {
    const out = {};
    for (const [k, f] of Object.entries(ADAPTERS[ch.type].fields)) {
      let v = ch.config[k];
      if (v !== undefined && ENVREF.test(v)) {
        const name = v.slice(1);
        v = env[name];
        if (v === undefined || v === "") { if (f.optional) continue; throw coded("ENV_UNSET:" + name); }
        if (fieldError(f, v) || /[\u0000-\u001f\u007f]/.test(v)) throw coded("EBADVALUE:" + k);
      }
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  async function sendOnce(ch, m) {
    const ad = ADAPTERS[ch.type];
    if (ad.send) { await ad.send(resolved(ch), m, { outbound, execFile, sendMail, push }); return; }
    const req = ad.build(resolved(ch), m);
    const headers = req.json ? { "content-type": "application/json", ...req.headers } : req.headers;
    const r = await outbound.request(req.url, { method: req.method || "POST", headers, body: req.json ? JSON.stringify(req.json) : req.body, timeoutMs: 15000 });
    if (r.status < 200 || r.status >= 300) { const e = new Error(`HTTP ${r.status}`); e.code = "HTTP_" + r.status; throw e; }
  }
  const errText = (e) => (e && e.code ? String(e.code) : "failed");
  // a failure a second try cannot fix: a 4xx (other than 408 and 429), a bad value
  // (SMTP: a 5xx is final, a 4xx is "try later"; no TLS, a bad address, no apprise: final)
  const final = (e) => /^HTTP_4\d\d$/.test(e.code) && !/^HTTP_(408|429)$/.test(e.code) || /^SMTP_5/.test(e.code)
    || /^(ENV_UNSET|EBADVALUE|EURL|ETLSREQUIRED|EADDRESS|APPRISE_MISSING|EPUSH_NONE|EPUSH_OFF|ERR_TLS_CERT|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|UNABLE_TO_VERIFY|CERT_)/.test(String(e.code));
  // a channel's last success, or its last error, for the page
  const record = (id, e) => { status[id] = { ...status[id], ...(e ? { lastError: errText(e), at: now() } : { lastOk: now() }) }; };
  async function send(ch, m) {
    for (let i = 0; ; i++) {
      try {
        await sendOnce(ch, m);
        record(ch.id);
        return true;
      } catch (e) {
        record(ch.id, e);
        if (i >= RETRIES.length || final(e)) { log.warn("alert.notify_failed", { channel: ch.id, type: ch.type, error: errText(e) }); return false; }
        await sleep(RETRIES[i]);
      }
    }
  }
  // a full queue: an alert whose start and end both wait goes whole (neither is told);
  // else the oldest message
  function trimQueue(items) {
    // from the back: the first firing whose alert has a resolve after it, and that resolve
    const later = new Map();   // key → index of its next resolve
    let i = -1, j = -1;
    for (let l = items.length - 1; l >= 0; l--) {
      const e = items[l].event;
      if (!e) continue;
      if (e.kind === "resolved") later.set(keyOf(e), l);
      else if (e.kind === "firing" && later.has(keyOf(e))) { i = l; j = later.get(keyOf(e)); }
    }
    if (i < 0) return items.slice(1);
    const k = keyOf(items[i].event);
    return items.filter((x, l) => l < i || l > j || !x.event || keyOf(x.event) !== k);
  }
  // per channel, one message at a time in order: an end never overtakes its start. What
  // waits and the one being sent are saved (st.queues), so a restart sends them still.
  const queues = {};   // id → { items, sending, running }
  function keepQueues() {
    if (ignored) return;   // the channels are not known: what waits for them stays in the file
    const out = {};
    for (const [id, q] of Object.entries(queues)) {
      const all = q.sending ? [q.sending, ...q.items] : q.items;
      if (all.length) out[id] = all;
    }
    if (Object.keys(out).length) st.queues = out; else delete st.queues;
    save();
  }
  function drain(id) {
    const q = queues[id];
    if (q.running) return;
    const run = (async () => {
      await null;   // start after run is set
      while (q.items.length) {
        q.sending = q.items.shift();
        const cur = cfg.channels.find((c) => c.id === id && c.on);   // changed or turned off meanwhile
        if (cur) await send(cur, q.sending);
        q.sending = null;
        keepQueues();
      }
      q.running = null;
      pending.delete(run);
    })();
    q.running = run;
    pending.add(run);
  }
  const queueOf = (id) => (queues[id] = queues[id] || { items: [], sending: null, running: null });
  function deliver(m, to) {
    for (const ch of cfg.channels.filter((c) => c.on && to(c))) {
      const q = queueOf(ch.id);
      q.items.push({ txn: "sv" + now().toString(36) + crypto.randomBytes(4).toString("hex"), ...m });
      if (q.items.length > MAX_QUEUE) { q.items = trimQueue(q.items); log.warn("alert.notify_dropped", { channel: ch.id }); }
      drain(ch.id);
    }
    keepQueues();
  }
  // what a restart left to send: on its way again (a channel gone meanwhile: it goes)
  function restore() {
    for (const [id, items] of Object.entries(st.queues || {})) {
      const ok = Array.isArray(items) ? items.filter((m) => isObj(m) && typeof m.title === "string" && typeof m.text === "string").slice(-MAX_QUEUE) : [];
      if (!ok.length || !cfg.channels.some((c) => c.id === id) || queues[id]) continue;
      queueOf(id).items = ok;
      drain(id);
    }
    keepQueues();
  }
  restore();
  // put a new config in place (set): what waited while the file could not be read goes to
  // its channels, and a channel gone takes its status with it
  function applied(wasIgnored, set) {
    set();
    if (wasIgnored && !ignored) restore();
    for (const id of Object.keys(status)) if (!cfg.channels.some((c) => c.id === id)) delete status[id];
  }
  // what held events come to: per alert, its last event; none for one that fired and
  // ended inside the window (the alert log only). A kept event of an alert that fired
  // inside says so (inside), so a trimmed hold still knows it.
  function told(held) {
    const last = new Map(), firedInside = new Set();
    for (const e of held) {
      const k = keyOf(e);
      last.set(k, e);
      if (e.kind === "firing" || e.inside) firedInside.add(k);
    }
    return [...last.entries()].filter(([k, e]) => e.kind !== "resolved" || !firedInside.has(k))
      .map(([k, e]) => (firedInside.has(k) && e.kind !== "firing" ? { ...e, inside: true } : e));
  }
  // quiet hours over: one summary of what still fires and of ends told before the window;
  // saved at once, so a restart does not send it twice
  function releaseHeld() {
    const lines = told(st.held).map(line);
    st.held = [];
    save();
    if (lines.length) {
      deliver({ kind: "summary", severity: "warning", title: tr("notify.summaryTitle", { n: lines.length }), text: lines.join("\n") },
        (c) => rank("warning") <= rank(c.min));
    }
  }
  const slim = (e) => ({ kind: e.kind, rule: e.rule, ...(e.name ? { name: e.name } : {}), ...(e.metric ? { metric: e.metric } : {}), severity: e.severity,
    node: e.node, nodeName: e.nodeName, ...(e.sub ? { sub: e.sub } : {}), value: e.value, at: e.at, since: e.since, ...(e.ended ? { ended: e.ended } : {}) });

  return {
    // an alert event from the engine
    onEvent(e) {
      const t = now();
      if (st.held.length && !inQuiet(t)) releaseHeld();   // the summary first, even before the minute's tick
      if (rank(e.severity) >= 2) {
        st.digest.push(slim(e));
        if (st.digest.length > MAX_DIGEST) st.digest.splice(0, st.digest.length - MAX_DIGEST);
        save();
        return;
      }
      if (e.severity !== "critical" && inQuiet(t)) {
        st.held.push(slim(e));
        // full: first what the summary would not tell anyway, then the oldest
        if (st.held.length > MAX_HELD) st.held = told(st.held).slice(-MAX_HELD);
        save();
        return;
      }
      deliver(alertMessage(e), (c) => rank(e.severity) <= rank(c.min));
    },
    // once a minute: the summary when quiet hours end, the digest at its time
    tick() {
      const t = now();
      if (st.held.length && !inQuiet(t)) releaseHeld();
      const d = new Date(t);
      if (d.getHours() * 60 + d.getMinutes() >= mins(cfg.digestAt) && st.digestDay !== day(t)) {
        st.digestDay = day(t);
        if (st.digest.length) {
          deliver({ kind: "digest", severity: "info", title: tr("notify.digestTitle", { n: st.digest.length }), text: st.digest.map(line).join("\n") },
            (c) => c.digest !== false);
        }
        st.digest = [];
      }
      save();
    },
    // the page's "send test": one try, the answer at once
    async test(id) {
      const ch = cfg.channels.find((c) => c.id === id);
      if (!ch) return { ok: false, error: "no such channel" };
      try {
        await sendOnce(ch, { kind: "test", severity: "info", title: tr("notify.testTitle"), text: tr("notify.testText"), txn: "svt" + crypto.randomBytes(6).toString("hex") });
        record(id);
        return { ok: true };
      } catch (e) {
        record(id, e);
        return { ok: false, error: errText(e) };
      }
    },
    // the first browser that subscribes gets a Web Push channel (warning and up), if none
    ensureWebPush(name) {
      // a file it cannot read is the person's to fix: a subscribe never sets it aside
      this.reload();
      if (ignored || cfg.channels.some((c) => c.type === "webpush")) return false;
      this.setConfig({ ...cfg, channels: [...cfg.channels, { id: "ch_webpush", type: "webpush", name, min: "warning", on: true, config: {} }] });
      return true;
    },
    setConfig(input) {
      const clean = checkChannels(input, cfg);
      if (ignored) { try { fs.renameSync(cfgFile, `${cfgFile}.ignored-${now()}`); } catch (_) { /* gone meanwhile */ } }
      writeFileAtomic(cfgFile, JSON.stringify(clean, null, 2) + "\n", 0o600);
      applied(ignored, () => { cfg = clean; ignored = ""; revision = fileRev(cfgFile); });
    },
    // channels.json edited by hand since it was read: read again as at start (true), so a
    // save from the page does not overwrite the edit
    reload() {
      if (fileRev(cfgFile) === revision) return false;
      try { fs.chmodSync(cfgFile, 0o600); } catch (_) { /* removed by hand */ }
      applied(ignored, () => load(cfg));
      return true;
    },
    rev: () => revision,
    // for the page: secrets shown as ********, and a URL's password (sent back unchanged,
    // they keep their value)
    view() {
      const mask = (ch) => ({ ...ch, config: Object.fromEntries(Object.entries(ch.config).map(([k, v]) => [k, shown(ADAPTERS[ch.type].fields[k], v)])) });
      return { channels: cfg.channels.map(mask), quiet: cfg.quiet, digestAt: cfg.digestAt, rev: revision, status: { ...status }, ...(ignored ? { ignored } : {}),
               types: Object.fromEntries(Object.entries(ADAPTERS).map(([t, a]) => [t, Object.entries(a.fields).map(([k, f]) => ({ key: k, secret: !!f.secret, optional: !!f.optional, ...(f.choices ? { choices: f.choices } : {}) }))])) };
    },
    // for tests: wait for the sends under way
    async flush() { while (pending.size) await Promise.all([...pending]); },
  };
}

module.exports = { createNotifier, checkChannels, ADAPTERS, SECRET };
