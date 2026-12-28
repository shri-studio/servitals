// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { hostCheck } = require("../hub/lib/origin");
const hostAllowed = (...a) => !!hostCheck(...a);
const { startHub, login } = require("./helpers/hub");

const direct = { peer: "192.168.1.20", peerTrusted: false };
const req = (host, xfh) => ({ headers: { host, ...(xfh ? { "x-forwarded-host": xfh } : {}) } });

test("a login or save straight to the hub must use one of its names (DNS rebinding)", () => {
  const names = ["dash.example.org", "nas.example.com"];
  for (const ok of ["dash.example.org", "nas.example.com:20002", "192.168.1.5:20002", "[fd00::5]:20002", "localhost:20002",
    "nas", "nas.local", "nas.lan", "nas.home", "box.home.arpa", "x.internal", "nas.fritz.box", "nas.localdomain"]) {
    assert.ok(hostAllowed(req(ok), direct, names), ok);
  }
  for (const bad of ["evil.example", "evil.example:20002", "dash.example.org.evil.example", ""]) {
    assert.ok(!hostAllowed(req(bad), direct, names), bad || "(no Host)");
  }
});

test("a proxy on this host chooses its names; another trusted proxy's forwarded name is checked", () => {
  assert.ok(hostAllowed(req("dash.someone.example"), { peer: "127.0.0.1", peerTrusted: true }));
  assert.ok(hostAllowed(req("dash.someone.example"), { peer: "::1", peerTrusted: true }));
  const gateway = { peer: "172.31.250.1", peerTrusted: true };
  assert.ok(!hostAllowed(req("evil.example"), gateway), "docker-proxy passes the page's own Host");
  assert.ok(!hostAllowed(req("192.168.1.5", "evil.example"), gateway), "the forwarded name wins");
  assert.ok(hostAllowed(req("hub:20002", "nas.lan"), gateway));
  const local = { peer: "127.0.0.1", peerTrusted: true };
  assert.strictEqual(hostCheck(req("evil.example", "localhost"), local), "localProxy", "from this host Host counts too");
  assert.strictEqual(hostCheck(req("127.0.0.1:20002", "evil.example"), local), "localProxy");
  assert.strictEqual(hostCheck(req("127.0.0.1:20002", "nas.lan"), local), "ours");
  assert.strictEqual(hostCheck(req("nas.lan"), local), "ours");
});

test("the hub refuses a login under an outside name and takes PUBLIC_URL's", async () => {
  const hub = await startHub({ PUBLIC_URL: "https://dash.example.org", TRUSTED_PROXIES: "" });
  const as = (host) => login(hub.port, { origin: `http://${host}`, headers: { host } });
  try {
    const refused = await as("evil.example");
    assert.strictEqual(refused.status, 403);
    assert.match(refused.body, /ALLOWED_HOSTS/);
    assert.strictEqual((await as("dash.example.org")).status, 302);
  } finally { await hub.stop(); }
});

// DNS rebinding from a browser on the hub's own host: the page reaches the hub over
// loopback (a trusted proxy) under the attacker's name and writes its own X-Forwarded-For
test("a request under an outside name from this host is never whitelisted by its forwarded address", async () => {
  const { cookieFrom, request } = require("./helpers/hub");
  const hub = await startHub({ ALLOWED_HOSTS: "nas.example.com", DOCKER_SOCK: "/nonexistent/docker.sock" });
  const as = (host, xff, opts = {}) => login(hub.port, { origin: `http://${host}`, headers: { host, "x-forwarded-for": xff }, ...opts });
  try {
    const cookie = cookieFrom(await login(hub.port));
    const ctl = (host, xff) => request(hub.port, { method: "POST", path: "/__ctl/container/web/restart",
      headers: { cookie, host, origin: `http://${host}`, "x-forwarded-for": xff } });
    const whoami = async (host, xff) => JSON.parse((await request(hub.port, { path: "/__ctl/whoami",
      headers: { cookie, host, "x-forwarded-for": xff } })).body);

    const refused = await ctl("evil.example", "192.168.1.5");
    assert.strictEqual(refused.status, 403);
    assert.match(refused.body, /LAN-only/);
    assert.strictEqual((await whoami("evil.example", "192.168.1.5")).lan, false);
    // the page may write X-Forwarded-Host too, but not Host: from this host both must be ours
    const forged = await request(hub.port, { path: "/__ctl/whoami",
      headers: { cookie, host: "evil.example", "x-forwarded-host": "localhost", "x-forwarded-for": "192.168.1.5" } });
    assert.strictEqual(JSON.parse(forged.body).lan, false, "a forged X-Forwarded-Host");
    for (const host of [`127.0.0.1:${hub.port}`, "nas.example.com", "nas.lan"]) {
      assert.strictEqual((await whoami(host, "192.168.1.5")).lan, true, host);
      assert.doesNotMatch((await ctl(host, "192.168.1.5")).body, /LAN-only/, host);
    }

    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await as("evil.example", "192.168.1.5", { pass: "wrong" })).status);
    assert.deepStrictEqual(statuses, [401, 401, 403], "counted and banned like any outside address");
    assert.strictEqual((await as("evil.example", "192.168.1.5")).status, 403, "banned");
    await hub.waitLog(/auth\.banned/);
    assert.match(hub.logs(), /auth\.banned.*192\.168\.1\.5/);

    // under one of our names the same address is the LAN, as before
    for (let i = 0; i < 4; i++) assert.strictEqual((await as("nas.example.com", "192.168.1.6", { pass: "wrong" })).status, 401);
    assert.strictEqual((await as("nas.example.com", "192.168.1.6")).status, 302);

    // a tunnel on this host forwarding a remote user under a public name listed nowhere
    assert.strictEqual((await as("dash.example.org", "198.51.100.7")).status, 302);
  } finally { await hub.stop(); }
});

test("ALLOWED_HOSTS entries written with a port, brackets or a trailing dot still name the host", async () => {
  const { parseHostNames } = require("../hub/lib/origin");
  assert.deepStrictEqual(parseHostNames(" Hub.Example.com:8443, [fd00::5]:8443 nas.example.org. [fd00::6] ,,"),
    ["hub.example.com", "fd00::5", "nas.example.org", "fd00::6"]);
  const hub = await startHub({ ALLOWED_HOSTS: "hub.example.com:8443", TRUSTED_PROXIES: "" });
  try {
    const host = "hub.example.com:8443";
    assert.strictEqual((await login(hub.port, { origin: `http://${host}`, headers: { host } })).status, 302);
  } finally { await hub.stop(); }
});
