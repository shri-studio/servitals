// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { tmp } = require("./helpers/tmp");
const { execFileSync } = require("node:child_process");
const { verifyPassword } = require("../hub/lib/password");

const CTL = path.join(__dirname, "..", "bin", "servitals-ctl");
function ctl(dataDir, args, input, env = {}) {
  return execFileSync("bash", [CTL, ...args], { env: { ...process.env, DATA_DIR: dataDir, ...env }, input, stdio: "pipe" }).toString();
}
function tmpData() {
  const d = tmp("sv-ctl-");
  fs.writeFileSync(path.join(d, "bans.json"), JSON.stringify({ "203.0.113.9": { at: 0, until: 0, fails: 3 } }));
  fs.writeFileSync(path.join(d, "whitelist.txt"), "# comment\n127.0.0.1\n");
  return d;
}

test("bans lists blocked IPs and the whitelist", () => {
  const d = tmpData();
  const out = ctl(d, ["bans"]);
  assert.match(out, /203\.0\.113\.9/);
  assert.match(out, /\(permanent\)/);
  assert.match(out, /127\.0\.0\.1/);
});

test("unban removes the entry", () => {
  const d = tmpData();
  ctl(d, ["unban", "203.0.113.9"]);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(d, "bans.json"), "utf8")), {});
});

test("unban of an IPv6 address removes its /64 ban, and an old exact-address one", () => {
  const d = tmpData();
  fs.writeFileSync(path.join(d, "bans.json"), JSON.stringify({
    "2001:db8:a:b::/64": { at: 0, until: 0, fails: 3 },
    "2001:db8:a:b::5": { at: 0, until: 0, fails: 3 },
    "2001:db8:a:c::/64": { at: 0, until: 0, fails: 3 },
  }));
  assert.match(ctl(d, ["unban", "2001:DB8:A:B::5"]), /2001:db8:a:b::\/64/);
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(d, "bans.json"), "utf8"))), ["2001:db8:a:c::/64"]);
  ctl(d, ["unban", "2001:0db8:000a:000c:0:0:0:0/64"]);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(d, "bans.json"), "utf8")), {});
});

test("whitelist of an IPv6 address keeps the ban of its /64 for the rest of it", () => {
  const d = tmpData();
  fs.writeFileSync(path.join(d, "bans.json"), JSON.stringify({ "2001:db8:a:b::/64": { at: 0, until: 0, fails: 3 } }));
  ctl(d, ["whitelist", "2001:db8:a:b::5"]);
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(d, "bans.json"), "utf8"))), ["2001:db8:a:b::/64"]);
});

test("bans lists an IPv6 ban by its /64", () => {
  const d = tmpData();
  fs.writeFileSync(path.join(d, "bans.json"), JSON.stringify({ "2001:db8:a:b::/64": { at: 0, until: 0, fails: 3 } }));
  assert.match(ctl(d, ["bans"]), /2001:db8:a:b::\/64 +since/);
});

test("whitelist appends once and unbans", () => {
  const d = tmpData();
  ctl(d, ["whitelist", "203.0.113.9"]);
  ctl(d, ["whitelist", "203.0.113.9"]);
  const wl = fs.readFileSync(path.join(d, "whitelist.txt"), "utf8");
  assert.strictEqual(wl.split("\n").filter((l) => l === "203.0.113.9").length, 1);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(d, "bans.json"), "utf8")), {});
});

test("whitelist validates addresses without needing node", () => {
  const d = tmpData();
  for (const bad of ["not-an-ip", "300.1.1.1", "10.0.0.0/33", "fd00::/8", "1.2.3"]) {
    assert.throws(() => ctl(d, ["whitelist", bad]), bad);
  }
  for (const good of ["198.51.100.0/24", "10.1.2.3", "2001:db8::1", "::1"]) {
    ctl(d, ["whitelist", good]);
  }
});

test("hash-password reads stdin when not a terminal", async () => {
  const d = tmpData();
  const out = ctl(d, ["hash-password"], "long-enough-pass\n").trim();
  assert.strictEqual(await verifyPassword("long-enough-pass", out), true);
});

test("hash-password refuses short passwords", () => {
  const d = tmpData();
  assert.throws(() => ctl(d, ["hash-password"], "short\n"));
});

test("old bin/unban wrapper still works", () => {
  const d = tmpData();
  execFileSync("sh", [path.join(__dirname, "..", "bin", "unban"), "203.0.113.9"], { env: { ...process.env, DATA_DIR: d } });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(d, "bans.json"), "utf8")), {});
});

test("review: a command that fails never empties the file it was updating (unban with a damaged bans.json)", () => {
  const d = tmpData();
  const bans = path.join(d, "bans.json");
  fs.writeFileSync(bans, '{"203.0.113.9": {"at": 0,');   // cut off mid-write
  assert.throws(() => ctl(d, ["unban", "203.0.113.9"]));
  assert.strictEqual(fs.readFileSync(bans, "utf8"), '{"203.0.113.9": {"at": 0,');
  assert.deepStrictEqual(fs.readdirSync(d).sort(), ["bans.json", "whitelist.txt"], "no temp file left behind");
  ctl(d, ["whitelist", "203.0.113.9"]);   // still whitelists, and says nothing about the bans file
  assert.match(fs.readFileSync(path.join(d, "whitelist.txt"), "utf8"), /^203\.0\.113\.9$/m);
  assert.strictEqual(fs.readFileSync(bans, "utf8"), '{"203.0.113.9": {"at": 0,');
});

test("review: whitelist keeps the last line of a file that ends without a newline", () => {
  const d = tmpData();
  fs.writeFileSync(path.join(d, "whitelist.txt"), "# comment\n127.0.0.1");   // edited by hand
  ctl(d, ["whitelist", "203.0.113.9"]);
  assert.strictEqual(fs.readFileSync(path.join(d, "whitelist.txt"), "utf8"), "# comment\n127.0.0.1\n203.0.113.9\n");
});

test("review: whitelist follows no link the hub's user planted: a dangling one makes no file elsewhere", () => {
  const d = tmpData(), away = tmp("sv-ctl-away-");
  const target = path.join(away, "nologin");
  fs.rmSync(path.join(d, "whitelist.txt"));
  fs.symlinkSync(target, path.join(d, "whitelist.txt"));
  assert.throws(() => ctl(d, ["whitelist", "203.0.113.9"]), /symbolic link/);
  assert.ok(!fs.existsSync(target), "nothing written through the link");
  fs.rmSync(path.join(d, "whitelist.txt"));
  ctl(d, ["whitelist", "203.0.113.9"]);   // none there at all: made
  assert.strictEqual(fs.readFileSync(path.join(d, "whitelist.txt"), "utf8"), "203.0.113.9\n");
});

test("review: a file is rewritten through a name made for it alone: a link planted at the temp name is refused, not followed", () => {
  const d = tmpData(), away = tmp("sv-ctl-away-"), stubs = tmp("sv-ctl-stub-");
  const target = path.join(away, "victim");
  const tmpName = path.join(d, "bans.json.planted");
  fs.symlinkSync(target, tmpName);
  // the temp name is known in advance (a stub mktemp): the hub's user could plant a link there
  fs.writeFileSync(path.join(stubs, "mktemp"), `#!/bin/sh\necho "${tmpName}"\n`, { mode: 0o755 });
  assert.throws(() => ctl(d, ["unban", "203.0.113.9"], undefined, { PATH: `${stubs}:${process.env.PATH}` }));
  assert.ok(!fs.existsSync(target), "nothing written through the link");
  assert.ok(JSON.parse(fs.readFileSync(path.join(d, "bans.json"), "utf8"))["203.0.113.9"], "the file stays as it was");
});

test("review: the temp file a rewrite writes into is private from the start (it may hold a secret before its mode is set)", () => {
  const d = tmpData(), stubs = tmp("sv-ctl-stub-"), log = path.join(stubs, "mode");
  // whitelist_with runs cat with the temp file as its output: note that file's mode then
  const real = execFileSync("bash", ["-c", "command -v cat"]).toString().trim();
  fs.writeFileSync(path.join(stubs, "cat"), `#!/bin/sh\nf=$(readlink /proc/$$/fd/1); stat -c %a "$f" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
  ctl(d, ["whitelist", "203.0.113.9"], undefined, { PATH: `${stubs}:${process.env.PATH}` });
  assert.strictEqual(fs.readFileSync(log, "utf8").trim(), "600");
});

test("review: a rewrite refuses a file that is a link (root would read through it what the hub's user names)", () => {
  const d = tmpData(), away = tmp("sv-ctl-away-");
  fs.writeFileSync(path.join(away, "key"), "secret\n", { mode: 0o600 });
  fs.rmSync(path.join(d, "whitelist.txt"));
  fs.symlinkSync(path.join(away, "key"), path.join(d, "whitelist.txt"));
  assert.throws(() => ctl(d, ["whitelist", "203.0.113.9"]), /symbolic link/);
  assert.ok(fs.lstatSync(path.join(d, "whitelist.txt")).isSymbolicLink(), "left as it was");
});
