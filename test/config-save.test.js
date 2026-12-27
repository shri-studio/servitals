// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { startHub, login, cookieFrom, ctlPost } = require("./helpers/hub");

test("bad weather places and clocks are dropped on save and from a file saved before", async () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sv-cfg-"));
  const good = { name: "Muscat", latitude: 23.58, longitude: 58.41 }, utc = { label: "UTC", tz: "UTC" };
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ title: "lab", weather: [null, good], clocks: [{ label: "x" }, utc] }));
  const hub = await startHub({}, { dataDir });
  try {
    const cookie = cookieFrom(await login(hub.port));
    const get = async () => JSON.parse((await require("./helpers/hub").request(hub.port, { path: "/config.json", headers: { cookie } })).body);
    let c = await get();
    assert.deepStrictEqual([c.weather, c.clocks], [[good], [utc]], "an old file's bad entries never reach the page");
    const r = await ctlPost(hub.port, cookie, "/__ctl/config", JSON.stringify({ title: "lab 2",
      weather: [good, { name: "x", latitude: "1&x=2", longitude: 3 }, { name: "y", latitude: 91, longitude: 0 }],
      clocks: [null, utc, { label: 1, tz: "UTC" }] }));
    assert.strictEqual(r.status, 200, "a save always goes through");
    c = await get();
    assert.deepStrictEqual([c.title, c.weather, c.clocks], ["lab 2", [good], [utc]]);
  } finally { await hub.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test("a docker answer cut off mid-body still answers the page", async () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), net = require("node:net");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sv-dock-"));
  const sock = path.join(dir, "docker.sock");
  // headers say 1000 bytes, then the daemon goes away after 10
  const fake = net.createServer((c) => c.once("data", () => {
    c.write("HTTP/1.1 200 OK\r\ncontent-type: application/octet-stream\r\ncontent-length: 1000\r\n\r\n0123456789");
    setTimeout(() => c.destroy(), 50);
  }));
  await new Promise((r) => fake.listen(sock, r));
  const hub = await startHub({ DOCKER_SOCK: sock, CTL_LAN_ONLY: "0" });
  try {
    const cookie = cookieFrom(await login(hub.port));
    const r = await Promise.race([
      ctlPost(hub.port, cookie, "/__ctl/container/web/logs"),
      new Promise((res) => setTimeout(() => res({ status: "hung" }), 3000)),
    ]);
    assert.notStrictEqual(r.status, "hung");
  } finally { await hub.stop(); fake.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("an upstream answer cut off after its headers ends the page request and leaves the hub healthy", async () => {
  const net = require("node:net"), http = require("node:http");
  const up = net.createServer((c) => c.once("data", () => {
    c.write("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 1000\r\n\r\npartial");
    setTimeout(() => c.destroy(), 50);
  }));
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  const hub = await startHub({ UPSTREAM: `http://127.0.0.1:${up.address().port}` });
  try {
    const cookie = cookieFrom(await login(hub.port));
    const ended = await Promise.race([
      new Promise((resolve) => {
        const q = http.get({ host: "127.0.0.1", port: hub.port, path: "/x.html", headers: { cookie } }, (r) => { r.resume(); r.on("close", () => resolve(true)); });
        q.on("error", () => resolve(true));
      }),
      new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
    ]);
    assert.ok(ended, "the page's request ends when the upstream answer is cut off");
    await new Promise((r) => setTimeout(r, 200));
    const h = await require("./helpers/hub").request(hub.port, { path: "/__auth/health" });
    assert.strictEqual(h.status, 200);
    assert.doesNotMatch(hub.logs(), /uncaught|ERR_HTTP_HEADERS_SENT/i);
  } finally { await hub.stop(); up.close(); }
});
