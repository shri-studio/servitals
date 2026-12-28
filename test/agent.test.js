// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { tmp } = require("./helpers/tmp");

test("ONCE=1 writes one snapshot of this host and exits", () => {
  const dir = tmp("sv-agent-");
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
  const dir = tmp("sv-agent-");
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
  const dir = tmp("sv-agent-");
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

test("review: a group larger than one argument may be (128 KiB) still reaches the snapshot (700 containers, many ZFS datasets)", () => {
  const dir = tmp("sv-agent-");
  const agent = path.join(dir, "agent");
  fs.cpSync(path.join(__dirname, "..", "agent"), agent, { recursive: true });
  // ~200 KB each: docker as with ~700 containers, disks as with hundreds of datasets (io reads disks)
  fs.writeFileSync(path.join(agent, "lib", "zz-big.sh"),
    `docker_json() { jq -nc '[range(2000) | {name: "c\\(.)-${"x".repeat(60)}", state: "running"}]'; }
disks_json() { jq -nc '[range(2000) | {mount: "/m/\\(.)-${"y".repeat(50)}", mounted: true, device: "zz\\(.)"}]'; }\n`);
  const out = path.join(dir, "data.json");
  const r = spawnSync("bash", [path.join(agent, "collect.sh")], {
    env: { ...process.env, HOST_ROOT: "/", OUT_FILE: out, STATE_DIR: dir, ONCE: "1", DISKS: "/", COLLECT_UBUNTU: "0" },
    timeout: 60000,
  });
  assert.strictEqual(r.status, 0, r.stderr.toString() + r.stdout.toString());
  const d = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.strictEqual(d.docker.length, 2000);
  assert.strictEqual(d.disks.length, 2000);
  assert.ok(Array.isArray(d.io), "io gets the big disks list too");
  assert.ok(d.mem.total > 0, "the other groups are kept");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a host that denies the cpu and memory files still reports what it can (a phone under Termux)", () => {
  const root = tmp("sv-root-");
  for (const [f, text] of Object.entries({ "etc/hostname": "phone\n", "proc/uptime": "100.0 50.0\n",
    "proc/1/mountinfo": "25 1 8:2 / / rw - ext4 /dev/root rw\n" })) {
    fs.mkdirSync(path.join(root, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  const dir = tmp("sv-agent-");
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
  const root = tmp("sv-root-");
  const put = (f, text) => { fs.mkdirSync(path.join(root, path.dirname(f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
  const route = (iface) => `Iface\tDestination\tGateway\tFlags\n${iface}\t00000000\t0101A8C0\t0003\n`;
  put("etc/hostname", "box\n");
  put("proc/1/net/route", route("eth0"));
  put("sys/class/net/eth0/statistics/rx_bytes", "1\n");
  const stub = tmp("sv-stub-");
  fs.writeFileSync(path.join(stub, "vnstat"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const dir = tmp("sv-agent-");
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
    child.kill("SIGUSR1");   // what the wait loop sends when the hub asks for a sample
    await iface("eth1");
    assert.strictEqual(child.exitCode, null, "a wake does not end the agent");
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("review: a wait loop whose agent is gone (kill -9, no cgroup to clean up) stops, and wakes no process that took its PID", { timeout: 20000 }, async () => {
  const dir = tmp("sv-agent-");
  const pidFile = path.join(dir, "loop.pid");
  const script = `for f in "$1"/lib/*.sh; do . "$f"; done
    api_call() { API_STATUS=200; echo '{"sample":true}' > "$4"; sleep 0.2; }
    STATE="$2" INTERVAL=60; trap '' USR1
    wait_loop & echo $! > "$3"; sleep 0.5; kill -9 $$`;
  // stdio ignored: a closed pipe would end the loop by SIGPIPE, hiding what is tested
  spawnSync("bash", ["-c", script, "_", path.join(__dirname, "..", "agent"), dir, pidFile], { timeout: 10000, stdio: "ignore" });
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 50 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
  const still = alive();
  if (still) process.kill(pid, "SIGKILL");
  assert.strictEqual(still, false, "the orphaned wait loop still runs");
  fs.rmSync(dir, { recursive: true, force: true });
});
