// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
// every temporary directory under one, removed when this file's tests end
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sv-test-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test("ONCE=1 writes one snapshot of this host and exits", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "sv-agent-"));
  const out = path.join(dir, "data.json");
  const r = spawnSync("bash", [path.join(__dirname, "..", "agent", "collect.sh")], {
    env: { ...process.env, HOST_ROOT: "/", OUT_FILE: out, ONCE: "1", DISKS: "/", DOCKER_SOCK: "/nonexistent", STATE_DIR: dir },
    timeout: 30000,
  });
  assert.strictEqual(r.status, 0, r.stderr.toString());
  assert.match(r.stdout.toString(), /event=agent\.start .*interval=60 .*mode=file/);
  const d = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.ok(d.host.name.length > 0);
  assert.ok(d.mem.total > 0);
  assert.ok(d.cpu.cores >= 1);
  assert.strictEqual(d.disks[0].mount, "/");
  assert.strictEqual(d.disks[0].mounted, true);
  assert.deepStrictEqual(d.docker, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("COLLECT_<GROUP>=0 turns a group off", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "sv-agent-"));
  const out = path.join(dir, "data.json");
  const r = spawnSync("bash", [path.join(__dirname, "..", "agent", "collect.sh")], {
    env: { ...process.env, HOST_ROOT: "/", OUT_FILE: out, STATE_DIR: dir, ONCE: "1", DISKS: "/",
           COLLECT_DOCKER: "0", COLLECT_TEMP: "0", COLLECT_NET: "0", COLLECT_PRESSURE: "0", COLLECT_DISKS: "0",
           COLLECT_PROCESSES: "0", COLLECT_UBUNTU: "0",
           COLLECT_HARDWARE: "0" },
    timeout: 30000,
  });
  assert.strictEqual(r.status, 0, r.stderr.toString());
  const d = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.strictEqual(d.docker, null);
  assert.strictEqual(d.temp, null);
  assert.strictEqual(d.net, null);
  assert.strictEqual(d.pressure, null);
  assert.strictEqual(d.disks, null);
  assert.strictEqual(d.io, null, "io follows COLLECT_DISKS");
  assert.strictEqual(d.processes, null);
  assert.strictEqual(d.ubuntu, null);
  for (const k of ["fans", "voltages", "battery"]) assert.strictEqual(d[k], null, k);
  assert.ok(d.mem.total > 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a group whose output is not JSON becomes null alone; the rest of the tick is kept", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "sv-agent-"));
  const agent = path.join(dir, "agent");
  fs.cpSync(path.join(__dirname, "..", "agent"), agent, { recursive: true });
  // sourced last, so these replace the real groups: output that starts like JSON but is not
  fs.writeFileSync(path.join(agent, "lib", "zz-broken.sh"),
    "ubuntu_json() { echo '{\"broken'; }\nprocesses_json() { echo '[1,'; }\nhardware_json() { echo '{} {'; }\n");
  const out = path.join(dir, "data.json");
  const r = spawnSync("bash", [path.join(agent, "collect.sh")], {
    env: { ...process.env, HOST_ROOT: "/", OUT_FILE: out, STATE_DIR: dir, ONCE: "1", DISKS: "/", COLLECT_DOCKER: "0" },
    timeout: 30000,
  });
  assert.strictEqual(r.status, 0, r.stderr.toString());
  const d = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.strictEqual(d.ubuntu, null);
  assert.strictEqual(d.processes, null);
  for (const k of ["fans", "voltages", "battery"]) assert.strictEqual(d[k], null, k);
  assert.ok(d.mem.total > 0, "the other groups are kept");
  // group() fills the variable it is named, whatever that name (none of its own may hide it)
  const g = spawnSync("bash", ["-c", `eval "$(sed -n '/^group() {/,/^}/p' "$1")"; f() { echo '{"a":1}'; }
    for v in out _out x; do group "$v" f; printf '%s ' "\${!v}"; done`, "_", path.join(agent, "collect.sh")], { encoding: "utf8" });
  assert.strictEqual(g.stdout, '{"a":1} {"a":1} {"a":1} ', g.stderr);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a host that denies the cpu and memory files still reports what it can (a phone under Termux)", () => {
  const root = fs.mkdtempSync(path.join(TMP, "sv-root-"));
  for (const [f, text] of Object.entries({ "etc/hostname": "phone\n", "proc/uptime": "100.0 50.0\n",
    "proc/1/mountinfo": "25 1 8:2 / / rw - ext4 /dev/root rw\n" })) {
    fs.mkdirSync(path.join(root, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  const dir = fs.mkdtempSync(path.join(TMP, "sv-agent-"));
  const out = path.join(dir, "data.json");
  const r = spawnSync("bash", [path.join(__dirname, "..", "agent", "collect.sh")], {
    env: { ...process.env, HOST_ROOT: root, OUT_FILE: out, STATE_DIR: dir, ONCE: "1", DISKS: "/", COLLECT_DOCKER: "0" },
    timeout: 30000,
  });
  assert.strictEqual(r.status, 0, r.stderr.toString());
  const d = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.strictEqual(d.host.name, "phone");
  assert.strictEqual(d.cpu, null);
  assert.strictEqual(d.mem, null);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

test("review: when the network interface goes away (renamed, unplugged), the next tick picks the new one", async () => {
  const root = fs.mkdtempSync(path.join(TMP, "sv-root-"));
  const put = (f, text) => { fs.mkdirSync(path.join(root, path.dirname(f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
  const route = (iface) => `Iface\tDestination\tGateway\tFlags\n${iface}\t00000000\t0101A8C0\t0003\n`;
  put("etc/hostname", "box\n");
  put("proc/1/net/route", route("eth0"));
  put("sys/class/net/eth0/statistics/rx_bytes", "1\n");
  const stub = fs.mkdtempSync(path.join(TMP, "sv-stub-"));
  fs.writeFileSync(path.join(stub, "vnstat"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const dir = fs.mkdtempSync(path.join(TMP, "sv-agent-"));
  const out = path.join(dir, "data.json");
  const child = require("node:child_process").spawn("bash", [path.join(__dirname, "..", "agent", "collect.sh")], {
    env: { ...process.env, PATH: `${stub}:${process.env.PATH}`, HOST_ROOT: root, OUT_FILE: out, STATE_DIR: dir, INTERVAL: "3600",
           NET_IFACE: "", DISKS: "/", COLLECT_DOCKER: "0", COLLECT_PROCESSES: "0", COLLECT_UBUNTU: "0", COLLECT_HARDWARE: "0" },
    stdio: "ignore",
  });
  const iface = async (want) => {
    for (let i = 0; i < 100; i++) {
      try { const n = JSON.parse(fs.readFileSync(out, "utf8")).net; if (n && n.iface === want) return; } catch { /* not written yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`no snapshot with ${want}: ${fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "none"}`);
  };
  try {
    await iface("eth0");
    fs.rmSync(path.join(root, "sys/class/net/eth0"), { recursive: true });
    put("sys/class/net/eth1/statistics/rx_bytes", "2\n");
    put("proc/1/net/route", route("eth1"));
    fs.writeFileSync(path.join(dir, "wake"), "");
    await iface("eth1");
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
