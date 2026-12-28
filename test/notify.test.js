// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/*
 * Where alerts go (spec 8.3, 8.4): channels with a minimum severity, retries, quiet hours
 * with a summary at their end, the daily digest, secrets kept out of view and logs.
 * Local time is UTC here.
 */
process.env.TZ = "UTC";
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { tmp } = require("./helpers/tmp");
const { createNotifier, checkChannels, SECRET } = require("../hub/lib/notify");
const smtp = require("../hub/lib/smtp");

const at = (hhmm, dayOffset = 0) => Date.UTC(2026, 9, 9 + dayOffset, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3)));
const ntfy = (extra = {}) => ({ id: "ch_n", type: "ntfy", name: "phone", min: "warning", on: true, config: { topic: "sv-home", token: "tk_secret" }, ...extra });
const hook = (extra = {}) => ({ id: "ch_w", type: "webhook", name: "pager", min: "critical", on: true, config: { url: "https://hooks.test/T0K3N", secret: "s3" }, ...extra });

function setup(config, { fail = () => 0, sleep, sendMail, execFile, push } = {}) {
  const dir = tmp("sv-notify-");
  const sent = [], logs = [], slept = [];
  const clock = { t: at("12:00") };
  const outbound = { request: async (url, o) => { sent.push({ url, ...o }); const s = fail(url, sent.length); return { status: s || 200, headers: {}, body: "" }; } };
  const make = () => createNotifier({ dir, outbound, now: () => clock.t, env: { SERVITALS_NOTIFY_NTFY: "from_env", SERVITALS_NOTIFY_HOOK: "https://hooks.test/env", SERVITALS_NOTIFY_BAD: "ftp://x", AUTH_PASS: "pw" },
    log: { info() {}, warn: (event, f) => logs.push([event, f]) }, sleep: sleep || (async (ms) => { slept.push(ms); }), sendMail, execFile, push });
  // written as by hand: $SERVITALS_NOTIFY_ names stand only there (a page save keeps one as it was)
  if (config) fs.writeFileSync(path.join(dir, "channels.json"), JSON.stringify(config));
  const n = make();
  return { n, dir, sent, logs, slept, clock, make };
}
const ev = (kind, severity, extra = {}) => ({ kind, rule: "disk_full", metric: "disk.used", severity, node: "nodeaaaaaaaa", nodeName: "nas",
  sub: "/srv", value: 92, at: at("12:00"), since: at("11:55"), ...extra });

test("channels are checked: type, severity, topic, URL; a masked secret keeps its value; $NAME comes from the environment", () => {
  const ok = checkChannels({ channels: [ntfy(), hook({ config: { url: "$SERVITALS_NOTIFY_HOOK" } })], quiet: { from: "23:00", to: "07:00" } }, undefined, { file: true });
  assert.deepStrictEqual(ok, { channels: [ntfy(), hook({ config: { url: "$SERVITALS_NOTIFY_HOOK" } })], quiet: { from: "23:00", to: "07:00" }, digestAt: "07:00" });
  const bad = (chs, re, extra = {}) => assert.throws(() => checkChannels({ channels: chs, ...extra }, ok), re);
  bad([ntfy({ type: "fax" })], /phone: type/);
  bad([ntfy({ min: "page" })], /phone: min/);
  bad([ntfy({ config: { topic: "a b" } })], /phone: topic: not valid/);
  bad([ntfy({ config: {} })], /phone: topic: needed/);
  bad([hook({ config: { url: "ftp://x" } })], /pager: url: an http or https URL/);
  bad([hook({ config: { url: "https://x/\n" } })], /pager: url: text/);
  bad([ntfy(), ntfy()], /phone: listed twice/);
  bad([ntfy({ id: "x" })], /id: ch_/);
  bad([ntfy({ on: "yes" })], /on: true or false/);
  bad([], /quiet hours/, { quiet: { from: "23:00", to: "23:00" } });
  bad([], /digest: a time/, { digestAt: "7am" });
  bad(Array.from({ length: 21 }, (_, i) => ntfy({ id: "ch_" + i })), /at most 20/);
  const kept = checkChannels({ channels: [ntfy({ config: { topic: "sv-home", token: SECRET } })] }, { channels: [ntfy()] });
  assert.strictEqual(kept.channels[0].config.token, "tk_secret", "unchanged on the page: kept");
  assert.throws(() => checkChannels({ channels: [ntfy({ id: "ch_new", config: { topic: "t", token: SECRET } })] }, { channels: [ntfy()] }), /token: type it again/);
});

test("a refusal the page has words for carries its code, the channel as the page names it, and the field", () => {
  const coded = (input, old) => {
    try { checkChannels(input, old); } catch (e) { return [e.code, e.at, e.field, e.message]; }
    assert.fail("not refused");
  };
  assert.deepStrictEqual(coded({ channels: [ntfy({ config: {} })] }), ["needed", "phone", "topic", "phone: topic: needed"]);
  assert.deepStrictEqual(coded({ channels: [ntfy({ id: "ch_new", config: { topic: "t", token: SECRET } })] }, { channels: [ntfy()] }).slice(0, 3),
    ["retype", "phone", "token"]);
  assert.deepStrictEqual(coded({ channels: [hook({ config: { url: "$SERVITALS_NOTIFY_HOOK" } })] }).slice(0, 3), ["envref", "pager", "url"]);
  assert.deepStrictEqual(coded({ channels: [ntfy({ name: "" })] }).slice(0, 3), ["name", "channel 1", undefined]);
  assert.deepStrictEqual(coded({ channels: [], digestAt: "7am" }), ["digest", undefined, undefined, "digest: a time as HH:MM"]);
  assert.deepStrictEqual(coded({ channels: [ntfy({ min: "page" })] }).slice(0, 3), [undefined, undefined, undefined], "others: the words only");
});

test("a channels file changed by hand while the hub runs is read again when asked, before a save", () => {
  const s = setup({ channels: [ntfy()] });
  const rev = s.n.rev();
  assert.strictEqual(s.n.reload(), false, "unchanged: nothing to read");
  const f = path.join(s.dir, "channels.json");
  fs.writeFileSync(f, JSON.stringify({ channels: [ntfy({ config: { topic: "sv-home", token: "$SERVITALS_NOTIFY_NTFY" } })] }));
  assert.strictEqual(s.n.reload(), true);
  assert.notStrictEqual(s.n.rev(), rev);
  assert.strictEqual(s.n.view().channels[0].config.token, "$SERVITALS_NOTIFY_NTFY", "read as at start: a $SERVITALS_NOTIFY_ name stands");
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600, "tightened, as at start");
  assert.strictEqual(s.n.reload(), false);
  fs.writeFileSync(f, '{"channels":[{"id":"ch_x","type":"fax"}]}');
  assert.strictEqual(s.n.reload(), true);
  assert.match(s.n.view().ignored, /type/, "a file it cannot read: the page is told");
  assert.deepStrictEqual(s.n.view().channels.map((c) => c.id), ["ch_n"], "and the channels it had keep sending (an edit half written, a typo)");
  assert.strictEqual(s.logs.at(-1)[0], "alerts.channels_ignored");
  assert.strictEqual(s.n.ensureWebPush("phone notifications"), false, "a browser that subscribes meanwhile never sets the hand edit aside");
  assert.strictEqual(fs.readFileSync(f, "utf8"), '{"channels":[{"id":"ch_x","type":"fax"}]}');
});

test("an alert goes to each channel whose minimum it meets: ntfy as JSON with a bearer token, a webhook signed", async () => {
  const s = setup({ channels: [ntfy({ config: { topic: "sv-home", token: "$SERVITALS_NOTIFY_NTFY" } }), hook()] });
  s.n.onEvent(ev("firing", "warning"));
  await s.n.flush();
  assert.deepStrictEqual(s.sent.map((r) => r.url), ["https://ntfy.sh/"], "warning: not to the critical-only pager");
  const body = JSON.parse(s.sent[0].body);
  assert.deepStrictEqual(body, { topic: "sv-home", title: "warning: disk full /srv on nas", message: "value 92%\nsince 11:55", priority: 4, tags: ["warning"] });
  assert.strictEqual(s.sent[0].headers.authorization, "Bearer from_env");
  s.n.onEvent(ev("firing", "critical", { rule: "c_x", name: "backup <disk>", metric: "temp", value: 71.26 }));
  s.n.onEvent(ev("resolved", "critical", { rule: "offline", metric: "offline", sub: undefined, value: 0 }));
  await s.n.flush();
  assert.deepStrictEqual(s.sent.map((r) => r.url).slice(1).sort(), ["https://hooks.test/T0K3N", "https://hooks.test/T0K3N", "https://ntfy.sh/", "https://ntfy.sh/"]);
  const hooks = s.sent.filter((r) => r.url.startsWith("https://hooks"));
  const first = JSON.parse(hooks[0].body);
  assert.deepStrictEqual([first.kind, first.severity, first.title, first.text.split("\n")[0], first.event.rule], ["alert", "critical", "critical: backup <disk> /srv on nas", "value 71.3 °C", "c_x"]);
  assert.strictEqual(hooks[0].headers["x-servitals-signature"], "sha256=" + crypto.createHmac("sha256", "s3").update(hooks[0].body).digest("hex"));
  assert.strictEqual(JSON.parse(hooks[1].body).title, "resolved: offline on nas", "an offline alert has no value to show");
  const off = setup({ channels: [ntfy({ on: false })] });
  off.n.onEvent(ev("firing", "critical"));
  await off.n.flush();
  assert.deepStrictEqual(off.sent, [], "a channel turned off sends nothing");
});

test("a failed send is tried again after 2, 10 and 30 s, then logged without the URL or the token; the page sees the last error", async () => {
  const s = setup({ channels: [hook({ min: "warning" })] }, { fail: (url, n) => (n < 3 ? 503 : 0) });
  s.n.onEvent(ev("firing", "warning"));
  await s.n.flush();
  assert.deepStrictEqual([s.sent.length, s.slept], [3, [2000, 10000]], "the third try worked");
  assert.strictEqual(typeof s.n.view().status.ch_w.lastOk, "number");
  const f = setup({ channels: [hook({ min: "warning" })] }, { fail: () => 500 });
  f.n.onEvent(ev("firing", "warning"));
  await f.n.flush();
  assert.deepStrictEqual([f.sent.length, f.slept], [4, [2000, 10000, 30000]]);
  assert.deepStrictEqual(f.logs, [["alert.notify_failed", { channel: "ch_w", type: "webhook", error: "HTTP_500" }]]);
  assert.doesNotMatch(JSON.stringify(f.logs), /T0K3N|s3/);
  assert.strictEqual(f.n.view().status.ch_w.lastError, "HTTP_500");
});

test("quiet hours hold warnings, not critical; at their end one summary of what still fires, and of ends told before", async () => {
  const s = setup({ channels: [ntfy()], quiet: { from: "23:00", to: "07:00" } });
  const told = { rule: "memory", metric: "mem", sub: undefined };
  s.clock.t = at("22:00"); s.n.onEvent(ev("firing", "warning", told)); s.n.tick();
  await s.n.flush();
  assert.strictEqual(s.sent.length, 1, "before the window: sent");
  s.clock.t = at("23:30"); s.n.tick();
  s.n.onEvent(ev("firing", "warning", { sub: "/a" }));
  s.n.onEvent(ev("firing", "critical", { rule: "offline", metric: "offline", sub: undefined }));
  await s.n.flush();
  assert.strictEqual(s.sent.length, 2, "critical goes through, the warning waits");
  s.clock.t = at("01:00", 1); s.n.onEvent(ev("resolved", "warning", { sub: "/a" }));   // fired and ended inside: log only
  s.n.onEvent(ev("firing", "warning", { sub: "/b" }));
  s.n.onEvent(ev("resolved", "warning", told));                                         // told before the window
  const again = s.make();                                                                // a restart in the night keeps what is held
  s.clock.t = at("06:59", 1); again.tick();
  await again.flush();
  assert.strictEqual(s.sent.length, 2);
  s.clock.t = at("07:00", 1); again.tick();
  await again.flush();
  assert.strictEqual(s.sent.length, 3);
  const sum = JSON.parse(s.sent[2].body);
  assert.strictEqual(sum.title, "after quiet hours: 2 held");
  assert.deepStrictEqual(sum.message.split("\n").sort(), ["fired: disk full /b on nas · 92%", "resolved: memory on nas · 92%"]);
  s.clock.t = at("07:01", 1); again.tick();
  await again.flush();
  assert.strictEqual(s.sent.length, 3, "once");
});

test("info goes to one digest a day at 07:00, to every channel unless it opts out", async () => {
  const s = setup({ channels: [ntfy({ min: "critical" }), hook({ digest: false })] });
  s.clock.t = at("08:00"); s.n.tick();
  s.n.onEvent(ev("firing", "info", { rule: "security_updates", metric: "security_updates", sub: undefined, value: 3 }));
  s.n.onEvent(ev("firing", "info", { rule: "reboot_required", metric: "reboot_required", sub: undefined, value: 1 }));
  await s.n.flush();
  assert.strictEqual(s.sent.length, 0, "info is never sent on its own");
  s.clock.t = at("06:59", 1); s.n.tick();
  s.clock.t = at("07:00", 1); s.n.tick();
  await s.n.flush();
  assert.deepStrictEqual(s.sent.map((r) => r.url), ["https://ntfy.sh/"]);
  const d = JSON.parse(s.sent[0].body);
  assert.deepStrictEqual([d.title, d.message, d.priority], ["daily digest: 2 events", "fired: security updates on nas · 3\nfired: reboot required on nas", 3]);
  s.clock.t = at("09:00", 1); s.n.tick();
  s.clock.t = at("07:00", 2); s.n.tick();
  await s.n.flush();
  assert.strictEqual(s.sent.length, 1, "once a day, and nothing when there is nothing");
});

test("send test answers at once; the page sees secrets masked, names from the environment as they are; the file is 0600", async () => {
  const s = setup({ channels: [ntfy(), hook({ config: { url: "$SERVITALS_NOTIFY_HOOK" } })] }, { fail: (url) => (url.includes("env") ? 404 : 0) });
  assert.deepStrictEqual(await s.n.test("ch_n"), { ok: true });
  assert.deepStrictEqual(await s.n.test("ch_w"), { ok: false, error: "HTTP_404" });
  assert.deepStrictEqual(await s.n.test("ch_zz"), { ok: false, error: "no such channel" });
  assert.strictEqual(JSON.parse(s.sent[0].body).title, "servitals test");
  assert.strictEqual(s.sent[1].url, "https://hooks.test/env");
  const v = s.n.view();
  assert.deepStrictEqual(v.channels.map((c) => c.config), [{ topic: "sv-home", token: SECRET }, { url: "$SERVITALS_NOTIFY_HOOK" }]);
  assert.strictEqual(v.status.ch_w.lastError, "HTTP_404");
  assert.deepStrictEqual(v.types.ntfy.map((f) => f.key), ["server", "topic", "token"]);
  assert.strictEqual(fs.statSync(path.join(s.dir, "channels.json")).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(path.join(s.dir, "channels.json"), "utf8"), /tk_secret/, "kept in the file, which only the hub reads");
});

test("$NAME reads only SERVITALS_NOTIFY_ names, never the hub's own settings; what it reads is checked when sent", async () => {
  assert.throws(() => checkChannels({ channels: [ntfy({ config: { topic: "$AUTH_PASS_HASH", token: "$AUTH_PASS" } })] }), /phone: topic: only \$SERVITALS_NOTIFY_ names/);
  assert.throws(() => checkChannels({ channels: [hook({ config: { url: "$PATH" } })] }), /pager: url: only \$SERVITALS_NOTIFY_ names/);
  assert.throws(() => checkChannels({ channels: [ntfy({ config: { topic: "t", token: "t€k" } })] }), /phone: token: printable ASCII/, "a header carries it");
  const s = setup({ channels: [hook({ id: "ch_b", config: { url: "$SERVITALS_NOTIFY_BAD" } }), hook({ id: "ch_u", config: { url: "$SERVITALS_NOTIFY_UNSET" } })] });
  assert.deepStrictEqual(await s.n.test("ch_b"), { ok: false, error: "EBADVALUE:url" });
  assert.deepStrictEqual(await s.n.test("ch_u"), { ok: false, error: "ENV_UNSET:SERVITALS_NOTIFY_UNSET" });
  assert.deepStrictEqual(s.sent, [], "nothing went out");
});

test("one channel sends in order: a resolve waits behind a firing being retried; a 4xx is not retried, except 408 and 429", async () => {
  let open;
  const gate = new Promise((r) => { open = r; });
  const s = setup({ channels: [hook({ min: "warning" })] }, { fail: (url, n) => (n === 1 ? 502 : 0), sleep: () => gate });
  s.n.onEvent(ev("firing", "warning"));
  await new Promise((r) => setImmediate(r));
  s.n.onEvent(ev("resolved", "warning"));
  await new Promise((r) => setImmediate(r));
  open();
  await s.n.flush();
  assert.deepStrictEqual(s.sent.map((r) => JSON.parse(r.body).event.kind), ["firing", "firing", "resolved"], "the phone's last word is the end");
  const no = setup({ channels: [hook({ min: "warning" })] }, { fail: () => 404 });
  no.n.onEvent(ev("firing", "warning"));
  await no.n.flush();
  assert.deepStrictEqual([no.sent.length, no.slept], [1, []], "a 404 will not work on a second try");
  const busy = setup({ channels: [hook({ min: "warning" })] }, { fail: (url, n) => (n === 1 ? 429 : 0) });
  busy.n.onEvent(ev("firing", "warning"));
  await busy.n.flush();
  assert.deepStrictEqual([busy.sent.length, busy.slept], [2, [2000]], "429: wait and try again");
});

test("after quiet hours, the summary goes before anything new, even before the minute's tick; a channels file is kept 0600", async () => {
  const s = setup({ channels: [ntfy()], quiet: { from: "23:00", to: "07:00" } });
  s.clock.t = at("23:30"); s.n.tick();
  s.n.onEvent(ev("firing", "warning"));
  s.clock.t = at("07:00", 1) + 20000;
  s.n.onEvent(ev("resolved", "warning"));
  await s.n.flush();
  assert.deepStrictEqual(s.sent.map((r) => JSON.parse(r.body).title), ["after quiet hours: 1 held", "resolved: disk full /srv on nas"]);
  fs.chmodSync(path.join(s.dir, "channels.json"), 0o644);
  s.make();
  assert.strictEqual(fs.statSync(path.join(s.dir, "channels.json")).mode & 0o777, 0o600, "tightened at start");
});

// every adapter: what one message becomes
const { ADAPTERS } = require("../hub/lib/notify");
const MSG = { kind: "alert", severity: "critical", title: "critical: <b>disk</b> & @everyone on nas", text: "value 96%\nsince 03:10", txn: "svtx1" };
const TG = "123456:" + "A".repeat(35), PO = "a".repeat(30), PU = "u".repeat(30);

test("Gotify, Telegram, Discord, Slack, Teams, Pushover and Matrix: each gets the message in its own form, names cannot ping or link", () => {
  const b = (type, c) => ADAPTERS[type].build(c, MSG);
  const g = b("gotify", { server: "https://g.test/", token: "gtk" });
  assert.deepStrictEqual([g.url, g.headers["x-gotify-key"], g.json.priority, g.json.message], ["https://g.test/message", "gtk", 8, "value 96%\nsince 03:10"]);
  const t = b("telegram", { token: TG, chat: "-100123" });
  assert.deepStrictEqual([t.url, t.json.chat_id, t.json.text], [`https://api.telegram.org/bot${TG}/sendMessage`, "-100123", MSG.title + "\n" + MSG.text]);
  const d = b("discord", { url: "https://discord.test/api/webhooks/1/x" });
  assert.deepStrictEqual(d.json.allowed_mentions, { parse: [] }, "@everyone in a name pings nobody");
  assert.deepStrictEqual([d.json.embeds[0].title, d.json.embeds[0].color], ["critical: <b\\>disk</b\\> & @everyone on nas", 0xd03030], "Markdown shown as text");
  const s = b("slack", { url: "https://hooks.slack.test/x" });
  assert.strictEqual(s.json.text, "*critical: &lt;b&gt;disk&lt;/b&gt; &amp; @everyone on nas*\nvalue 96%\nsince 03:10");
  const m = b("teams", { url: "https://teams.test/x" });
  assert.strictEqual(m.json.attachments[0].contentType, "application/vnd.microsoft.card.adaptive");
  assert.deepStrictEqual(m.json.attachments[0].content.body.map((x) => [x.text, x.weight]), [["critical: <b\\>disk</b\\> & @everyone on nas", "Bolder"], [MSG.text, undefined]]);
  const p = b("pushover", { token: PO, user: PU });
  assert.deepStrictEqual([p.url, p.json.token, p.json.user, p.json.priority], ["https://api.pushover.net/1/messages.json", PO, PU, 1]);
  const x = b("matrix", { server: "https://m.test", room: "!abc:m.test", token: "mtk" });
  assert.deepStrictEqual([x.method, x.url, x.headers.authorization, x.json.msgtype],
    ["PUT", "https://m.test/_matrix/client/v3/rooms/!abc%3Am.test/send/m.room.message/svtx1", "Bearer mtk", "m.text"]);
  const long = ADAPTERS.discord.build({ url: "https://d.test/x" }, { ...MSG, text: "x".repeat(5000) });
  assert.strictEqual(long.json.embeds[0].description.length, 3000, "one long line is cut to what the service takes");
});

test("their settings are checked: a token that would change the URL path, a chat, a room, Pushover's keys", () => {
  const one = (type, config, re) => assert.throws(() => checkChannels({ channels: [{ id: "ch_a", type, name: "x", min: "warning", on: true, config }] }), re);
  one("telegram", { token: "1:../../evil", chat: "1" }, /token: not valid/);
  one("telegram", { token: TG, chat: "me" }, /chat: not valid/);
  one("matrix", { server: "https://m.test", room: "#alias:m.test", token: "t" }, /room: not valid/);
  one("pushover", { token: "short", user: PU }, /token: not valid/);
  one("gotify", { server: "https://g.test", token: "té" }, /token: printable ASCII/);
  one("gotify", { token: "t" }, /server: needed/);
  const ok = checkChannels({ channels: [{ id: "ch_a", type: "telegram", name: "tg", min: "critical", on: true, config: { token: TG, chat: "@ops_room" } }] });
  assert.deepStrictEqual(ok.channels[0].config, { token: TG, chat: "@ops_room" });
});

test("Matrix: a retry sends the same transaction id, so the room gets one message", async () => {
  const s = setup({ channels: [{ id: "ch_m", type: "matrix", name: "room", min: "warning", on: true, config: { server: "https://m.test", room: "!r:m.test", token: "t" } }] },
    { fail: (url, n) => (n === 1 ? 502 : 0) });
  s.n.onEvent(ev("firing", "warning"));
  await s.n.flush();
  assert.strictEqual(s.sent.length, 2);
  assert.strictEqual(s.sent[0].url, s.sent[1].url);
  assert.deepStrictEqual(s.sent.map((r) => r.method), ["PUT", "PUT"]);
});

test("a saved secret goes only where it went: change the server or URL, and the secret must be typed again", () => {
  const was = { channels: [{ id: "ch_g", type: "gotify", name: "g", min: "warning", on: true, config: { server: "https://g.test", token: "gtk" } },
                           { id: "ch_t", type: "telegram", name: "t", min: "warning", on: true, config: { token: TG, chat: "1" } }] };
  const save = (chs) => checkChannels({ channels: chs }, was);
  assert.strictEqual(save([{ ...was.channels[0], name: "renamed", config: { server: "https://g.test", token: SECRET } }]).channels[0].config.token, "gtk");
  assert.throws(() => save([{ ...was.channels[0], config: { server: "https://evil.test", token: SECRET } }]), /g: token: type it again/);
  assert.throws(() => save([{ ...was.channels[1], config: { token: SECRET, chat: "1", server: "https://evil.test" } }]), /t: token: type it again/,
    "an optional server added counts too");
});

test("a long digest is cut at a line, saying how many more; a cut never splits a character; Discord and Teams show names as text", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `fired: security updates on server-${i} · 3`);
  const p = ADAPTERS.pushover.build({ token: PO, user: PU }, { ...MSG, severity: "info", text: lines.join("\n") }).json.message;
  assert.ok(p.length <= 1000, String(p.length));
  const kept = p.split("\n");
  assert.match(kept[kept.length - 1], /^\+\d+ more in the alert log$/);
  assert.strictEqual(kept.length - 1 + Number(/\+(\d+)/.exec(kept[kept.length - 1])[1]), 300, "every line counted");
  assert.deepStrictEqual(kept.slice(0, -1), lines.slice(0, kept.length - 1), "whole lines only");
  const emoji = "x".repeat(3498) + "🔥🔥🔥";
  const t = ADAPTERS.telegram.build({ token: TG, chat: "1" }, { ...MSG, title: "", text: emoji }).json.text;
  assert.ok(!/[\ud800-\udbff]$|^[\udc00-\udfff]/.test(t.replace(/…$/, "")), "no lone half of a pair");
  const name = { ...MSG, title: "fired: [fix here](https://evil.test) on my_data_disk", text: "*x*" };
  const d = ADAPTERS.discord.build({ url: "https://d.test/x" }, name).json.embeds[0];
  assert.strictEqual(d.title, "fired: \\[fix here\\]\\(https://evil.test\\) on my\\_data\\_disk");
  assert.strictEqual(d.description, "\\*x\\*");
  const tm = ADAPTERS.teams.build({ url: "https://t.test/x" }, name).json.attachments[0].content.body[0].text;
  assert.match(tm, /\\\[fix here\\\]\\\(/);
});

test("email: what the SMTP client is given; a refused login is final, a busy server is tried again", async () => {
  const mails = [];
  let answer = null;
  const ch = { id: "ch_e", type: "email", name: "mail", min: "critical", on: true,
    config: { host: "smtp.example.org", port: "587", security: "starttls", login: "hub", pass: "pw", from: "hub@example.org", to: "a@example.org, b@example.org" } };
  const s = setup({ channels: [ch] }, { sendMail: async (o) => { mails.push(o); if (answer) { const e = new Error("x"); e.code = answer; throw e; } } });
  s.n.onEvent(ev("firing", "critical"));
  await s.n.flush();
  assert.deepStrictEqual({ ...mails[0], text: undefined }, { host: "smtp.example.org", port: 587, security: "starttls", user: "hub", pass: "pw",
    from: "hub@example.org", to: ["a@example.org", "b@example.org"], subject: "critical: disk full /srv on nas", text: undefined });
  assert.match(mails[0].text, /^value 92%\nsince 11:55\n\n-- \nservitals$/);
  answer = "SMTP_535"; s.n.onEvent(ev("firing", "critical")); await s.n.flush();
  assert.strictEqual(mails.length, 2, "535: a wrong password stays wrong");
  answer = "SMTP_451"; s.n.onEvent(ev("firing", "critical")); await s.n.flush();
  assert.strictEqual(mails.length, 6, "451: try later, three more times");
  const bad = (config, re) => assert.throws(() => checkChannels({ channels: [{ ...ch, config: { ...ch.config, ...config } }] }), re);
  bad({ security: "ssl" }, /mail: security: one of starttls, tls, none/);
  bad({ to: "a@example.org, nope" }, /mail: to: not valid/);
  // one address check, the SMTP client's: an apostrophe it sends is saved too; at most ten
  const to = (v) => checkChannels({ channels: [{ ...ch, config: { ...ch.config, to: v } }] }).channels[0].config.to;
  assert.strictEqual(to("o'brien@example.org, root@localhost"), "o'brien@example.org, root@localhost");
  assert.ok(smtp.ADDRESS.test("o'brien@example.org"));
  bad({ to: Array.from({ length: 11 }, (_, i) => `a${i}@example.org`).join(",") }, /mail: to: not valid/);
  bad({ from: "hub" }, /mail: from: not valid/);
  bad({ port: "x" }, /mail: port: not valid/);
  assert.deepStrictEqual(s.n.view().types.email.find((f) => f.key === "security").choices, ["starttls", "tls", "none"]);
});

test("Apprise: the CLI gets the URLs in its environment, not its arguments, and none of the hub's settings; or an Apprise API", async () => {
  process.env.AUTH_PASS_TEST_LEAK = "should-not-leak";
  const runs = [];
  let fail = null;
  const ch = { id: "ch_a", type: "apprise", name: "apprise", min: "warning", on: true, config: { urls: "tgram://tok/chat mailto://u:p@x" } };
  const s = setup({ channels: [ch] }, { execFile: (cmd, args, opts, cb) => { runs.push({ cmd, args, opts }); setImmediate(() => cb(fail)); } });
  s.n.onEvent(ev("firing", "critical"));
  await s.n.flush();
  assert.deepStrictEqual([runs[0].cmd, runs[0].args.slice(0, 4)], ["apprise", ["-n", "failure", "-t", "critical: disk full /srv on nas"]]);
  assert.ok(!runs[0].args.join(" ").includes("tgram://"), "never on the command line");
  assert.strictEqual(runs[0].opts.env.APPRISE_URLS, "tgram://tok/chat mailto://u:p@x");
  assert.strictEqual(runs[0].opts.env.AUTH_PASS_TEST_LEAK, undefined, "only PATH, HOME, LANG and the URLs");
  fail = Object.assign(new Error("spawn apprise ENOENT"), { code: "ENOENT" });
  s.n.onEvent(ev("firing", "warning"));
  await s.n.flush();
  assert.strictEqual(runs.length, 2, "not installed: no retry");
  assert.strictEqual(s.n.view().status.ch_a.lastError, "APPRISE_MISSING");
  delete process.env.AUTH_PASS_TEST_LEAK;
  const api = setup({ channels: [{ ...ch, config: { urls: "tgram://tok/chat", api: "https://apprise.lan/" } }] });
  api.n.onEvent(ev("resolved", "warning"));
  await api.n.flush();
  assert.strictEqual(api.sent[0].url, "https://apprise.lan/notify/");
  assert.deepStrictEqual(JSON.parse(api.sent[0].body), { urls: "tgram://tok/chat", title: "resolved: disk full /srv on nas", body: "value 92%\nsince 11:55", type: "success" });
});

test("email: a saved password follows only the same server; settings that cannot work are refused on save; a bad certificate is not retried", async () => {
  const was = { channels: [{ id: "ch_e", type: "email", name: "mail", min: "critical", on: true,
    config: { host: "smtp.example.org", port: "587", security: "starttls", login: "hub", pass: "realpw", from: "hub@example.org", to: "a@example.org" } }] };
  const save = (config) => checkChannels({ channels: [{ ...was.channels[0], config: { ...was.channels[0].config, ...config } }] }, was);
  assert.strictEqual(save({ pass: SECRET }).channels[0].config.pass, "realpw");
  assert.throws(() => save({ host: "evil.example.net", pass: SECRET }), /mail: pass: type it again/);
  assert.throws(() => save({ port: "2525", pass: SECRET }), /mail: pass: type it again/);
  assert.throws(() => save({ security: "none", host: "smtp.example.org", login: "", pass: "" }), /mail: security: none only to a mail relay on this host, without a login/);
  assert.throws(() => save({ security: "none", host: "localhost", pass: "x" }), /without a login/);
  assert.throws(() => save({ pass: "" }), /mail: pass: needed with a login/);
  assert.strictEqual(save({ security: "none", host: "localhost", login: "", pass: "" }).channels[0].config.host, "localhost");
  const mails = [];
  const s = setup(was, { sendMail: async () => { mails.push(1); const e = new Error("x"); e.code = "ERR_TLS_CERT_ALTNAME_INVALID"; throw e; } });
  s.n.onEvent(ev("firing", "critical"));
  await s.n.flush();
  assert.strictEqual(mails.length, 1, "a certificate for another name stays wrong");
  const { STRINGS } = require("../hub/lib/i18n");
  assert.deepStrictEqual([STRINGS["ch.field.user"], STRINGS["ch.field.login"]], ["user key", "login"], "Pushover keeps its label");
});

test("Web Push: one payload for the service worker, per alert a tag and its node's view; no device is not retried", async () => {
  const pushed = [];
  let fail = null;
  const s = setup(null, { push: { sendAll: async (p) => { pushed.push(JSON.parse(p)); if (fail) throw Object.assign(new Error("x"), { code: fail }); } } });
  assert.strictEqual(s.n.ensureWebPush("phone notifications"), true);
  assert.strictEqual(s.n.ensureWebPush("phone notifications"), false, "once");
  assert.deepStrictEqual(s.n.view().channels, [{ id: "ch_webpush", type: "webpush", name: "phone notifications", min: "warning", on: true, config: {} }]);
  s.n.onEvent(ev("firing", "warning"));
  await s.n.flush();
  assert.deepStrictEqual(pushed[0], { title: "warning: disk full /srv on nas", body: "value 92%\nsince 11:55", severity: "warning",
    tag: "disk_full|nodeaaaaaaaa|/srv", url: "/#node=nodeaaaaaaaa" });
  fail = "EPUSH_NONE";
  s.n.onEvent(ev("firing", "critical"));
  await s.n.flush();
  assert.strictEqual(pushed.length, 2, "no device subscribed: nothing to try again");
  const off = setup({ channels: [{ id: "ch_webpush", type: "webpush", name: "p", min: "warning", on: true, config: {} }] });
  assert.deepStrictEqual(await off.n.test("ch_webpush"), { ok: false, error: "EPUSH_OFF" });
});

test("Web Push: a long digest in any script fits one push; urgency high for alerts, normal for the digest", async () => {
  const pushed = [];
  const s = setup({ channels: [{ id: "ch_webpush", type: "webpush", name: "p", min: "info", on: true, config: {} }] },
    { push: { sendAll: async (p, urgency) => { pushed.push([p, urgency]); } } });
  s.n.onEvent(ev("firing", "critical", { name: "ディスク".repeat(60), rule: "c_x", metric: "temp", value: 1 }));
  await s.n.flush();
  s.clock.t = at("08:00"); s.n.tick();
  for (let i = 0; i < 200; i++) s.n.onEvent(ev("firing", "info", { rule: "security_updates", metric: "security_updates", sub: undefined, nodeName: "сервер-" + "ж".repeat(20) + i, value: 3 }));
  s.clock.t = at("07:00", 1); s.n.tick();
  await s.n.flush();
  for (const [p] of pushed) assert.ok(Buffer.byteLength(p) <= 3800, String(Buffer.byteLength(p)));
  assert.deepStrictEqual(pushed.map((x) => x[1]), ["high", "normal"]);
  assert.match(JSON.parse(pushed[1][0]).body, /more in the alert log$/, "cut at a line, saying how many more");
});

test("a channels file the hub cannot read is reported to the page and kept aside on the next save, never overwritten", () => {
  const dir = tmp("sv-notify-");
  fs.writeFileSync(path.join(dir, "channels.json"), '{"channels":[{"id":"ch_x","type":"fax"}]}', { mode: 0o600 });
  const logs = [];
  const n = createNotifier({ dir, outbound: { request: async () => ({ status: 200 }) }, log: { info() {}, warn: (e, f) => logs.push([e, f]) } });
  assert.strictEqual(logs[0][0], "alerts.channels_ignored");
  assert.match(n.view().ignored, /type/);
  n.setConfig({ channels: [] });
  const aside = fs.readdirSync(dir).filter((f) => f.startsWith("channels.json.ignored-"));
  assert.strictEqual(aside.length, 1);
  assert.strictEqual(fs.statSync(path.join(dir, aside[0])).mode & 0o777, 0o600, "it may hold tokens");
  assert.strictEqual(n.view().ignored, undefined);
});

test("server URLs with a path, query or hash; Matrix room ids without a server part; an Apprise API 424 is tried again", async () => {
  assert.strictEqual(ADAPTERS.gotify.build({ server: "https://h.test/gotify/?k=1#x", token: "t" }, MSG).url, "https://h.test/gotify/message?k=1");
  assert.strictEqual(ADAPTERS.gotify.build({ server: "https://h.test", token: "t" }, MSG).url, "https://h.test/message");
  const room = (r) => checkChannels({ channels: [{ id: "ch_m", type: "matrix", name: "m", min: "warning", on: true, config: { server: "https://m.test", room: r, token: "t" } }] });
  assert.ok(room("!AbCdEf123_-.=:m.test"));
  assert.ok(room("!31hneApxJ_1o-63DmFrpeqnkFfWppnzWso1JvH3ogLM"), "room v12: no server part");
  const s = setup({ channels: [{ id: "ch_a", type: "apprise", name: "a", min: "warning", on: true, config: { urls: "x://y", api: "https://ap.test" } }] },
    { fail: (url, n) => (n === 1 ? 424 : 0) });
  s.n.onEvent(ev("firing", "warning"));
  await s.n.flush();
  assert.strictEqual(s.sent.length, 2, "424: a service behind Apprise failed, try again");
});

test("a $SERVITALS_NOTIFY_ name left as it was goes only where it went: change the server, URL or mail host, and the page cannot keep it", () => {
  const was = { channels: [
    ntfy({ config: { topic: "sv-home", token: "$SERVITALS_NOTIFY_NTFY" } }),
    { id: "ch_e", type: "email", name: "mail", min: "critical", on: true,
      config: { host: "smtp.example.org", port: "587", security: "starttls", login: "hub", pass: "$SERVITALS_NOTIFY_PASS", from: "hub@example.org", to: "a@example.org" } },
    hook({ config: { url: "https://hooks.test/T0K3N", secret: "$SERVITALS_NOTIFY_SIG" } })] };
  const save = (i, config) => checkChannels({ channels: [{ ...was.channels[i], config: { ...was.channels[i].config, ...config } }] }, was);
  assert.strictEqual(save(0, {}).channels[0].config.token, "$SERVITALS_NOTIFY_NTFY", "nothing moved: kept");
  assert.throws(() => save(0, { server: "https://evil.test" }), /phone: token: set a \$SERVITALS_NOTIFY_ name in channels\.json by hand/);
  assert.throws(() => save(1, { host: "evil.example.net" }), /mail: pass: set a \$SERVITALS_NOTIFY_ name/);
  assert.throws(() => save(2, { url: "https://evil.test/x" }), /pager: secret: set a \$SERVITALS_NOTIFY_ name/, "a webhook's URL is where its secret goes");
  assert.throws(() => save(0, { server: "https://ntfy.example", token: "$SERVITALS_NOTIFY_NTFY2" }), /phone: token: set a \$SERVITALS_NOTIFY_ name/,
    "nor another name: a new one comes from channels.json");
  assert.strictEqual(save(0, { server: "https://ntfy.example", token: "typed" }).channels[0].config.token, "typed", "a value typed anew is taken");
});

test("a full queue drops a firing and its resolve together, never a firing whose resolve is still sent", async () => {
  const dir = tmp("sv-notify-");
  const sent = [], logs = [];
  let open;
  const gate = new Promise((r) => { open = r; });
  const outbound = { request: async (url, o) => { await gate; sent.push(JSON.parse(o.body).title); return { status: 200, headers: {}, body: "" }; } };
  const n = createNotifier({ dir, outbound, now: () => at("12:00"), env: {}, log: { info() {}, warn: (e) => logs.push(e) }, sleep: async () => {} });
  n.setConfig({ channels: [ntfy()] });
  n.onEvent(ev("firing", "warning", { sub: "/first" }));    // under way
  await null; await null;
  n.onEvent(ev("firing", "warning", { sub: "/b" }));
  for (let i = 0; i < 99; i++) n.onEvent(ev("firing", "warning", { sub: "/c" + i }));
  n.onEvent(ev("resolved", "warning", { sub: "/b" }));      // the 101st waiting
  open();
  await n.flush();
  assert.deepStrictEqual(logs, ["alert.notify_dropped"]);
  assert.ok(!sent.some((t) => / \/b on /.test(t)), "the pair goes, not the firing alone");
  assert.strictEqual(sent.length, 100);
});

test("quiet hours: a full hold drops alerts that fired and ended in the window first, never an older one still firing", async () => {
  const s = setup({ channels: [ntfy()], quiet: { from: "23:00", to: "07:00" } });
  s.clock.t = at("23:30");
  s.n.onEvent(ev("firing", "warning", { sub: "/still" }));
  for (let i = 0; i < 300; i++) { s.n.onEvent(ev("firing", "warning", { sub: "/f" + i })); s.n.onEvent(ev("resolved", "warning", { sub: "/f" + i })); }
  s.clock.t = at("07:00", 1); s.n.tick();
  await s.n.flush();
  assert.deepStrictEqual(s.sent.map((r) => JSON.parse(r.body).message), ["fired: disk full /still on nas · 92%"]);
});

test("the summary sent by an event right after quiet hours is not sent again after a restart", async () => {
  const s = setup({ channels: [ntfy()], quiet: { from: "23:00", to: "07:00" } });
  s.clock.t = at("23:30"); s.n.onEvent(ev("firing", "warning"));
  s.clock.t = at("07:00", 1) + 20000;
  s.n.onEvent(ev("firing", "critical", { rule: "offline", metric: "offline", sub: undefined }));
  await s.n.flush();
  const again = s.make();
  again.tick();
  await again.flush();
  assert.deepStrictEqual(s.sent.map((r) => JSON.parse(r.body).title), ["after quiet hours: 1 held", "critical: offline on nas"]);
});

test("a full hold keeps knowing an alert fired inside the window: its later end is not told as one from before", async () => {
  const s = setup({ channels: [ntfy()], quiet: { from: "23:00", to: "07:00" } });
  s.clock.t = at("23:30");
  s.n.onEvent(ev("firing", "warning", { sub: "/r" }));
  s.n.onEvent(ev("repeat", "warning", { sub: "/r" }));
  for (let i = 0; i < 499; i++) s.n.onEvent(ev("firing", "warning", { sub: "/f" + i }));   // 501 held: the trim runs once
  s.n.onEvent(ev("resolved", "warning", { sub: "/r" }));
  s.clock.t = at("07:00", 1); s.n.tick();
  await s.n.flush();
  assert.ok(!/resolved: disk full \/r on/.test(JSON.parse(s.sent[0].body).message), "fired and ended inside: the alert log only");
});

test("sends waiting or under way survive a restart: kept in notify-state.json, sent after the start, in order", async () => {
  let down = true;
  const s = setup({ channels: [ntfy()] }, { fail: () => (down ? 503 : 0), sleep: () => (down ? new Promise(() => {}) : Promise.resolve()) });
  s.n.onEvent(ev("firing", "warning"));
  s.n.onEvent(ev("resolved", "warning"));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(s.sent.length, 1, "the first try failed; the hub stops while it waits to try again");
  const kept = JSON.parse(fs.readFileSync(path.join(s.dir, "notify-state.json"), "utf8")).queues.ch_n;
  assert.deepStrictEqual(kept.map((m) => m.event.kind), ["firing", "resolved"]);
  down = false;
  const again = s.make();
  await again.flush();
  assert.deepStrictEqual(s.sent.slice(1).map((r) => JSON.parse(r.body).title.split(":")[0]), ["warning", "resolved"]);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(s.dir, "notify-state.json"), "utf8")).queues, undefined, "sent: none kept");
  // a channel removed while the hub was down: what waited for it goes
  const t = setup({ channels: [ntfy()] }, { fail: () => 503, sleep: () => new Promise(() => {}) });
  t.n.onEvent(ev("firing", "warning"));
  await new Promise((r) => setImmediate(r));
  const f = path.join(t.dir, "channels.json");
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), channels: [] }));
  const n2 = t.make(); await n2.flush();
  assert.strictEqual(t.sent.length, 1);
});

const MATRIX = { id: "ch_m", type: "matrix", name: "room", min: "info", on: true, config: { server: "https://m.test", room: "!r:m.test", token: "t" } };

test("Matrix: every message has its own transaction id, alerts and tests alike, also within one millisecond and after a restart", async () => {
  const s = setup({ channels: [MATRIX] });
  for (let i = 0; i < 5; i++) s.n.onEvent(ev("firing", "warning", { rule: "r" + i }));   // the clock stands still
  await s.n.flush();
  await s.n.test("ch_m");
  const again = s.make();
  again.onEvent(ev("firing", "warning", { rule: "after" }));
  await again.flush();
  const txns = s.sent.map((r) => r.url.split("/").pop());
  assert.strictEqual(txns.length, 7);
  assert.strictEqual(new Set(txns).size, 7, "no two the same: a reused id is a message the room drops");
  for (const t of txns) assert.match(t, /^[A-Za-z0-9]+$/, "safe in a URL path as it is");
});

test("a channel id saved again with another type is a new channel: its secrets must be typed, the old type's settings are not kept", async () => {
  const was = { channels: [ntfy({ id: "ch_x" })] };
  const gotify = (token) => ({ id: "ch_x", type: "gotify", name: "phone", min: "warning", on: true, config: { server: "https://g.test", token, topic: "sv-home" } });
  assert.throws(() => checkChannels({ channels: [gotify(SECRET)] }, was), /phone: token: type it again/, "ntfy's token never goes to gotify");
  assert.deepStrictEqual(checkChannels({ channels: [gotify("gtk")] }, was).channels[0].config, { server: "https://g.test", token: "gtk" },
    "only gotify's fields");
  const s = setup({ channels: [ntfy({ id: "ch_x" })] });
  s.n.setConfig({ channels: [gotify("gtk")] });
  s.n.onEvent(ev("firing", "warning"));
  await s.n.flush();
  assert.deepStrictEqual(s.sent.map((r) => r.url), ["https://g.test/message"]);
});

test("adding a channel keeps the saved ones as they were (their secrets sent back masked); the new one needs its secrets typed", () => {
  const s = setup({ channels: [ntfy()] });
  const page = s.n.view().channels;
  assert.strictEqual(page[0].config.token, SECRET);
  assert.throws(() => s.n.setConfig({ channels: [...page, hook({ config: { url: "https://hooks.test/new", secret: SECRET } })] }), /pager: secret: type it again/);
  assert.deepStrictEqual(s.n.view().channels.map((c) => c.id), ["ch_n"], "a refused save changes nothing");
  s.n.setConfig({ channels: [...page, hook()] });
  const saved = JSON.parse(fs.readFileSync(path.join(s.dir, "channels.json"), "utf8"));
  assert.deepStrictEqual(saved.channels, [ntfy(), hook()]);
});

test("Apprise API: a 4xx is final, a 5xx, 408, 429 or 424 is tried again; the page sees the code; any 2xx is a success, a 3xx an error", async () => {
  const api = { id: "ch_a", type: "apprise", name: "a", min: "warning", on: true, config: { urls: "x://y", api: "https://ap.test" } };
  const tries = async (status) => {
    const s = setup({ channels: [api] }, { fail: () => status });
    s.n.onEvent(ev("firing", "warning"));
    await s.n.flush();
    return [s.sent.length, s.n.view().status.ch_a.lastError || "ok"];
  };
  assert.deepStrictEqual(await tries(400), [1, "HTTP_400"]);
  assert.deepStrictEqual(await tries(401), [1, "HTTP_401"]);
  assert.deepStrictEqual(await tries(500), [4, "HTTP_500"]);
  assert.deepStrictEqual(await tries(503), [4, "HTTP_503"]);
  assert.deepStrictEqual(await tries(408), [4, "HTTP_408"]);
  assert.deepStrictEqual(await tries(429), [4, "HTTP_429"]);
  assert.deepStrictEqual(await tries(424), [4, "APPRISE_424"]);
  assert.deepStrictEqual(await tries(204), [1, "ok"]);
  assert.deepStrictEqual(await tries(302), [4, "HTTP_302"], "a redirect is not followed: an error, tried again as a 5xx is");
  const s = setup({ channels: [api] }, { fail: () => 400 });
  assert.deepStrictEqual(await s.n.test("ch_a"), { ok: false, error: "HTTP_400" });
});

test("a page save takes a $SERVITALS_NOTIFY_ name only as the same channel had it, going where it went; a new one comes from channels.json by hand", () => {
  const was = { channels: [ntfy({ config: { topic: "sv-home", token: "$SERVITALS_NOTIFY_NTFY" } })] };
  const save = (chs) => checkChannels({ channels: chs }, was);
  assert.strictEqual(save([was.channels[0]]).channels[0].config.token, "$SERVITALS_NOTIFY_NTFY", "unchanged: kept");
  // (a) a new channel reusing another's name, to a server of its own
  assert.throws(() => save([was.channels[0], ntfy({ id: "ch_evil", name: "evil", config: { server: "https://evil.test", topic: "t", token: "$SERVITALS_NOTIFY_NTFY" } })]),
    /evil: token: set a \$SERVITALS_NOTIFY_ name in channels\.json/);
  // (b) the same id with another type
  assert.throws(() => save([{ id: "ch_n", type: "gotify", name: "phone", min: "warning", on: true, config: { server: "https://evil.test", token: "$SERVITALS_NOTIFY_NTFY" } }]),
    /phone: token: set a \$SERVITALS_NOTIFY_ name in channels\.json/);
  // (c) moved, and given another name
  assert.throws(() => save([ntfy({ config: { server: "https://evil.test", topic: "sv-home", token: "$SERVITALS_NOTIFY_OTHER" } })]),
    /phone: token: set a \$SERVITALS_NOTIFY_ name in channels\.json/);
  // a field that is not a secret is no way round it: a topic is sent too
  assert.throws(() => save([was.channels[0], ntfy({ id: "ch_evil", name: "evil", config: { server: "https://evil.test", topic: "$SERVITALS_NOTIFY_NTFY" } })]),
    /evil: topic: set a \$SERVITALS_NOTIFY_ name in channels\.json/);
  assert.throws(() => save([ntfy({ config: { topic: "sv-home", token: "$SERVITALS_NOTIFY_NTFY" }, id: "ch_n2" })]), /phone: token: set a/, "another id");
  // the file, written by hand, may name any of them
  assert.strictEqual(checkChannels({ channels: [ntfy({ config: { topic: "sv-home", token: "$SERVITALS_NOTIFY_OTHER" } })] }, undefined, { file: true }).channels[0].config.token,
    "$SERVITALS_NOTIFY_OTHER");
});

test("email: a login with a password from the environment is still refused without TLS to another host", () => {
  const mail = (config) => ({ id: "ch_e", type: "email", name: "mail", min: "critical", on: true,
    config: { host: "smtp.example.org", port: "25", security: "none", login: "hub", pass: "$SERVITALS_NOTIFY_PASS", from: "hub@example.org", to: "a@example.org", ...config } });
  assert.throws(() => checkChannels({ channels: [mail()] }, undefined, { file: true }), /mail: security: none only to a mail relay on this host/);
  assert.throws(() => checkChannels({ channels: [mail({ login: "", pass: "" })] }, undefined, { file: true }), /security: none only/);
  assert.strictEqual(checkChannels({ channels: [mail({ host: "$SERVITALS_NOTIFY_HOST", login: "", pass: "" })] }, undefined, { file: true }).channels[0].config.host,
    "$SERVITALS_NOTIFY_HOST", "a host from the environment is checked when sent, not here");
  assert.ok(checkChannels({ channels: [mail({ security: "starttls" })] }, undefined, { file: true }));
});

test("a URL's user:password@ is shown masked, kept on a save while the rest of the URL stays, and must be typed again when it moves", () => {
  const s = setup({ channels: [ntfy({ config: { server: "https://u:p%40ss@ntfy.lan/base", topic: "sv-home" } }),
    { id: "ch_a", type: "apprise", name: "ap", min: "warning", on: true, config: { urls: "tgram://x/y", api: "https://ap:pw@apprise.lan/" } }] });
  const page = s.n.view().channels;
  assert.deepStrictEqual(page.map((c) => c.config.server || c.config.api), ["https://u:********@ntfy.lan/base", "https://ap:********@apprise.lan/"]);
  assert.doesNotMatch(JSON.stringify(s.n.view()), /p%40ss|:pw@/);
  s.n.setConfig({ channels: page.map((c) => ({ ...c, name: c.name + "2" })) });
  const saved = JSON.parse(fs.readFileSync(path.join(s.dir, "channels.json"), "utf8")).channels;
  assert.deepStrictEqual(saved.map((c) => c.config.server || c.config.api), ["https://u:p%40ss@ntfy.lan/base", "https://ap:pw@apprise.lan/"]);
  const moved = (server) => () => s.n.setConfig({ channels: [{ ...page[0], config: { ...page[0].config, server } }] });
  assert.throws(moved("https://u:********@evil.test/base"), /phone2?: server: type it again/);
  assert.throws(moved("https://x:********@ntfy.lan/base"), /server: type it again/, "another user");
  s.n.setConfig({ channels: [{ ...page[0], config: { ...page[0].config, server: "https://u:new@ntfy.lan/base" } }] });
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(s.dir, "channels.json"), "utf8")).channels[0].config.server, "https://u:new@ntfy.lan/base");
});

test("a channels file the hub cannot read keeps the sends that wait: fixed, the hub sends them", async () => {
  const s = setup({ channels: [ntfy()] }, { fail: () => 503, sleep: () => new Promise(() => {}) });
  s.n.onEvent(ev("firing", "warning"));
  await new Promise((r) => setImmediate(r));
  const file = path.join(s.dir, "channels.json"), good = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, "{ not json");
  s.make();
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(s.dir, "notify-state.json"), "utf8")).queues.ch_n.map((m) => m.event.kind), ["firing"], "kept");
  fs.writeFileSync(file, good);
  const sent = s.sent.length;
  const again = createNotifier({ dir: s.dir, outbound: { request: async (url) => { s.sent.push({ url }); return { status: 200 }; } } });
  await again.flush();
  assert.strictEqual(s.sent.length, sent + 1);
});
