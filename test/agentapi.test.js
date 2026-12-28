// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { startHub, request, login, cookieFrom, ctlPost, audits } = require("./helpers/hub");
const { signRequest, signReply } = require("../hub/lib/agentsig");
const { tmp } = require("./helpers/tmp");

const PUSH = "/api/v1/agent/push";
const WAIT = "/api/v1/agent/wait";

function creds(hub) {
  const env = fs.readFileSync(path.join(hub.dataDir, "local-agent.env"), "utf8");
  const get = (k) => new RegExp(`^${k}=(.*)$`, "m").exec(env)[1];
  return { id: get("NODE_ID"), secret: get("NODE_SECRET") };
}
let lastTs = 0;
const nextTs = () => String(lastTs = Math.max(Date.now(), lastTs + 1));

function signed(hub, c, { method = "POST", path: p = PUSH, body = "", ts = nextTs(), headers = {}, secret = c.secret } = {}) {
  const buf = Buffer.from(body);
  return request(hub.port, {
    method, path: p, body: buf.length ? buf : undefined,
    headers: {
      "content-type": "application/json", "content-length": buf.length,
      "x-servitals-proto": "1", "x-servitals-agent": "test/0", "x-servitals-node": c.id,
      "x-servitals-ts": ts, "x-servitals-sig": signRequest(secret, method, p.split("?")[0], ts, buf),
      ...headers,
    },
  }).then((r) => ({ ...r, ts }));
}
const snap = (extra = {}) => JSON.stringify({ schema: 1, ts: Date.now(), interval: 60, host: { name: "t", os: "linux" }, ...extra });
const err = (r) => JSON.parse(r.body).error;
const replyOk = (r, c) => r.headers["x-servitals-sig"] === signReply(c.secret, r.ts, r.body);

async function withHub(fn, env = {}) {
  const hub = await startHub(env);
  try { await fn(hub, creds(hub)); } finally { await hub.stop(); }
}

test("a signed push is stored, answered with a signed reply and served as /data.json", async () => {
  await withHub(async (hub, c) => {
    const cookie = cookieFrom(await login(hub.port));
    const before = await request(hub.port, { path: "/data.json", headers: { cookie } });
    assert.strictEqual(before.status, 503);
    const r = await signed(hub, c, { body: snap() });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true });
    assert.ok(replyOk(r, c), "reply signature");
    const d = await request(hub.port, { path: "/data.json?t=1", headers: { cookie } });
    assert.strictEqual(d.status, 200);
    assert.strictEqual(d.headers["cache-control"], "no-store");
    assert.strictEqual(JSON.parse(d.body).host.name, "t");
    const anon = await request(hub.port, { path: "/data.json" });
    assert.match(anon.body, /authentication required/);
    assert.doesNotMatch(hub.logs(), new RegExp(c.secret));
  });
});

test("refusals follow the protocol", async () => {
  await withHub(async (hub, c) => {
    assert.strictEqual((await signed(hub, c, { body: snap(), headers: { "x-servitals-proto": "2" } })).status, 426);
    const unknown = await signed(hub, { ...c, id: "aaaaaaaaaaaa" }, { body: snap() });
    assert.deepStrictEqual([unknown.status, err(unknown)], [401, "unknown_node"]);
    const skew = await signed(hub, c, { body: snap(), ts: String(Date.now() - 200000) });
    assert.deepStrictEqual([skew.status, err(skew)], [401, "clock_skew"]);
    assert.strictEqual(typeof JSON.parse(skew.body).hub_ms, "number");
    const badSig = await signed(hub, c, { body: snap(), secret: "ff".repeat(32) });
    assert.deepStrictEqual([badSig.status, err(badSig)], [401, "bad_signature"]);
    assert.strictEqual((await signed(hub, c, { body: snap(), path: PUSH + "?x=1" })).status, 400);
    assert.strictEqual((await signed(hub, c, { method: "GET", body: "" })).status, 405);
    for (const [body, where] of [["[1]", "$"], ["nope", "$"],
                                 ['{"schema":2,"ts":1,"interval":60,"host":{"name":"x"}}', "$.schema"],
                                 ['{"schema":1,"interval":60,"host":{"name":"x"}}', "$.ts"],
                                 ['{"schema":1,"ts":1,"interval":60,"host":"x"}', "$.host"],
                                 ['{"schema":1,"ts":1,"interval":1,"host":{"name":"x"}}', "$.interval"]]) {
      const bad = await signed(hub, c, { body });
      assert.deepStrictEqual([bad.status, err(bad), JSON.parse(bad.body).path], [422, "invalid_snapshot", where], body);
    }
    const big = await signed(hub, c, { body: snap({ pad: "x".repeat(300 * 1024) }) });
    assert.deepStrictEqual([big.status, err(big)], [413, "too_large"]);
    const ok = await signed(hub, c, { body: snap() });
    assert.strictEqual(ok.status, 200);
    const replay = await signed(hub, c, { body: snap(), ts: ok.ts });
    assert.deepStrictEqual([replay.status, err(replay)], [401, "replay"]);
    const soon = await signed(hub, c, { body: snap() });
    assert.deepStrictEqual([soon.status, err(soon)], [429, "rate_limited"]);
    assert.ok(Number(soon.headers["retry-after"]) >= 1);
  });
});

test("a browser ban never blocks the agent API", async () => {
  await withHub(async (hub, c) => {
    fs.writeFileSync(path.join(hub.dataDir, "bans.json"),
      JSON.stringify({ "127.0.0.1": { at: Date.now(), until: 0, fails: 3 } }));
    assert.strictEqual((await request(hub.port, { path: "/" })).status, 403);
    assert.strictEqual((await signed(hub, c, { body: snap() })).status, 200);
  });
});

test("wait: held, replaced by a newer wait, woken by refresh", async () => {
  await withHub(async (hub, c) => {
    const cookie = cookieFrom(await login(hub.port));
    const first = signed(hub, c, { method: "GET", path: WAIT, headers: { "x-servitals-wait": "30" } });
    await new Promise((r) => setTimeout(r, 300));
    const second = signed(hub, c, { method: "GET", path: WAIT, headers: { "x-servitals-wait": "30" } });
    const replaced = await first;
    assert.strictEqual(replaced.status, 204);
    assert.ok(replyOk(replaced, c), "204 is signed too");
    await new Promise((r) => setTimeout(r, 300));
    const refresh = await ctlPost(hub.port, cookie, "/__ctl/refresh");
    assert.deepStrictEqual(JSON.parse(refresh.body), { ok: true, woke: true, fresh: false });
    const woken = await second;
    assert.strictEqual(woken.status, 200);
    assert.deepStrictEqual(JSON.parse(woken.body), { sample: true });
    assert.ok(replyOk(woken, c));
    const idle = await ctlPost(hub.port, cookie, "/__ctl/refresh");
    assert.strictEqual(JSON.parse(idle.body).woke, false, "nobody waiting");
  });
});

test("refresh right after a push does not wake the agent; the wait times out with 204", async () => {
  await withHub(async (hub, c) => {
    const cookie = cookieFrom(await login(hub.port));
    assert.strictEqual((await signed(hub, c, { body: snap() })).status, 200);
    const started = Date.now();
    const wait = signed(hub, c, { method: "GET", path: WAIT, headers: { "x-servitals-wait": "1" } });
    await new Promise((r) => setTimeout(r, 300));
    const refresh = await ctlPost(hub.port, cookie, "/__ctl/refresh");
    assert.deepStrictEqual(JSON.parse(refresh.body), { ok: true, woke: false, fresh: true });
    const r = await wait;
    assert.strictEqual(r.status, 204);
    assert.ok(Date.now() - started >= 4500, "X-Servitals-Wait is clamped to at least 5 s");
  });
});

test("the latest snapshot and the local node survive a restart", async () => {
  const dir = tmp("sv-api-");
  const a = await startHub({}, { dataDir: dir });
  const c = creds(a);
  try { assert.strictEqual((await signed(a, c, { body: snap({ host: { name: "kept" } }) })).status, 200); }
  finally { await a.stop(); }
  const b = await startHub({}, { dataDir: dir });
  try {
    assert.deepStrictEqual(creds(b), c);
    const cookie = cookieFrom(await login(b.port));
    const d = await request(b.port, { path: "/data.json", headers: { cookie } });
    assert.strictEqual(JSON.parse(d.body).host.name, "kept");
  } finally { await b.stop(); }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a second refresh within 5 s of a wake does not wake the agent again", async () => {
  await withHub(async (hub, c) => {
    const cookie = cookieFrom(await login(hub.port));
    const first = signed(hub, c, { method: "GET", path: WAIT, headers: { "x-servitals-wait": "30" } });
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(JSON.parse((await ctlPost(hub.port, cookie, "/__ctl/refresh")).body).woke, true);
    assert.strictEqual((await first).status, 200);
    // the agent re-arms at once, before its push has landed
    const started = Date.now();
    const second = signed(hub, c, { method: "GET", path: WAIT, headers: { "x-servitals-wait": "5" } });
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(JSON.parse((await ctlPost(hub.port, cookie, "/__ctl/refresh")).body).woke, false);
    assert.strictEqual((await second).status, 204, "left waiting, not woken twice");
    assert.ok(Date.now() - started >= 4500);
  });
});

test("an address that keeps failing authentication is slowed down", async () => {
  await withHub(async (hub, c) => {
    for (let i = 0; i < 30; i++) {
      assert.strictEqual((await signed(hub, c, { body: snap(), secret: "ab".repeat(32) })).status, 401);
    }
    const blocked = await signed(hub, c, { body: snap() });
    assert.strictEqual(blocked.status, 429, "even a good request waits out the minute");
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
  });
});

test("a captured push cannot be replayed after a hub restart", async () => {
  const dir = tmp("sv-api-");
  const a = await startHub({}, { dataDir: dir });
  const c = creds(a);
  const body = snap();
  let first;
  try {
    first = await signed(a, c, { body });
    assert.strictEqual(first.status, 200);
  } finally { await a.stop(); }
  const b = await startHub({}, { dataDir: dir });
  try {
    const again = await signed(b, c, { body, ts: first.ts });
    assert.deepStrictEqual([again.status, JSON.parse(again.body).error], [401, "replay"]);
    assert.strictEqual(fs.statSync(path.join(dir, "replay.json")).mode & 0o777, 0o600);
  } finally { await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("failures of one node or of unknown ids never lock out another node at the same address", async () => {
  await withHub(async (hub, c) => {
    const other = JSON.parse(require("node:child_process").execFileSync(process.execPath,
      [path.join(__dirname, "..", "hub", "lib", "nodes.js"), path.join(hub.dataDir, "nodes.json"), "add", "other"]).toString());
    for (let i = 0; i < 30; i++) {
      assert.strictEqual((await signed(hub, c, { body: snap(), secret: "ab".repeat(32) })).status, 401);
      assert.strictEqual((await signed(hub, { ...c, id: "aaaaaaaaaaaa" }, { body: snap() })).status, 401);
    }
    assert.strictEqual((await signed(hub, { ...c, id: "aaaaaaaaaaaa" }, { body: snap() })).status, 429, "junk ids are slowed down");
    assert.strictEqual((await signed(hub, other, { body: snap() })).status, 200, "a healthy node behind the same address still pushes");
  });
});

test("replays are not counted as authentication failures", async () => {
  await withHub(async (hub, c) => {
    const ok = await signed(hub, c, { body: snap() });
    for (let i = 0; i < 35; i++) assert.strictEqual((await signed(hub, c, { body: snap(), ts: ok.ts })).status, 401);
    const wait = await signed(hub, c, { method: "GET", path: WAIT, headers: { "x-servitals-wait": "5" } });
    assert.strictEqual(wait.status, 204);
  });
});

test("a push with a bad optional group is stored without it, says what was dropped, and logs it once", async () => {
  await withHub(async (hub, c) => {
    const cookie = cookieFrom(await login(hub.port));
    const bad = () => snap({ fans: [{ label: "f", rpm: 1350000 }], mem: { total: 100, used: 50 } });
    const count = () => (hub.logs().match(/api\.groups_dropped/g) || []).length;
    const pause = () => new Promise((ok) => setTimeout(ok, 5100));   // the hub stores one push per 5 s
    const r = await signed(hub, c, { body: bad() });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, dropped: ["$.fans[0].rpm"] });
    assert.ok(replyOk(r, c), "the reply is signed");
    const d = JSON.parse((await request(hub.port, { path: "/data.json?t=1", headers: { cookie } })).body);
    assert.strictEqual(d.fans, undefined, "the bad group is not stored");
    assert.deepStrictEqual(d.mem, { total: 100, used: 50 }, "the rest is");
    await new Promise((ok) => setTimeout(ok, 200));
    assert.strictEqual(count(), 1);
    assert.match(await hub.waitLog(/api\.groups_dropped.*\$\.fans\[0\]\.rpm/), /api\.groups_dropped.*\$\.fans\[0\]\.rpm/);
    await pause();
    assert.strictEqual((await signed(hub, c, { body: bad() })).status, 200);
    await new Promise((ok) => setTimeout(ok, 200));
    assert.strictEqual(count(), 1, "the same bad sensor again: not logged again");
    await pause();
    assert.deepStrictEqual(JSON.parse((await signed(hub, c, { body: snap() })).body), { ok: true });
    await pause();
    await signed(hub, c, { body: bad() });
    await new Promise((ok) => setTimeout(ok, 200));
    assert.strictEqual(count(), 1, "a flapping sensor (bad, good, bad) is not logged again within the hour");
  });
});

test("history: a push becomes series the page can ask for, and they outlive a restart", async () => {
  const dataDir = tmp("sv-hub-");   // kept across the restart
  const hub = await startHub({}, { dataDir });
  const c = creds(hub);
  try {
    const cookie = cookieFrom(await login(hub.port));
    const get = async (q) => request(hub.port, { path: "/__ctl/history?" + q, headers: { cookie } });
    assert.strictEqual((await signed(hub, c, { body: snap({ cpu: { usage: 12, cores: 2 }, mem: { total: 200, used: 50 },
      disks: [{ mount: "/", pct: 40 }] }) })).status, 200);
    const list = JSON.parse((await get("series=list")).body);
    assert.deepStrictEqual(list.series.sort(), ["cpu", "disk./.used", "mem"]);
    const r = await get("series=cpu&range=1h");
    assert.strictEqual(r.status, 200);
    const h = JSON.parse(r.body);
    assert.strictEqual(h.step, 60);
    // the last point with data: the push's minute (a later minute may have begun meanwhile)
    const lastData = (points) => points.filter((p) => p[1] !== null).at(-1).slice(1);
    assert.deepStrictEqual(lastData(h.points), [12, 12, 12]);
    assert.deepStrictEqual(lastData(JSON.parse((await get(`node=${c.id}&series=mem&range=24h`)).body).points), [25, 25, 25]);
    assert.strictEqual((await get("series=load1&range=1h")).status, 404);
    const long = await get("series=ctr.web.cpu&range=7d");
    assert.deepStrictEqual([long.status, JSON.parse(long.body).error], [404, "containers keep 24 h"], "says why a long container range is empty");
    assert.strictEqual((await get("series=cpu&range=2h")).status, 400);
    assert.strictEqual((await get("node=bbbbbbbbbbbb&series=cpu&range=1h")).status, 404);
    assert.strictEqual((await request(hub.port, { path: "/__ctl/history?series=cpu&range=1h" })).status, 401, "logged in only");
    await hub.stop();
    const again = await startHub({}, { dataDir });
    try {
      const cookie2 = cookieFrom(await login(again.port));
      const back = JSON.parse((await request(again.port, { path: "/__ctl/history?series=cpu&range=1h", headers: { cookie: cookie2 } })).body);
      assert.deepStrictEqual(back.points.filter((p) => p[1] !== null).at(-1).slice(1), [12, 12, 12], "flushed on SIGTERM");
    } finally { await again.stop(); }
  } finally { await hub.stop().catch(() => {}); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test("SIGTERM: a push still in flight is kept: history is written after pushes stop, not before", async () => {
  const dataDir = tmp("sv-hub-");
  const hub = await startHub({}, { dataDir });
  const c = creds(hub);
  try {
    const buf = Buffer.from(snap({ cpu: { usage: 77, cores: 2 } })), ts = nextTs();
    const http = require("node:http");
    let answer;
    const answered = new Promise((ok) => { answer = ok; });
    const req = http.request({ host: "127.0.0.1", port: hub.port, method: "POST", path: PUSH, headers: {
      "content-type": "application/json", "content-length": buf.length, "x-servitals-proto": "1", "x-servitals-node": c.id,
      "x-servitals-ts": ts, "x-servitals-sig": signRequest(c.secret, "POST", PUSH, ts, buf) } }, (res) => { res.resume(); answer(res.statusCode); });
    req.on("error", () => answer("error"));
    req.flushHeaders();
    await new Promise((ok) => setTimeout(ok, 200));   // the hub is reading the body
    const stopped = hub.stop();                         // SIGTERM now
    await new Promise((ok) => setTimeout(ok, 200));
    req.end(buf);
    assert.strictEqual(await answered, 200, "the push in flight is answered");
    await stopped;
    const again = await startHub({}, { dataDir });
    try {
      const cookie = cookieFrom(await login(again.port));
      const back = JSON.parse((await request(again.port, { path: "/__ctl/history?series=cpu&range=1h", headers: { cookie } })).body);
      assert.deepStrictEqual(back.points.filter((p) => p[1] !== null).at(-1).slice(1), [77, 77, 77], "written to history");
    } finally { await again.stop(); }
  } finally { await hub.stop().catch(() => {}); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test("alerts: a push that meets a rule shows as firing; it can be muted; the log keeps it", async () => {
  await withHub(async (hub, c) => {
    const cookie = cookieFrom(await login(hub.port));
    const get = async () => JSON.parse((await request(hub.port, { path: "/__ctl/alerts", headers: { cookie } })).body);
    assert.deepStrictEqual((await get()).firing, []);
    assert.strictEqual((await signed(hub, c, { body: snap({ ubuntu: { rebootRequired: true } }) })).status, 200);
    const a = await get();
    assert.deepStrictEqual(a.firing.map((f) => [f.rule, f.severity, f.node, f.muted]), [["reboot_required", "info", c.id, false]]);
    assert.ok(Math.abs(a.now - Date.now()) < 5000, "the hub's clock, for 'for <time>'");
    assert.deepStrictEqual(a.recent.map((e) => [e.kind, e.rule]), [["firing", "reboot_required"]]);
    assert.match(await hub.waitLog(/event=alert\.firing.*rule=reboot_required/), /event=alert\.firing.*rule=reboot_required/);
    const until = Date.now() + 3600000;
    const m = await ctlPost(hub.port, cookie, "/__ctl/alerts/mute", JSON.stringify({ rule: "reboot_required", until }));
    assert.strictEqual(m.status, 200);
    assert.strictEqual((await get()).firing[0].muted, true);
    assert.strictEqual((await ctlPost(hub.port, cookie, "/__ctl/alerts/mute", JSON.stringify({ until }))).status, 400, "a rule or a node");
    assert.strictEqual((await request(hub.port, { path: "/__ctl/alerts" })).status, 401, "logged in only");
  });
});

test("alerts: after a hub restart, a node is offline only once its own limit passed since the hub started", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "hub", "server.js"), "utf8");
  assert.match(src, /lastPush: rec \? Math\.max\(rec\.at, HUB_START\) : null/);
  assert.match(src, /^const HUB_START = Date\.now\(\);/m);
});

test("alerts: the page gets the running mutes, can unmute, and sees each node's count on the fleet", async () => {
  await withHub(async (hub, c) => {
    const cookie = cookieFrom(await login(hub.port));
    const get = async (p) => JSON.parse((await request(hub.port, { path: p, headers: { cookie } })).body);
    assert.strictEqual((await signed(hub, c, { body: snap({ ubuntu: { rebootRequired: true, security: 2 } }) })).status, 200);
    const card = async () => (await get("/__ctl/nodes")).find((n) => n.id === c.id).alerts;
    assert.deepStrictEqual(await card(), { count: 2, worst: "info" });
    const until = Date.now() + 3600000;
    assert.strictEqual((await ctlPost(hub.port, cookie, "/__ctl/alerts/mute", JSON.stringify({ node: c.id, until }))).status, 200);
    assert.deepStrictEqual((await get("/__ctl/alerts")).mutes, { rules: {}, nodes: { [c.id]: until } });
    assert.strictEqual(await card(), null, "nothing told: no badge");
    assert.strictEqual((await ctlPost(hub.port, cookie, "/__ctl/alerts/mute", JSON.stringify({ node: c.id, until: Date.now() }))).status, 200);
    assert.deepStrictEqual((await get("/__ctl/alerts")).mutes, { rules: {}, nodes: {} }, "unmuted");
    assert.deepStrictEqual(await card(), { count: 2, worst: "info" });
  });
});

test("alerts: a mute runs for a time the hub counts from its own clock; until 0 unmutes; a bad time is refused", async () => {
  await withHub(async (hub, c) => {
    const cookie = cookieFrom(await login(hub.port));
    const mutes = async () => JSON.parse((await request(hub.port, { path: "/__ctl/alerts", headers: { cookie } })).body).mutes;
    const post = (b) => ctlPost(hub.port, cookie, "/__ctl/alerts/mute", JSON.stringify(b));
    const before = Date.now();
    assert.strictEqual((await post({ node: c.id, for: 3600000 })).status, 200);
    const until = (await mutes()).nodes[c.id];
    assert.ok(until >= before + 3600000 && until <= Date.now() + 3600000, "the hub's now plus the time");
    assert.strictEqual((await post({ node: c.id, until: 0 })).status, 200);
    assert.deepStrictEqual((await mutes()).nodes, {}, "until 0: unmuted, whatever the browser's clock says");
    for (const bad of [-1, 0, 367 * 86400000, "1h", null]) {
      assert.strictEqual((await post({ node: c.id, for: bad })).status, 400, `for: ${bad}`);
    }
    assert.strictEqual((await post({ node: c.id, for: 3600000, until: 0 })).status, 400, "one of the two");
  });
});

test("alert rules: the page reads and saves them; they apply at once, survive a restart, and a bad set is refused", async () => {
  const dir = tmp("sv-api-");
  const a = await startHub({}, { dataDir: dir });
  const c = creds(a);
  let revBefore;
  const own = { id: "c_upd", name: "any update", metric: "security_updates", op: ">=", threshold: 1, for: 0, severity: "warning",
                scope: { node: c.id } };
  try {
    const cookie = cookieFrom(await login(a.port));
    const get = async (p) => JSON.parse((await request(a.port, { path: p, headers: { cookie } })).body);
    const r0 = await get("/__ctl/alerts/rules");
    assert.deepStrictEqual(r0.saved, { rules: [] });
    assert.strictEqual(r0.defaults.find((r) => r.id === "disk_full").for, 5, "minutes");
    assert.ok(r0.metrics.includes("disk.used") && !r0.metrics.includes("offline"));
    const save = (body) => ctlPost(a.port, cookie, "/__ctl/alerts/rules", JSON.stringify(body));
    const refused = await save({ rules: [{ id: "cpu", severity: "page" }] });
    assert.strictEqual(refused.status, 400);
    assert.match(JSON.parse(refused.body).error, /severity/);
    assert.strictEqual((await save({ rules: [own, { id: "reboot_required", off: true }] })).status, 200);
    assert.match(await a.waitLog(/event=alert\.rules_saved/), /event=alert\.rules_saved/);
    const lastSave = () => audits(dir).filter((e) => e.event === "alert.rules_saved").at(-1);
    const saved = lastSave();
    assert.deepStrictEqual([saved.rules, saved.changed], [2, ["c_upd", "reboot_required"]], "the audit names the rules changed");
    assert.strictEqual((await signed(a, c, { body: snap({ ubuntu: { rebootRequired: true, security: 2 } }) })).status, 200);
    assert.deepStrictEqual((await get("/__ctl/alerts")).firing.map((f) => f.rule).sort(), ["c_upd", "security_updates"], "applied at once");
    assert.strictEqual((await ctlPost(a.port, cookie, "/__ctl/alerts/mute", JSON.stringify({ rule: "c_upd", for: 60000 }))).status, 200,
      "a rule of one's own can be muted");
    const al = JSON.parse((await request(a.port, { path: "/__ctl/alerts", headers: { cookie } })).body);
    assert.deepStrictEqual(al.rules.c_upd, { name: "any update", metric: "security_updates" }, "the page can name a rule of one's own");
    assert.strictEqual(al.firing.find((f) => f.rule === "c_upd").name, "any update");
    // a mute that outlives its rule can still be undone
    assert.strictEqual((await save({ rules: [{ id: "reboot_required", off: true }] })).status, 200);
    assert.deepStrictEqual(lastSave().changed, ["c_upd"], "a removed rule counts as changed, an unchanged one does not");
    assert.strictEqual((await ctlPost(a.port, cookie, "/__ctl/alerts/mute", JSON.stringify({ rule: "c_upd", until: 0 }))).status, 200);
    assert.strictEqual((await request(a.port, { path: "/__ctl/alerts/rules" })).status, 401);
    revBefore = [(await get("/__ctl/alerts/rules")).rev, (await get("/__ctl/alerts/channels")).rev];
  } finally { await a.stop(); }
  const b = await startHub({}, { dataDir: dir });
  try {
    const cookie = cookieFrom(await login(b.port));
    const r1 = JSON.parse((await request(b.port, { path: "/__ctl/alerts/rules", headers: { cookie } })).body);
    assert.deepStrictEqual(r1.saved.rules.map((r) => r.id), ["reboot_required"], "kept");
    const ch1 = JSON.parse((await request(b.port, { path: "/__ctl/alerts/channels", headers: { cookie } })).body);
    assert.deepStrictEqual([r1.rev, ch1.rev], revBefore, "a restart keeps the revisions: a page open across it can still save");
    assert.strictEqual((await signed(b, c, { body: snap({ ubuntu: { rebootRequired: true, security: 2 } }) })).status, 200);
    const f = JSON.parse((await request(b.port, { path: "/__ctl/alerts", headers: { cookie } })).body).firing;
    assert.ok(!f.some((x) => x.rule === "reboot_required"), "still off after the restart");
  } finally { await b.stop(); }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("alert rules: a rules file that cannot be read leaves the defaults, and says so", async () => {
  const dir = tmp("sv-api-");
  fs.mkdirSync(path.join(dir, "alerts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "alerts", "rules.json"), '{"rules":[{"id":"cpu","severity":"page"}]}');
  const h = await startHub({}, { dataDir: dir });
  try {
    assert.match(await h.waitLog(/event=alerts\.rules_ignored/), /event=alerts\.rules_ignored/);
    const cookie = cookieFrom(await login(h.port));
    const r = JSON.parse((await request(h.port, { path: "/__ctl/alerts/rules", headers: { cookie } })).body);
    assert.deepStrictEqual(r.saved, { rules: [] });
    assert.match(r.ignored, /cpu: severity/, "the page is told why");
    assert.strictEqual((await ctlPost(h.port, cookie, "/__ctl/alerts/rules", JSON.stringify({ rules: [{ id: "memory", threshold: 80 }] }))).status, 200);
    const aside = fs.readdirSync(path.join(dir, "alerts")).filter((f) => f.startsWith("rules.json.ignored-"));
    assert.strictEqual(aside.length, 1, "the file it could not read is kept aside, not overwritten");
    assert.strictEqual(fs.readFileSync(path.join(dir, "alerts", aside[0]), "utf8"), '{"rules":[{"id":"cpu","severity":"page"}]}');
    const r2 = JSON.parse((await request(h.port, { path: "/__ctl/alerts/rules", headers: { cookie } })).body);
    assert.strictEqual(r2.ignored, undefined);
  } finally { await h.stop(); }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("alert rules: a server revoked after it was named stays savable; a new name must be a server there is", async () => {
  await withHub(async (hub) => {
    const other = JSON.parse(require("node:child_process").execFileSync(process.execPath,
      [path.join(__dirname, "..", "hub", "lib", "nodes.js"), path.join(hub.dataDir, "nodes.json"), "add", "other"]).toString());
    const cookie = cookieFrom(await login(hub.port));
    const save = (body) => ctlPost(hub.port, cookie, "/__ctl/alerts/rules", JSON.stringify(body));
    const rules = { rules: [{ id: "cpu", overrides: [{ node: other.id, off: true }] }] };
    assert.strictEqual((await save(rules)).status, 200);
    assert.strictEqual((await ctlPost(hub.port, cookie, `/__ctl/node/${other.id}/revoke`)).status, 200);
    assert.strictEqual((await save({ rules: [...rules.rules, { id: "memory", threshold: 80 }] })).status, 200, "the revoked server's override is kept");
    const fresh = await save({ rules: [{ id: "cpu", overrides: [{ node: "nodecccccccc", off: true }] }] });
    assert.deepStrictEqual([fresh.status, JSON.parse(fresh.body).error], [400, "cpu: override 1: no such server"]);
    // the common mistakes carry a code (and the rule) the page has words for; the English stays beside it
    const coded = async (rule) => { const r = JSON.parse((await save({ rules: [rule] })).body); return [r.code, r.at, typeof r.error]; };
    assert.deepStrictEqual(await coded({ id: "cpu", overrides: [{ node: "nodecccccccc", off: true }] }), ["server", "cpu", "string"]);
    assert.deepStrictEqual(await coded({ id: "c_y", name: "mine", metric: "cpu", op: ">=", threshold: 1, scope: { node: "nodecccccccc" } }),
      ["server", "mine", "string"]);
    assert.deepStrictEqual(await coded({ id: "c_x", name: "", metric: "cpu", op: ">=", threshold: 1 }), ["name", "c_x", "string"]);
    assert.deepStrictEqual(await coded({ id: "c_x", name: "my: rule", metric: "cpu", op: ">=", threshold: "a" }), ["threshold", "my: rule", "string"]);
    assert.deepStrictEqual(await coded({ id: "memory", for: 1.5 }), ["for", "memory", "string"]);
    assert.deepStrictEqual(await coded({ id: "memory", threshold: 80, clear: 90 }), ["clear", "memory", "string"]);
    assert.deepStrictEqual(await coded({ id: "memory", overrides: [{ tag: "a", threshold: 1 }, { tag: "a", threshold: 2 }] }), ["twice", "memory", "string"]);
    assert.deepStrictEqual(await coded({ id: "memory", severity: "page" }), [undefined, undefined, "string"], "others: the hub's words only");
  }, { CTL_LAN_ONLY: "0" });
});

test("alerts: a rules or channels file changed by hand while the hub runs is read again; a save from the copy before gets 409", async () => {
  await withHub(async (hub) => {
    const cookie = cookieFrom(await login(hub.port));
    const get = async (p) => JSON.parse((await request(hub.port, { path: p, headers: { cookie } })).body);
    const save = (p, b) => ctlPost(hub.port, cookie, p, JSON.stringify(b));
    const ch = { id: "ch_w", type: "webhook", name: "hook", min: "warning", on: true, config: { url: "https://hooks.test/a" } };
    for (const [p, file, first, byHand, later] of [
      ["/__ctl/alerts/rules", "rules.json", { rules: [{ id: "memory", threshold: 80 }] }, { rules: [{ id: "cpu", off: true }] },
        (r) => ({ rules: [...r.saved.rules, { id: "memory", threshold: 70 }] })],
      ["/__ctl/alerts/channels", "channels.json", { channels: [ch] }, { channels: [{ ...ch, config: { url: "$SERVITALS_NOTIFY_HOOK" } }] },
        (r) => ({ channels: r.channels, quiet: { from: "23:00", to: "07:00" } })],
    ]) {
      assert.strictEqual((await save(p, first)).status, 200);
      const old = (await get(p)).rev;
      const f = path.join(hub.dataDir, "alerts", file);
      const edit = JSON.stringify(byHand, null, 2) + "\n";
      fs.writeFileSync(f, edit);
      const stale = await save(p, { ...first, rev: old });
      assert.strictEqual(stale.status, 409, file + ": a save from before the hand edit is refused");
      assert.strictEqual(JSON.parse(stale.body).error, "changed since it was loaded");
      assert.strictEqual(fs.readFileSync(f, "utf8"), edit, file + ": the hand edit survives");
      const now = await get(p);
      assert.notStrictEqual(now.rev, old);
      assert.strictEqual(JSON.parse(stale.body).rev, now.rev);
      assert.deepStrictEqual(file === "rules.json" ? now.saved : { channels: now.channels.map((c) => c.config.url) },
        file === "rules.json" ? byHand : { channels: ["$SERVITALS_NOTIFY_HOOK"] }, file + ": the page gets the hand edit after a reload");
      assert.strictEqual((await save(p, { ...later(now), rev: now.rev })).status, 200, file + ": after a reload the save works");
      assert.match(fs.readFileSync(f, "utf8"), file === "rules.json" ? /"cpu"/ : /\$SERVITALS_NOTIFY_HOOK/, file + ": and keeps what was edited by hand");
      // a hand edit it cannot read (half written, a typo): the page is told, what runs stays
      const running = await get(p);
      fs.writeFileSync(f, "{");
      const told = await get(p);
      assert.ok(told.ignored, file + ": the page is told");
      assert.deepStrictEqual(file === "rules.json" ? told.saved : told.channels, file === "rules.json" ? running.saved : running.channels,
        file + ": the rules or channels that ran keep running");
      // a load of the page reads a hand edit at once too
      const before = (await get(p)).rev;
      fs.writeFileSync(f, edit);
      const loaded = await get(p);
      assert.notStrictEqual(loaded.rev, before, file + ": a load reads a hand edit");
      assert.deepStrictEqual(file === "rules.json" ? loaded.saved : { channels: loaded.channels.map((c) => c.config.url) },
        file === "rules.json" ? byHand : { channels: ["$SERVITALS_NOTIFY_HOOK"] });
    }
  }, { CTL_LAN_ONLY: "0" });
});

test("alert channels: saved from the page with secrets masked; an alert reaches a webhook; send test answers", async () => {
  const got = [];
  const dest = require("node:http").createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { got.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) }); res.writeHead(req.url === "/gone" ? 410 : 200); res.end(); });
  });
  await new Promise((r) => dest.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${dest.address().port}/hook`;
  try {
    await withHub(async (hub, c) => {
      const cookie = cookieFrom(await login(hub.port));
      const get = async () => JSON.parse((await request(hub.port, { path: "/__ctl/alerts/channels", headers: { cookie } })).body);
      const save = (b) => ctlPost(hub.port, cookie, "/__ctl/alerts/channels", JSON.stringify(b));
      assert.deepStrictEqual((await get()).channels, []);
      const ch = { id: "ch_w", type: "webhook", name: "hook", min: "warning", on: true, config: { url } };
      assert.strictEqual((await save({ channels: [ch] })).status, 200);
      assert.match(await hub.waitLog(/event=alert\.channels_saved/), /event=alert\.channels_saved/);
      assert.deepStrictEqual((await get()).channels[0].config, { url: "********" }, "a webhook URL is a secret");
      assert.strictEqual(fs.statSync(path.join(hub.dataDir, "alerts", "channels.json")).mode & 0o777, 0o600);
      assert.strictEqual((await save({ channels: [{ ...ch, config: { url: "********" } }] })).status, 200, "masked: kept");
      const bad = await save({ channels: [{ ...ch, min: "page" }] });
      assert.deepStrictEqual([bad.status, JSON.parse(bad.body).error], [400, "hook: min: one of critical, warning, info"]);
      const coded = async (b) => { const r = JSON.parse((await save(b)).body); return [r.code, r.at, r.field]; };
      assert.deepStrictEqual(await coded({ channels: [{ ...ch, config: {} }] }), ["needed", "hook", "url"]);
      assert.deepStrictEqual(await coded({ channels: [{ ...ch, id: "ch_new", config: { url: "********" } }] }), ["retype", "hook", "url"],
        "a masked secret the channel never had");
      assert.deepStrictEqual(await coded({ channels: [{ ...ch, id: "ch_new", config: { url: "$SERVITALS_NOTIFY_HOOK" } }] }), ["envref", "hook", "url"],
        "a $SERVITALS_NOTIFY_ name the channel never had");
      assert.deepStrictEqual(await coded({ channels: [{ ...ch, config: { url: "x".repeat(3000) } }] }), ["long", "hook", "url"]);
      assert.deepStrictEqual(await coded({ channels: [{ ...ch, name: " " }] }), ["name", "channel 1", undefined]);
      assert.deepStrictEqual(await coded({ channels: [ch], quiet: { from: "22:00", to: "22:00" } }), ["quiet", undefined, undefined]);
      assert.deepStrictEqual(await coded({ channels: [ch], digestAt: "8" }), ["digest", undefined, undefined]);
      // reboot_required raised to warning, so it is sent at once
      assert.strictEqual((await ctlPost(hub.port, cookie, "/__ctl/alerts/rules", JSON.stringify({ rules: [{ id: "reboot_required", severity: "warning" }] }))).status, 200);
      assert.strictEqual((await signed(hub, c, { body: snap({ ubuntu: { rebootRequired: true } }) })).status, 200);
      for (let i = 0; i < 50 && !got.length; i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepStrictEqual([got[0].url, got[0].body.kind], ["/hook", "alert"]);
      assert.match(got[0].body.title, /^warning: reboot required on \S/);
      const t = JSON.parse((await ctlPost(hub.port, cookie, "/__ctl/alerts/channels/test", JSON.stringify({ id: "ch_w" }))).body);
      assert.deepStrictEqual(t, { ok: true });
      assert.match(await hub.waitLog(/event=alert\.channel_test.*channel=ch_w/), /event=alert\.channel_test.*channel=ch_w/, "a test is a call out of the hub: audited");
      assert.strictEqual(got[1].body.kind, "test");
      assert.strictEqual((await save({ channels: [{ ...ch, config: { url: url.replace("/hook", "/gone") } }] })).status, 200);
      assert.deepStrictEqual(JSON.parse((await ctlPost(hub.port, cookie, "/__ctl/alerts/channels/test", JSON.stringify({ id: "ch_w" }))).body), { ok: false, error: "HTTP_410" });
      assert.strictEqual((await get()).status.ch_w.lastError, "HTTP_410");
      assert.doesNotMatch(hub.logs(), /127\.0\.0\.1:\d+\/(hook|gone)/, "the hub's log never shows a channel's URL");
      assert.strictEqual((await request(hub.port, { path: "/__ctl/alerts/channels" })).status, 401);
    });
  } finally { dest.close(); }
});

test("Web Push: a browser subscribes, gets a channel, receives an alert it can decrypt; a gone subscription is removed", async () => {
  const { decrypt, UA } = require("./helpers/push");
  const { execFileSync } = require("node:child_process");
  const dir = tmp("sv-push-");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c"),
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const got = [];
  let answer = 201;
  const service = require("node:https").createServer({ key: fs.readFileSync(path.join(dir, "k")), cert: fs.readFileSync(path.join(dir, "c")) }, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { got.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(answer); res.end(); });
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  const endpoint = `https://127.0.0.1:${service.address().port}/push/abc`;
  try {
    await withHub(async (hub, c) => {
      const cookie = cookieFrom(await login(hub.port));
      const get = async (p) => JSON.parse((await request(hub.port, { path: p, headers: { cookie } })).body);
      const p0 = await get("/__ctl/push");
      assert.strictEqual(Buffer.from(p0.publicKey, "base64url").length, 65);
      assert.deepStrictEqual([p0.devices, p0.https], [[], false]);
      const sub = (b) => ctlPost(hub.port, cookie, "/__ctl/push/subscribe", JSON.stringify(b));
      assert.strictEqual((await sub({ subscription: { endpoint: endpoint.replace("https", "http"), keys: { p256dh: UA.public, auth: UA.auth } } })).status, 400, "https only");
      const r = JSON.parse((await sub({ subscription: { endpoint, keys: { p256dh: UA.public, auth: UA.auth } }, label: "Android Chrome" })).body);
      assert.deepStrictEqual([r.ok, r.channelAdded], [true, true]);
      const devs = (await get("/__ctl/push")).devices;
      assert.deepStrictEqual(devs.map((d) => [d.label, d.service]), [["Android Chrome", `127.0.0.1:${service.address().port}`]]);
      assert.doesNotMatch(JSON.stringify(devs), /push\/abc/, "the page never sees an endpoint");
      assert.strictEqual(fs.statSync(path.join(hub.dataDir, "push-subscriptions.json")).mode & 0o777, 0o600);
      assert.strictEqual(fs.statSync(path.join(hub.dataDir, "vapid.json")).mode & 0o777, 0o600);
      assert.strictEqual((await get("/__ctl/alerts/channels")).channels[0].type, "webpush");
      assert.strictEqual((await ctlPost(hub.port, cookie, "/__ctl/alerts/rules", JSON.stringify({ rules: [{ id: "reboot_required", severity: "warning" }] }))).status, 200);
      assert.strictEqual((await signed(hub, c, { body: snap({ ubuntu: { rebootRequired: true } }) })).status, 200);
      for (let i = 0; i < 100 && !got.length; i++) await new Promise((res) => setTimeout(res, 20));
      assert.strictEqual(got[0].headers["content-encoding"], "aes128gcm");
      assert.match(got[0].headers.authorization, new RegExp(`^vapid t=.+, k=${p0.publicKey}$`));
      const msg = JSON.parse(decrypt(got[0].body));
      assert.match(msg.title, /^warning: reboot required on /);
      assert.deepStrictEqual([msg.url, msg.tag], [`/#node=${c.id}`, `reboot_required|${c.id}|`]);
      // a push service that refuses this hub's key (403): the subscription can never work, so it goes
      answer = 403;
      assert.strictEqual((await sub({ subscription: { endpoint: endpoint + "2", keys: { p256dh: UA.public, auth: UA.auth } } })).status, 200);
      await ctlPost(hub.port, cookie, "/__ctl/alerts/channels/test", JSON.stringify({ id: "ch_webpush" }));
      assert.deepStrictEqual((await get("/__ctl/push")).devices, [], "both refused: both gone");
      assert.match(await hub.waitLog(/event=push\.subscription_rejected/), /event=push\.subscription_rejected/);
      assert.strictEqual((await sub({ subscription: { endpoint, keys: { p256dh: UA.public, auth: UA.auth } } })).status, 200);
      answer = 410;
      assert.deepStrictEqual(JSON.parse((await ctlPost(hub.port, cookie, "/__ctl/alerts/channels/test", JSON.stringify({ id: "ch_webpush" }))).body),
        { ok: false, error: "EPUSH_NONE" }, "the only device was gone");
      assert.deepStrictEqual((await get("/__ctl/push")).devices, [], "410: the subscription is gone");
      assert.match(await hub.waitLog(/event=push\.subscription_gone/), /event=push\.subscription_gone/);
      assert.match(await hub.waitLog(/event=push\.subscribed/), /event=push\.subscribed/);
      assert.doesNotMatch(hub.logs(), /push\/abc/, "never an endpoint in the log");
    }, { NODE_EXTRA_CA_CERTS: path.join(dir, "c") });
  } finally { service.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("alert rules and channels: a save from a stale copy is refused 409 with the current revision; a fresh one or none is kept", async () => {
  await withHub(async (hub) => {
    const cookie = cookieFrom(await login(hub.port));
    const get = async (p) => JSON.parse((await request(hub.port, { path: p, headers: { cookie } })).body);
    const save = (p, b) => ctlPost(hub.port, cookie, p, JSON.stringify(b));
    const ch = (name) => ({ channels: [{ id: "ch_w", type: "webhook", name, min: "warning", on: true, config: { url: "http://127.0.0.1:9/h" } }] });
    for (const [p, body, other, read] of [
      ["/__ctl/alerts/rules", { rules: [{ id: "memory", threshold: 80 }] }, { rules: [{ id: "memory", threshold: 70 }] }, (d) => d.saved.rules],
      ["/__ctl/alerts/channels", ch("one"), ch("two"), (d) => d.channels.map((c) => c.name)],
    ]) {
      const r0 = (await get(p)).rev;
      assert.match(r0, /^[0-9a-f]{12}$/, p);
      // two tabs load the same revision; the first save wins and gets a new one
      const first = await save(p, { ...body, rev: r0 });
      assert.strictEqual(first.status, 200, p);
      const r1 = JSON.parse(first.body).rev;
      assert.ok(r1 && r1 !== r0, `${p}: a new revision`);
      assert.strictEqual((await get(p)).rev, r1, `${p}: the one GET shows`);
      const kept = read(await get(p));
      // the second, from the copy loaded before, is refused and changes nothing
      const stale = await save(p, { ...other, rev: r0 });
      assert.deepStrictEqual([stale.status, JSON.parse(stale.body)], [409, { error: "changed since it was loaded", rev: r1 }], p);
      assert.deepStrictEqual(read(await get(p)), kept, `${p}: not overwritten`);
      // a save without a revision (an older page, a script) is kept as before
      const none = await save(p, other);
      assert.strictEqual(none.status, 200, p);
      assert.notStrictEqual(JSON.parse(none.body).rev, r1, p);
    }
  });
});

test("alert rules and channels: a body over the limit is 413 too large, not invalid json", async () => {
  await withHub(async (hub) => {
    const cookie = cookieFrom(await login(hub.port));
    const big = JSON.stringify({ rules: [], pad: "x".repeat(70 * 1024) });
    for (const p of ["/__ctl/alerts/rules", "/__ctl/alerts/channels"]) {
      const r = await ctlPost(hub.port, cookie, p, big);
      assert.deepStrictEqual([r.status, JSON.parse(r.body).error], [413, "too large: at most 64 KiB"], p);
    }
  });
});

// in-process: createAgentApi with fake requests, so two requests can overlap at will
const { EventEmitter } = require("node:events");
const { createAgentApi, FAIL_LIMIT, FAIL_TRACKED } = require("../hub/lib/agentapi");
const NODE = { id: "abcdefghijkm", secret: "cd".repeat(32) };
function inProcess({ now = Date.now, log = { info() {}, warn() {}, error() {} } } = {}) {
  return createAgentApi({ nodes: { get: (id) => (id === NODE.id ? { secret: NODE.secret } : null) }, log,
                          onSnapshot() {}, now, clientIp: (req) => req.ip });
}
function fakeCall(api, { ts, id = NODE.id, ip = "192.0.2.1", body = null }) {
  const req = new EventEmitter();
  const [method, p, buf] = body === null ? ["GET", WAIT, Buffer.alloc(0)] : ["POST", PUSH, Buffer.from(body)];
  Object.assign(req, { url: p, method, ip, resume() {}, headers: {
    "x-servitals-proto": "1", "x-servitals-node": id, "x-servitals-ts": String(ts),
    "x-servitals-sig": signRequest(NODE.secret, method, p, String(ts), buf), "x-servitals-wait": "5" } });
  const res = new EventEmitter();
  let done;
  res.answer = new Promise((r) => { done = r; });
  Object.assign(res, { status: 0, writableEnded: false, writeHead(s) { this.status = s; },
                       end(b) { this.writableEnded = true; done({ status: this.status, body: b || "" }); } });
  api.handle(req, res);
  return { res, finish: () => { if (buf.length) req.emit("data", buf); req.emit("end"); } };
}
const tick = () => new Promise((r) => setImmediate(r));

test("overlapping waits never move the replay mark back: the newer timestamp stays refused", async () => {
  const api = inProcess();
  const t = Date.now();
  const newer = fakeCall(api, { ts: t + 2 }), older = fakeCall(api, { ts: t + 1 });
  newer.finish(); await tick();
  older.finish(); await tick();
  const again = fakeCall(api, { ts: t + 2 });
  again.finish();
  const r = await again.res.answer;
  assert.deepStrictEqual([r.status, err(r)], [401, "replay"]);
  api.close();
});

test("a captured request replayed while the original is still in flight is refused", async () => {
  const api = inProcess();
  const t = Date.now();
  const first = fakeCall(api, { ts: t }), copy = fakeCall(api, { ts: t });
  first.finish(); await tick();
  copy.finish();
  const r = await copy.res.answer;
  assert.deepStrictEqual([r.status, err(r)], [401, "replay"]);
  api.close();
});

test("a flood of failing addresses does not reset the limit of one that earned it", () => {
  let t = 1e12;
  const api = inProcess({ now: () => t });
  const unknown = (ip) => fakeCall(api, { ts: t, id: "aaaaaaaaaaaa", ip });
  for (let i = 0; i < FAIL_LIMIT; i++) unknown("198.51.100.9");
  for (let i = 0; i <= FAIL_TRACKED; i++) unknown(`2001:db8::${i.toString(16)}`);
  assert.strictEqual(unknown("198.51.100.9").res.status, 429, "the offender is still slowed down");
});

test("a flapping sensor logs its dropped set once an hour at most; forget() drops what was logged", async () => {
  let t = 1e12;
  const logged = [];
  const api = inProcess({ now: () => t, log: { info() {}, error() {}, warn: (e) => logged.push(e) } });
  const push = async (bad) => {
    t += 6000;   // one push per 5 s is stored
    const c = fakeCall(api, { ts: t, body: snap(bad ? { fans: [{ label: "f", rpm: 1350000 }] } : {}) });
    c.finish();
    const r = await c.res.answer;
    assert.strictEqual(r.status, 200, r.body);
  };
  const count = () => logged.filter((e) => e === "api.groups_dropped").length;
  await push(true);
  await push(false);
  await push(true);
  assert.strictEqual(count(), 1, "bad, good, bad: logged once");
  t += 3600e3;
  await push(true);
  assert.strictEqual(count(), 2, "an hour later it is logged again");
  api.forget(NODE.id);
  await push(true);
  assert.strictEqual(count(), 3, "a revoked and re-added node starts afresh");
  api.close();
});

test("forget() (a revoke) answers the node's open wait and drops its replay marks, on disk too", async () => {
  const replayFile = path.join(tmp("sv-replay-"), "replay.json");
  const other = "zzzzzzzzzzzz";
  fs.writeFileSync(replayFile, JSON.stringify({ [`${other} push`]: 5 }));
  const api = createAgentApi({ nodes: { get: (id) => (id === NODE.id ? { secret: NODE.secret } : null) },
                               log: { info() {}, warn() {}, error() {} }, onSnapshot() {}, replayFile, clientIp: (req) => req.ip });
  const w = fakeCall(api, { ts: Date.now() });
  w.finish(); await tick();
  assert.ok(Object.keys(JSON.parse(fs.readFileSync(replayFile, "utf8"))).includes(`${NODE.id} wait`));
  api.forget(NODE.id);
  const r = await w.res.answer;
  assert.deepStrictEqual([r.status, err(r)], [401, "unknown_node"]);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(replayFile, "utf8")), { [`${other} push`]: 5 }, "only the other node's mark stays");
  api.close();
});

test("SIGTERM with a long poll open on a kept-alive connection exits at once, not at the 3 s fallback", async () => {
  const hub = await startHub();
  const c = creds(hub);
  const http = require("node:http");
  const agent = new http.Agent({ keepAlive: true });
  try {
    const ts = nextTs();
    const answered = new Promise((ok) => {
      const req = http.request({ host: "127.0.0.1", port: hub.port, path: WAIT, agent, headers: {
        "x-servitals-proto": "1", "x-servitals-node": c.id, "x-servitals-ts": ts, "x-servitals-wait": "30",
        "x-servitals-sig": signRequest(c.secret, "GET", WAIT, ts, Buffer.alloc(0)) } }, (res) => { res.resume(); res.on("end", () => ok(res.statusCode)); });
      req.on("error", () => ok("error"));
      req.end();
    });
    await new Promise((ok) => setTimeout(ok, 300));   // the wait is open
    const t0 = Date.now();
    await hub.stop();
    const ms = Date.now() - t0;
    assert.strictEqual(await answered, 204);
    assert.ok(ms < 2000, `exit took ${ms} ms`);
  } finally { agent.destroy(); await hub.stop().catch(() => {}); }
});
