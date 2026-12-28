// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createNodeStore, newNodeId, localAgentEnv, NAME } = require("../hub/lib/nodes");

const tmpfile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sv-nodes-")), "nodes.json");
const bumpMtime = (f) => fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));

test("node ids are 12 base32 characters", () => {
  for (let i = 0; i < 50; i++) assert.match(newNodeId(), /^[a-z2-7]{12}$/);
});

test("names refuse control, bidi override and zero-width characters; other Unicode is fine", () => {
  for (const ok of ["nas", "büro-server", "サーバー", "my box (2)", "dev \u{1F469}\u200D\u{1F4BB}", "x".repeat(64)]) assert.ok(NAME.test(ok), ok);
  for (const bad of ["", "x".repeat(65), "a\u0007b", "a\u007fb", "a\u0085b", "evil\u202Etxt.exe", "a\u2066b\u2069", "a\u200Fb",
                     "a\u061Cb", "a\u200Bb", "a\u2060b", "\uFEFFnas"]) {
    assert.ok(!NAME.test(bad), JSON.stringify(bad));
  }
  assert.throws(() => createNodeStore(tmpfile()).check("nas\u202E"), /name: 1-64 printable characters/);
  // a name saved before this rule does not block a change of tags
  const f = tmpfile();
  fs.writeFileSync(f, JSON.stringify({ abcdefghijkm: { name: "old\u202Ename", secret: "ab".repeat(32), created: 1 } }));
  const store = createNodeStore(f);
  store.setTags("abcdefghijkm", ["prod"]);
  assert.deepStrictEqual(store.get("abcdefghijkm").tags, ["prod"]);
});

test("ensureLocal creates one local node, once, in a private file", () => {
  const f = tmpfile();
  const store = createNodeStore(f);
  assert.strictEqual(store.localId(), null);
  const a = store.ensureLocal("host-a");
  assert.strictEqual(a.created, true);
  assert.match(a.id, /^[a-z2-7]{12}$/);
  const n = store.get(a.id);
  assert.match(n.secret, /^[0-9a-f]{64}$/);
  assert.strictEqual(n.local, true);
  assert.strictEqual(n.name, "host-a");
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepStrictEqual(store.ensureLocal("host-b"), { id: a.id, created: false });
  assert.strictEqual(createNodeStore(f).localId(), a.id, "a second store reads the same file");
});

test("unknown and revoked nodes are not returned", () => {
  const f = tmpfile();
  const store = createNodeStore(f);
  const { id } = store.ensureLocal("h");
  assert.strictEqual(store.get("aaaaaaaaaaaa"), null);
  const all = JSON.parse(fs.readFileSync(f, "utf8"));
  all[id].revoked = true;
  fs.writeFileSync(f, JSON.stringify(all));
  bumpMtime(f);
  assert.strictEqual(store.get(id), null, "an edit on disk is picked up by mtime");
  assert.strictEqual(store.localId(), null);
});

test("a corrupt file keeps the last good copy", () => {
  const f = tmpfile();
  const store = createNodeStore(f);
  const { id } = store.ensureLocal("h");
  fs.writeFileSync(f, "{ not json");
  bumpMtime(f);
  assert.ok(store.get(id));
});

test("local-agent.env text", () => {
  assert.strictEqual(localAgentEnv("http://127.0.0.1:20002", "abcdefghijkl", "ab".repeat(32)),
    `HUB_URL=http://127.0.0.1:20002\nNODE_ID=abcdefghijkl\nNODE_SECRET=${"ab".repeat(32)}\n`);
});

test("a nodes.json that does not parse is never overwritten", () => {
  const f = tmpfile();
  fs.writeFileSync(f, '{ "abcdefghijkl": { "secret": "x", "local": true }, }');
  const before = fs.readFileSync(f, "utf8");
  assert.throws(() => createNodeStore(f).ensureLocal("h"), /does not parse/);
  assert.strictEqual(fs.readFileSync(f, "utf8"), before);
});

test("a linked agent brings its own secret; add refuses a bad one and never overwrites an unreadable file", () => {
  const f = tmpfile();
  const store = createNodeStore(f);
  const secret = "ef".repeat(32);
  const { id, secret: got } = store.add("nas", ["home"], secret);
  assert.strictEqual(got, secret);
  assert.strictEqual(store.get(id).secret, secret);
  assert.throws(() => store.add("x", [], "short"), /secret: 64 hex characters/);
  assert.throws(() => store.check("x", ["Bad Tag"]), /tag "Bad Tag"/);
  assert.strictEqual(store.check("  nas  "), "nas");
  const g = tmpfile();
  fs.writeFileSync(g, "{ half written");
  assert.throws(() => createNodeStore(g).add("nas"), /does not parse/);
  assert.strictEqual(fs.readFileSync(g, "utf8"), "{ half written");
});

test("rotate: a new secret, the old one kept for 24 hours; revoke drops both", () => {
  const f = tmpfile();
  const store = createNodeStore(f);
  const { id, secret: first } = store.add("nas");
  const before = Date.now();
  const { secret } = store.rotate(id);
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(secret, first);
  const n = store.get(id);
  assert.deepStrictEqual([n.secret, n.oldSecret], [secret, first]);
  assert.ok(n.oldUntil >= before + 24 * 3600e3 && n.oldUntil <= Date.now() + 24 * 3600e3);
  assert.ok(!JSON.stringify(store.list()).includes(first), "never listed");
  store.revoke(id);
  const raw = JSON.parse(fs.readFileSync(f, "utf8"))[id];
  assert.deepStrictEqual([raw.secret, raw.oldSecret], ["", undefined]);
  assert.throws(() => store.rotate("aaaaaaaaaaaa"), /no node/);
});

test("review: rotating twice within 24 hours keeps the original secret working", () => {
  const store = createNodeStore(tmpfile());
  const { id, secret: original } = store.add("nas");
  store.rotate(id);
  const { secret: third } = store.rotate(id);
  const n = store.get(id);
  assert.deepStrictEqual([n.secret, n.oldSecret], [third, original], "the server still holds the original");
});

test("an old secret past its 24 hours is removed from nodes.json, when the file is read and when it is saved", () => {
  const f = tmpfile();
  const store = createNodeStore(f);
  const { id: a } = store.add("nas");
  const { id: b } = store.add("pi");
  store.rotate(a);
  store.rotate(b);
  const raw = JSON.parse(fs.readFileSync(f, "utf8"));
  raw[a].oldUntil = Date.now() - 1;   // a's window is over; b's is not
  fs.writeFileSync(f, JSON.stringify(raw));
  bumpMtime(f);
  assert.deepStrictEqual([store.get(a).oldSecret, store.get(a).oldUntil], [undefined, undefined], "read: gone");
  const disk = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.deepStrictEqual([disk[a].oldSecret, disk[a].oldUntil], [undefined, undefined], "and gone from the file");
  assert.ok(disk[b].oldSecret, "one still in its window stays");
  // an edit made after the hub read the file (servitals-ctl) is never written over by the prune
  const store2 = createNodeStore(f);
  const raw2 = JSON.parse(fs.readFileSync(f, "utf8"));
  raw2[b].oldUntil = Date.now() - 1;
  fs.writeFileSync(f, JSON.stringify(raw2));
  bumpMtime(f);
  const realRead = fs.readFileSync;
  try {
    fs.readFileSync = (...args) => {
      const out = realRead(...args);
      if (args[0] === f) { fs.writeFileSync(f, JSON.stringify({ ...raw2, [b]: { ...raw2[b], name: "renamed by ctl" } })); fs.utimesSync(f, new Date(), new Date(Date.now() + 9000)); }
      return out;
    };
    store2.get(a);
  } finally { fs.readFileSync = realRead; }
  assert.strictEqual(JSON.parse(fs.readFileSync(f, "utf8"))[b].name, "renamed by ctl", "the newer edit stays");
  fs.writeFileSync(f, JSON.stringify(raw)); bumpMtime(f); store.get(a);
  // a save drops one that expired while the file sat unchanged
  const real = Date.now;
  try {
    Date.now = () => real() + 25 * 3600e3;
    store.rename(a, "nas2");
    assert.strictEqual(JSON.parse(fs.readFileSync(f, "utf8"))[b].oldSecret, undefined, "save: gone");
  } finally { Date.now = real; }
});

test("add keeps each tag once, as setTags does", () => {
  const store = createNodeStore(tmpfile());
  const { id } = store.add("web1", ["web", "web", "eu"]);
  assert.deepStrictEqual(store.list().find((n) => n.id === id).tags, ["web", "eu"]);
});

test("a node whose save failed is not kept in memory: a retry adds it once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sv-nodes-"));
  const store = createNodeStore(path.join(dir, "nodes.json"));
  store.ensureLocal("hub");
  const before = store.list().length;
  fs.chmodSync(dir, 0o500);
  try { assert.throws(() => store.add("nas")); } finally { fs.chmodSync(dir, 0o700); }
  assert.strictEqual(store.list().length, before, "the failed add left nothing behind");
  store.add("nas");
  assert.strictEqual(store.list().length, before + 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
