// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { tmp } = require("./helpers/tmp");
const { startHub, runHubUntilExit, request, login, cookieFrom, ctlPost } = require("./helpers/hub");
const { writeFileAtomic } = require("../hub/lib/fsutil");

async function withHub(env, fn) {
  const hub = await startHub(env);
  try { await fn(hub); } finally { await hub.stop(); }
}
const tmpdir = () => tmp("sv-state-");

test("writeFileAtomic replaces the file whole and sets the mode", () => {
  const d = tmpdir();
  const f = path.join(d, "x.json");
  writeFileAtomic(f, "one", 0o600);
  writeFileAtomic(f, "two", 0o600);
  assert.strictEqual(fs.readFileSync(f, "utf8"), "two");
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepStrictEqual(fs.readdirSync(d), ["x.json"]);
});

test("STATE_DIR wins over DATA_DIR", async () => {
  const state = tmpdir();
  await withHub({ STATE_DIR: state }, async () => {
    assert.ok(fs.existsSync(path.join(state, "secret")));
  });
});

test("config.json lives in the state dir and needs a session", async () => {
  await withHub({}, async (hub) => {
    const anon = await request(hub.port, { path: "/config.json" });
    assert.match(anon.body, /authentication required/);
    const cookie = cookieFrom(await login(hub.port));
    const empty = await request(hub.port, { path: "/config.json?t=1", headers: { cookie } });
    assert.strictEqual(empty.status, 200);
    assert.strictEqual(empty.headers["cache-control"], "no-store");
    assert.deepStrictEqual(JSON.parse(empty.body), { _managed: [] }, "nothing saved, no conf.d files");
    const saved = await ctlPost(hub.port, cookie, "/__ctl/config", JSON.stringify({ title: "lab" }));
    assert.strictEqual(saved.status, 200);
    const back = await request(hub.port, { path: "/config.json", headers: { cookie } });
    assert.strictEqual(JSON.parse(back.body).title, "lab");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(hub.dataDir, "config.json"), "utf8")).title, "lab");
  });
});

test("an old www/config.json is copied to the state dir once", async () => {
  const www = tmpdir();
  fs.writeFileSync(path.join(www, "config.json"), JSON.stringify({ title: "old" }));
  await withHub({ WWW_DIR: www }, async (hub) => {
    const cookie = cookieFrom(await login(hub.port));
    const r = await request(hub.port, { path: "/config.json", headers: { cookie } });
    assert.strictEqual(JSON.parse(r.body).title, "old");
    assert.ok(fs.existsSync(path.join(www, "config.json")), "the original stays");
    assert.match(await hub.waitLog(/config\.migrated/), /config\.migrated/);
  });
});

test("the gateway creates the local node and its agent credentials", async () => {
  const dir = tmpdir();
  const first = await startHub({}, { dataDir: dir });
  const envFile = path.join(dir, "local-agent.env");
  let text;
  try {
    text = fs.readFileSync(envFile, "utf8");
    assert.match(text, new RegExp(`^HUB_URL=http://127\\.0\\.0\\.1:${first.port}\\nNODE_ID=[a-z2-7]{12}\\nNODE_SECRET=[0-9a-f]{64}\\n$`));
    assert.strictEqual(fs.statSync(envFile).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(path.join(dir, "nodes.json")).mode & 0o777, 0o600);
    const secret = /^NODE_SECRET=(.*)$/m.exec(text)[1];
    assert.ok(!first.logs().includes(secret), "the secret is never logged");
  } finally { await first.stop(); }
  const second = await startHub({ LOCAL_HUB_URL: "http://gateway:8080" }, { dataDir: dir });
  try {
    const again = fs.readFileSync(envFile, "utf8");
    assert.strictEqual(again.split("\n")[1], text.split("\n")[1], "same node id after a restart");
    assert.match(again, /^HUB_URL=http:\/\/gateway:8080$/m);
  } finally { await second.stop(); }
});

test("a broken nodes.json stops the gateway instead of replacing the nodes", async () => {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, "nodes.json"), "{ not json");
  const r = await runHubUntilExit({ STATE_DIR: dir });
  assert.strictEqual(r.code, 1);
  assert.match(r.logs, /nodes\.unreadable/);
  assert.strictEqual(fs.readFileSync(path.join(dir, "nodes.json"), "utf8"), "{ not json");
});

test("writeFileAtomic never writes through a link planted at its temp name, even in a race", () => {
  const fs2 = require("node:fs"), path2 = require("node:path");
  const dir = tmp("sv-atomic-");
  const file = path2.join(dir, "nodes.json"), target = path2.join(dir, "target");
  // an attacker that re-plants the link right after any unlink of a temp name
  const realUnlink = fs2.unlinkSync;
  fs2.unlinkSync = (p) => { realUnlink(p); if (String(p).startsWith(file + ".")) fs2.symlinkSync(target, p); };
  try {
    fs2.symlinkSync(target, `${file}.${process.pid}.tmp`);
    writeFileAtomic(file, "secret\n", 0o600);
  } finally { fs2.unlinkSync = realUnlink; }
  assert.strictEqual(fs2.existsSync(target), false, "nothing written through the link");
  assert.strictEqual(fs2.readFileSync(file, "utf8"), "secret\n");
  assert.strictEqual(fs2.statSync(file).mode & 0o777, 0o600);
});

test("first-start files and appended logs never follow a link planted at their name", async () => {
  const fs2 = require("node:fs"), path2 = require("node:path");
  const { createOnce, appendNoFollow } = require("../hub/lib/fsutil");
  const d = tmp("sv-nofollow-"), target = path2.join(d, "target");
  fs2.symlinkSync(target, path2.join(d, "bans.json"));
  createOnce(path2.join(d, "bans.json"), "{}\n");
  assert.strictEqual(fs2.existsSync(target), false, "createOnce left the link alone");
  fs2.symlinkSync(target, path2.join(d, "audit.log"));
  assert.throws(() => appendNoFollow(path2.join(d, "audit.log"), "x\n"), (e) => e.code === "ELOOP");
  assert.strictEqual(fs2.existsSync(target), false, "the append refused the link");
  // the hub itself, started over a state dir with planted links
  const { startHub } = require("./helpers/hub");
  const dataDir = tmp("sv-nofollow-hub-");
  for (const f of ["bans.json", "fails.json", "whitelist.txt"]) fs2.symlinkSync(path2.join(dataDir, "t-" + f), path2.join(dataDir, f));
  const hub = await startHub({}, { dataDir }).catch(() => null);
  if (hub) await hub.stop();
  for (const f of ["bans.json", "fails.json", "whitelist.txt"]) assert.strictEqual(fs2.existsSync(path2.join(dataDir, "t-" + f)), false, f);
});
