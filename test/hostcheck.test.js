// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { hostAllowed } = require("../hub/lib/origin");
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
