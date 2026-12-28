// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { tmp } = require("./helpers/tmp");
const { EventEmitter } = require("node:events");
const { startHub, request, login, cookieFrom, ctlPost } = require("./helpers/hub");

async function withHub(env, fn, opts) {
  const hub = await startHub(env, opts);
  try { await fn(hub); } finally { await hub.stop(); }
}

test("guesses sent at the same time get no more tries than MAX_FAILS", async () => {
  await withHub({ MAX_FAILS: "3" }, async (hub) => {
    const bad = { "x-forwarded-for": "203.0.113.20" };
    const all = await Promise.all(Array.from({ length: 10 }, () => login(hub.port, { pass: "x", headers: bad })));
    const checked = all.filter((r) => r.status === 401).length;
    assert.ok(checked <= 2, `${checked} guesses were checked, at most 2 may answer 401`);
    assert.strictEqual((await login(hub.port, { headers: bad })).status, 403, "the right password after the burst is refused");
  });
});

test("an old failure does not count towards a ban", async () => {
  const dataDir = tmp("sv-auth-");
  const ip = "203.0.113.21";
  fs.writeFileSync(path.join(dataDir, "fails.json"), JSON.stringify({ [ip]: { n: 2, last: Date.now() - 25 * 3600e3 } }));
  await withHub({ MAX_FAILS: "3" }, async (hub) => {
    assert.strictEqual((await login(hub.port, { pass: "x", headers: { "x-forwarded-for": ip } })).status, 401);
  }, { dataDir });
});

test("a malformed cookie or container name is a client error, not a crash", async () => {
  await withHub({ CTL_LAN_ONLY: "0" }, async (hub) => {
    const r = await request(hub.port, { path: "/", headers: { cookie: "sv_session=%E0%A4" } });
    assert.ok(r.status < 500, `cookie: got ${r.status}`);
    const cookie = cookieFrom(await login(hub.port));
    const c = await ctlPost(hub.port, cookie, "/__ctl/container/%zz/logs");
    assert.strictEqual(c.status, 400, `container: got ${c.status}`);
  });
});

test("a JSON body split inside a multibyte character arrives intact", async () => {
  const { readJson } = require("../hub/lib/body");
  const text = JSON.stringify({ title: "सर्वर" });
  const buf = Buffer.from(text);
  const req = new EventEmitter();
  const got = readJson(req, 1024);
  req.emit("data", buf.subarray(0, 12));
  req.emit("data", buf.subarray(12));
  req.emit("end");
  assert.deepStrictEqual((await got).body, { title: "सर्वर" });
});

test("a body over the limit is 413 at once, without waiting for the rest", async () => {
  const { readJson } = require("../hub/lib/body");
  const req = new EventEmitter();
  const got = readJson(req, 10);
  req.emit("data", Buffer.from('{"a":"0123456789"}'));
  assert.strictEqual((await got).code, 413);
});

test("wrong current passwords sent at the same time to /__ctl/account get no more tries than MAX_FAILS", async () => {
  await withHub({ MAX_FAILS: "3" }, async (hub) => {
    const cookie = cookieFrom(await login(hub.port));
    const post = (o) => { const body = JSON.stringify(o); return request(hub.port, { method: "POST", path: "/__ctl/account", body,
      headers: { cookie, origin: `http://127.0.0.1:${hub.port}`, "content-type": "application/json",
                 "content-length": Buffer.byteLength(body), "x-forwarded-for": "203.0.113.30" } }); };
    const all = await Promise.all(Array.from({ length: 10 }, () => post({ current: "nope", password: "brand-new-pass" })));
    const checked = all.filter((r) => /current password is wrong/.test(r.body)).length;
    assert.ok(checked <= 2, `${checked} guesses were checked, at most 2 may say wrong`);
    assert.ok(all.some((r) => r.status === 429), "the rest of the burst waits");
    assert.strictEqual((await post({ current: "correct horse battery", user: "owner" })).status, 403, "banned");
  });
});

test("a non-numeric MAX_FAILS falls back to 3 with a warning, so logins stay limited", async () => {
  await withHub({ MAX_FAILS: "three" }, async (hub) => {
    assert.match(await hub.waitLog(/config\.bad_max_fails/), /config\.bad_max_fails/);
    assert.match(await hub.waitLog(/server\.start/), /max_fails=3\b/);
    const bad = { "x-forwarded-for": "203.0.113.31" };
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await login(hub.port, { pass: "x", headers: bad })).status);
    assert.deepStrictEqual(statuses, [401, 401, 403]);
  });
});

// a body past the limit: answered 413 and the connection closed, never read to its end
function endlessPost(hub, p, headers) {
  const http = require("node:http");
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: hub.port, method: "POST", path: p,
      headers: { origin: `http://127.0.0.1:${hub.port}`, "content-length": String(1024 ** 3), ...headers } });
    let status = 0;
    const chunk = Buffer.alloc(64 * 1024, 97);
    const pump = setInterval(() => { if (!req.destroyed) req.write(chunk); }, 5);
    req.on("response", (res) => { status = res.statusCode; res.resume(); });
    const t0 = Date.now();
    req.on("close", () => { clearInterval(pump); resolve({ status, ms: Date.now() - t0 }); });
    req.on("error", () => {});
    setTimeout(() => { clearInterval(pump); req.destroy(); }, 5000);
  });
}

test("every 413 closes its connection, without reading the rest: login, controls, /link and the link API", async () => {
  await withHub({ LINK_ALLOW_LOOPBACK: "1" }, async (hub) => {
    const cookie = cookieFrom(await login(hub.port));
    for (const [p, headers] of [
      ["/__auth/login", { "content-type": "application/x-www-form-urlencoded" }],
      ["/__ctl/account", { cookie, "content-type": "application/json" }],
      ["/__ctl/config", { cookie, "content-type": "application/json" }],
      ["/link", { cookie, "content-type": "application/x-www-form-urlencoded" }],
      ["/api/v1/link/start", { "content-type": "application/json" }],
    ]) {
      const got = await endlessPost(hub, p, headers);
      assert.strictEqual(got.status, 413, p);
      assert.ok(got.ms < 4000, `${p}: connection stayed open ${got.ms} ms`);
    }
  });
});

const xff = (ip) => ({ "x-forwarded-for": ip });
const CTL = path.join(__dirname, "..", "bin", "servitals-ctl");
const { execFileSync } = require("node:child_process");

test("one IPv6 /64 gets MAX_FAILS guesses in all, whatever addresses it uses", async () => {
  await withHub({ MAX_FAILS: "3" }, async (hub) => {
    const statuses = [];
    for (let i = 1; i <= 12; i++) statuses.push((await login(hub.port, { pass: "x", headers: xff(`2001:db8:a:b::${i.toString(16)}`) })).status);
    assert.deepStrictEqual(statuses, [401, 401, 403, 403, 403, 403, 403, 403, 403, 403, 403, 403]);
    assert.strictEqual((await request(hub.port, { path: "/", headers: xff("2001:db8:a:b:1234::99") })).status, 403,
      "a new address in that /64 is blocked too");
    assert.strictEqual((await login(hub.port, { headers: xff("2001:db8:a:c::1") })).status, 302, "another /64 is not");
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(hub.dataDir, "bans.json"), "utf8"))), ["2001:db8:a:b::/64"]);
    // servitals-ctl unban with a plain address of the /64 lifts the ban, without a restart
    execFileSync("bash", [CTL, "unban", "2001:db8:a:b::5"], { env: { ...process.env, DATA_DIR: hub.dataDir }, stdio: "pipe" });
    assert.strictEqual((await login(hub.port, { headers: xff("2001:db8:a:b::7") })).status, 302);
  });
});

test("IPv4 addresses are still banned one by one", async () => {
  await withHub({ MAX_FAILS: "2" }, async (hub) => {
    assert.strictEqual((await login(hub.port, { pass: "x", headers: xff("203.0.113.40") })).status, 401);
    assert.strictEqual((await login(hub.port, { pass: "x", headers: xff("203.0.113.40") })).status, 403);
    assert.strictEqual((await login(hub.port, { headers: xff("203.0.113.41") })).status, 302);
  });
});

test("many failed logins across addresses slow down every remote login, not the LAN", async () => {
  await withHub({ MAX_FAILS: "3", WHITELIST: "192.168.7.0/24" }, async (hub) => {
    // 30 wrong guesses (the threshold) from ten addresses, three each
    await Promise.all(Array.from({ length: 30 }, (_, i) =>
      login(hub.port, { pass: "x", headers: xff(`198.51.100.${Math.floor(i / 3) + 1}`) })));
    await hub.waitLog(/auth\.slowdown/);
    assert.match(hub.logs(), /auth\.slowdown/);
    assert.strictEqual((await login(hub.port, { headers: xff("203.0.113.50") })).status, 429, "even the right password waits");
    assert.strictEqual((await login(hub.port, { headers: xff("192.168.7.20") })).status, 302, "a LAN client logs in");
  });
});
