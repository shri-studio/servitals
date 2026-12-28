// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { tmp } = require("./helpers/tmp");
const { createLoginGuard } = require("../hub/lib/loginguard");

function guardIn(dir, opts = {}) {
  const warnings = [];
  const log = { warn: (event, fields) => warnings.push({ event, ...fields }) };
  const g = createLoginGuard({
    bansFile: path.join(dir, "bans.json"), failsFile: path.join(dir, "fails.json"),
    maxFails: 3, banMs: 0, log, wrongDelayMs: 0, ...opts,
  });
  return { g, warnings };
}
const wrong = (g, ip, counted = true) => g.guess(ip, counted, async () => false);
const readBans = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "bans.json"), "utf8"));

test("addresses of one IPv6 /64 share their tries and their ban", async () => {
  const dir = tmp("sv-guard-");
  const { g } = guardIn(dir);
  assert.strictEqual((await wrong(g, "2001:db8:1:2::a")).remaining, 2);
  assert.strictEqual((await wrong(g, "2001:db8:1:2::b")).remaining, 1);
  assert.strictEqual((await wrong(g, "2001:db8:1:2:ffff::c")).ban, "now");
  assert.ok(g.banInfo("2001:db8:1:2:dead:beef:0:1"), "a new address of that /64 is banned");
  assert.strictEqual(g.banInfo("2001:db8:1:3::a"), null, "another /64 is not");
  assert.deepStrictEqual(Object.keys(readBans(dir)), ["2001:db8:1:2::/64"]);
});

test("IPv4 addresses are tracked one by one", async () => {
  const dir = tmp("sv-guard-");
  const { g } = guardIn(dir);
  for (let i = 0; i < 3; i++) await wrong(g, "203.0.113.5");
  assert.ok(g.banInfo("203.0.113.5"));
  assert.strictEqual(g.banInfo("203.0.113.6"), null);
});

test("old bans and failures keyed by an exact IPv6 address count for its /64", async () => {
  const dir = tmp("sv-guard-");
  fs.writeFileSync(path.join(dir, "bans.json"), JSON.stringify({ "2001:db8::1": { at: 1, until: 0, fails: 3 } }));
  fs.writeFileSync(path.join(dir, "fails.json"), JSON.stringify({
    "2001:db8:5::1": { n: 1, last: Date.now() }, "2001:db8:5::2": { n: 1, last: Date.now() } }));
  const { g } = guardIn(dir);
  assert.ok(g.banInfo("2001:db8::77"));
  assert.strictEqual((await wrong(g, "2001:db8:5::3")).ban, "now", "two old failures of the /64 plus this one");
});

test("a big bans file is parsed once, and again only when it changes", async (t) => {
  const dir = tmp("sv-guard-");
  const bans = {};
  for (let i = 0; i < 50000; i++) bans[`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`] = { at: i, until: 0, fails: 3 };
  fs.writeFileSync(path.join(dir, "bans.json"), JSON.stringify(bans));
  const { g } = guardIn(dir, { maxEntries: 100000 });
  const reads = t.mock.method(fs, "readFileSync");
  for (let i = 0; i < 200; i++) g.banInfo("198.51.100." + (i % 250));
  const bansReads = () => reads.mock.calls.filter((c) => String(c.arguments[0]).endsWith("bans.json")).length;
  assert.strictEqual(bansReads(), 1);
  assert.ok(g.banInfo("10.0.0.5"));
  // servitals-ctl unban: a rewrite by another process is seen at the next request
  delete bans["10.0.0.5"];
  fs.writeFileSync(path.join(dir, "bans.tmp"), JSON.stringify(bans));
  fs.renameSync(path.join(dir, "bans.tmp"), path.join(dir, "bans.json"));
  assert.strictEqual(g.banInfo("10.0.0.5"), null);
  assert.strictEqual(bansReads(), 2);
});

test("over the cap, expired bans go first, then the oldest, and it is logged", async () => {
  const dir = tmp("sv-guard-");
  const t0 = Date.now();
  const bans = {
    "192.0.2.1": { at: t0 - 50, until: t0 - 1, fails: 3 },   // expired
    "192.0.2.2": { at: t0 - 40, until: 0, fails: 3 },        // oldest permanent
    "192.0.2.3": { at: t0 - 30, until: 0, fails: 3 },
    "192.0.2.4": { at: t0 - 20, until: 0, fails: 3 },
    "192.0.2.5": { at: t0 - 10, until: 0, fails: 3 },
  };
  fs.writeFileSync(path.join(dir, "bans.json"), JSON.stringify(bans));
  const { g, warnings } = guardIn(dir, { maxEntries: 5 });
  assert.ok(g.banInfo("192.0.2.2"));
  for (let i = 0; i < 3; i++) await wrong(g, "198.51.100.9");
  const kept = Object.keys(readBans(dir)).sort();
  assert.deepStrictEqual(kept, ["192.0.2.3", "192.0.2.4", "192.0.2.5", "198.51.100.9"]);
  assert.ok(warnings.some((w) => w.event === "auth.state_trimmed" && w.file === "bans" && w.dropped === 2), JSON.stringify(warnings));
});

test("failures are capped too", async () => {
  const dir = tmp("sv-guard-");
  const { g, warnings } = guardIn(dir, { maxEntries: 10 });
  for (let i = 0; i < 25; i++) await wrong(g, "198.51.100." + i);
  const fails = JSON.parse(fs.readFileSync(path.join(dir, "fails.json"), "utf8"));
  assert.ok(Object.keys(fails).length <= 10);
  assert.ok("198.51.100.24" in fails, "the newest stays");
  assert.ok(warnings.some((w) => w.event === "auth.state_trimmed" && w.file === "fails"));
});

test("many failures across addresses slow every counted guess down, never a whitelisted one", async () => {
  const dir = tmp("sv-guard-");
  let t = 1e12;
  const { g, warnings } = guardIn(dir, { now: () => t, slowFails: 5, slowWindowMs: 60e3 });
  for (let i = 0; i < 5; i++) assert.strictEqual((await wrong(g, "198.51.100." + i)).remaining, 2);
  let checked = false;
  const r = await g.guess("203.0.113.1", true, async () => { checked = true; return true; });
  assert.deepStrictEqual(r, { limited: true, slow: true });
  assert.strictEqual(checked, false, "the password is not even checked");
  assert.ok(warnings.some((w) => w.event === "auth.slowdown"));
  assert.deepStrictEqual(await g.guess("192.168.1.10", false, async () => true), { ok: true }, "LAN is exempt");
  t += 60e3;
  assert.deepStrictEqual(await g.guess("203.0.113.1", true, async () => true), { ok: true }, "over after a minute");
});

test("a bans file that does not parse keeps the bans read before, and is not overwritten", async () => {
  const dir = tmp("sv-guard-");
  fs.writeFileSync(path.join(dir, "bans.json"), JSON.stringify({ "192.0.2.7": { at: 1, until: 0, fails: 3 } }));
  const { g } = guardIn(dir);
  assert.ok(g.banInfo("192.0.2.7"));
  fs.writeFileSync(path.join(dir, "bans.json"), "{ half an edit");
  assert.ok(g.banInfo("192.0.2.7"));
  assert.strictEqual(fs.readFileSync(path.join(dir, "bans.json"), "utf8"), "{ half an edit");
});

test("servitals-ctl computes the same ban key as the hub", () => {
  const { execFileSync } = require("node:child_process");
  const { addressKey } = require("../hub/lib/clientip");
  const ctl = path.join(__dirname, "..", "bin", "servitals-ctl");
  const addrs = ["203.0.113.9", "::ffff:203.0.113.9", "::1", "2001:DB8:a:b::5", "2001:0db8:000a:00b0:1:2:3:4",
    "1:2:3:4:5:6:7:8", "fe80::1", "64:ff9b::192.0.2.1", "2001:db8:a:b::/64", "::", "2001:db8::"];
  const script = `source <(sed -n '/^ban_key() {/,/^}/p' "$0"); for a in "$@"; do ban_key "$a"; done`;
  const got = execFileSync("bash", ["-c", script, ctl, ...addrs]).toString().trim().split("\n");
  assert.deepStrictEqual(got, addrs.map((a) => addressKey(a.replace(/\/64$/, ""))));
});
