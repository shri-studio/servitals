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

test("an endless login body is answered 413 and its connection closed", async () => {
  const http = require("node:http");
  await withHub({}, async (hub) => {
    const got = await new Promise((resolve) => {
      const req = http.request({ host: "127.0.0.1", port: hub.port, method: "POST", path: "/__auth/login",
        headers: { origin: `http://127.0.0.1:${hub.port}`, "content-type": "application/x-www-form-urlencoded" } });
      let status = 0;
      const chunk = Buffer.alloc(64 * 1024, 97);
      const pump = setInterval(() => { if (!req.destroyed) req.write(chunk); }, 5);
      req.on("response", (res) => { status = res.statusCode; res.resume(); });
      const t0 = Date.now();
      req.on("close", () => { clearInterval(pump); resolve({ status, ms: Date.now() - t0 }); });
      req.on("error", () => {});
      setTimeout(() => { clearInterval(pump); req.destroy(); }, 5000);
    });
    assert.strictEqual(got.status, 413);
    assert.ok(got.ms < 4000, `connection stayed open ${got.ms} ms`);
  });
});

test("wrong current passwords sent at the same time to /__ctl/account get no more tries than MAX_FAILS", async () => {
  await withHub({ MAX_FAILS: "3" }, async (hub) => {
    const cookie = cookieFrom(await login(hub.port));
    const body = JSON.stringify({ current: "nope", password: "brand-new-pass" });
    const all = await Promise.all(Array.from({ length: 10 }, () => request(hub.port, { method: "POST", path: "/__ctl/account", body,
      headers: { cookie, origin: `http://127.0.0.1:${hub.port}`, "content-type": "application/json",
                 "content-length": Buffer.byteLength(body), "x-forwarded-for": "203.0.113.30" } })));
    const checked = all.filter((r) => /current password is wrong/.test(r.body)).length;
    assert.ok(checked <= 2, `${checked} guesses were checked, at most 2 may say wrong`);
    assert.ok(all.some((r) => r.status === 429), "the rest of the burst waits");
    const right = JSON.stringify({ current: "correct horse battery", user: "owner" });
    const after = await request(hub.port, { method: "POST", path: "/__ctl/account", body: right,
      headers: { cookie, origin: `http://127.0.0.1:${hub.port}`, "content-type": "application/json",
                 "content-length": Buffer.byteLength(right), "x-forwarded-for": "203.0.113.30" } });
    assert.strictEqual(after.status, 403, "banned");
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

test("every 413 closes its connection: controls, /link and the link API", async () => {
  await withHub({ LINK_ALLOW_LOOPBACK: "1" }, async (hub) => {
    const cookie = cookieFrom(await login(hub.port));
    for (const [p, headers] of [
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
