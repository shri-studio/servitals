// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { startHub, login } = require("./helpers/hub");

// a login sent straight to the hub (no trusted proxy) under a given Host name
const loginAs = (hub, host) => login(hub.port, { origin: `http://${host}`, headers: { host } });

test("with PUBLIC_URL set, a login under a public name that is not ours is refused (DNS rebinding)", async () => {
  const hub = await startHub({ PUBLIC_URL: "https://dash.example.org", TRUSTED_PROXIES: "", ALLOWED_HOSTS: "nas.example.com" });
  try {
    assert.strictEqual((await loginAs(hub, "evil.example")).status, 403, "a rebinding page's name");
    assert.strictEqual((await loginAs(hub, "evil.example:20002")).status, 403);
    for (const ok of ["dash.example.org", "192.168.1.5:20002", "[fd00::5]:20002", "localhost:20002", "nas", "nas.local", "nas.lan", "box.home.arpa", "nas.example.com"]) {
      assert.strictEqual((await loginAs(hub, ok)).status, 302, ok);
    }
  } finally { await hub.stop(); }
});

test("without PUBLIC_URL or ALLOWED_HOSTS any name still works, as before", async () => {
  const hub = await startHub({ TRUSTED_PROXIES: "" });
  try {
    assert.strictEqual((await loginAs(hub, "my-own.example")).status, 302);
  } finally { await hub.stop(); }
});
