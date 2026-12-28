// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { tmp } = require("./helpers/tmp");

const LIB = path.join(__dirname, "..", "agent", "lib");

// A fake host tree: { "relative/path": "contents" }
function fakeHost(files) {
  const root = tmp("sv-host-");
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (text !== null) fs.writeFileSync(f, text);
  }
  return root;
}

const BASE = {
  "etc/hostname": "fixture-host\n",
  "etc/os-release": 'PRETTY_NAME="Fixture Linux 1.0"\n',
  "proc/sys/kernel/osrelease": "6.1.0-test\n",
  "proc/sys/kernel/hostname": "container-id\n",
  "proc/uptime": "12345.67 999.00\n",
  "proc/loadavg": "0.50 0.40 0.30 1/100 1234\n",
  "proc/stat": "cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 50 0 50 400 0 0 0 0 0 0\ncpu1 50 0 50 400 0 0 0 0 0 0\nintr 1\n",
  "proc/meminfo": [
    "MemTotal:       1000 kB", "MemFree:         100 kB", "MemAvailable:    600 kB",
    "Buffers:          50 kB", "Cached:          150 kB", "SwapCached:        0 kB",
    "SwapTotal:       200 kB", "SwapFree:        150 kB", "SReclaimable:     20 kB", "",
  ].join("\n"),
  "proc/1/mountinfo": [
    "25 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw",
    "36 25 8:17 / /srv rw,relatime shared:2 - ext4 /dev/sdb1 rw", "",
  ].join("\n"),
  "sys/class/hwmon/hwmon0/name": "coretemp\n",
  "sys/class/hwmon/hwmon0/temp1_input": "46000\n",
  "sys/class/hwmon/hwmon0/temp1_label": "Package id 0\n",
  "sys/class/hwmon/hwmon0/temp2_input": "51000\n",
  "sys/class/hwmon/hwmon0/temp2_label": "Core 0\n",
  "srv/data.txt": "x",
};

function runGroup(host, script, env = {}) {
  const state = env.STATE || tmp("sv-state-");
  return spawnSync("bash", ["-c", `set -uo pipefail; for f in "$AGENT_LIB"/*.sh; do . "$f"; done; ${script}`], {
    env: { PATH: process.env.PATH, AGENT_LIB: LIB, HOST: host, STATE: state, NCPU: "2",
           DISKS: "/", IFACE_ENV: "", VNSTAT_DB: path.join(host, "var/lib/vnstat"), ...env },
    encoding: "utf8", timeout: 30000,
  });
}
const json = (r) => { assert.strictEqual(r.status, 0, r.stderr); return JSON.parse(r.stdout); };

test("host_json reads the host's files, not the UTS namespace", () => {
  assert.deepStrictEqual(json(runGroup(fakeHost(BASE), "host_json")),
    { name: "fixture-host", distro: "Fixture Linux 1.0", kernel: "6.1.0-test", uptime: 12345 });
});

test("mem_json in bytes", () => {
  assert.deepStrictEqual(json(runGroup(fakeHost(BASE), "mem_json")), {
    total: 1024000, used: 409600, available: 614400, free: 102400,
    cache: 225280, swapTotal: 204800, swapUsed: 51200,
  });
});

test("a source that is missing or denied gives null for its group, never an error (Android denies /proc/stat)", () => {
  const bare = { ...BASE };
  delete bare["proc/stat"]; delete bare["proc/meminfo"];
  const host = fakeHost(bare);
  for (const g of ["cpu_json", "mem_json"]) {
    const r = runGroup(host, g);
    assert.strictEqual(r.status, 0, `${g}: ${r.stderr}`);
    assert.strictEqual(r.stdout.trim(), "null", g);
  }
  // a file that exists but cannot be read (permission denied); root reads everything
  if (process.getuid && process.getuid() !== 0) {
    const denied = fakeHost(BASE);
    for (const f of ["proc/stat", "proc/meminfo"]) fs.chmodSync(path.join(denied, f), 0);
    for (const g of ["cpu_json", "mem_json"]) {
      const r = runGroup(denied, g);
      assert.strictEqual(r.status, 0, `${g}: ${r.stderr}`);
      assert.strictEqual(r.stdout.trim(), "null", g);
    }
  }
  const odd = fakeHost({ ...BASE, "proc/stat": "intr 1\n", "proc/meminfo": "Nothing: 1 kB\n" });
  for (const g of ["cpu_json", "mem_json"]) assert.strictEqual(runGroup(odd, g).stdout.trim(), "null", `${g}: no usable line`);
});

test("cpu_json is null on the first tick and a delta afterwards", () => {
  const host = fakeHost(BASE);
  const state = tmp("sv-state-");
  assert.deepStrictEqual(json(runGroup(host, "cpu_json", { STATE: state })),
    { usage: null, iowait: null, steal: null, cores: 2, per: [0, 0], load: [0.5, 0.4, 0.3] });
  fs.writeFileSync(path.join(host, "proc/stat"),
    "cpu  200 0 200 1600 0 0 0 0 0 0\ncpu0 100 0 100 800 0 0 0 0 0 0\ncpu1 100 0 100 800 0 0 0 0 0 0\n");
  const second = json(runGroup(host, "cpu_json", { STATE: state }));
  assert.strictEqual(second.usage, 20);
  assert.deepStrictEqual(second.per, [20, 20]);
});

test("cpu_json: time waiting on disk (iowait) and taken by the hypervisor (steal) are their own numbers", () => {
  const host = fakeHost(BASE);
  const state = tmp("sv-state-");
  runGroup(host, "cpu_json", { STATE: state });
  // of 1000 more ticks: 100 user, 100 system, 500 idle, 250 iowait, 50 steal
  fs.writeFileSync(path.join(host, "proc/stat"),
    "cpu  200 0 200 1300 250 0 0 50 0 0\ncpu0 100 0 100 650 125 0 0 25 0 0\ncpu1 100 0 100 650 125 0 0 25 0 0\n");
  const d = json(runGroup(host, "cpu_json", { STATE: state }));
  assert.strictEqual(d.usage, 25, "busy: user, system and steal; iowait is idle time the CPU could not use");
  assert.strictEqual(d.iowait, 25);
  assert.strictEqual(d.steal, 5);
});

test("cpu_json after an upgrade: a state file from the older agent gives null iowait and steal, not an error", () => {
  const host = fakeHost(BASE);
  const state = tmp("sv-state-");
  fs.writeFileSync(path.join(state, "cpu"), "900 750\n");   // total idle, as the older agent wrote it
  const d = json(runGroup(host, "cpu_json", { STATE: state }));
  assert.strictEqual(d.usage, 50, "of 100 ticks, 50 idle");
  assert.strictEqual(d.iowait, null);
  assert.strictEqual(d.steal, null);
  assert.strictEqual(fs.readFileSync(path.join(state, "cpu"), "utf8").trim().split(" ").length, 2, "the older agent's file keeps its shape");
});

test("cpu_json leaves a state file the older agent can still read (a rollback keeps working)", () => {
  const host = fakeHost(BASE);
  const state = tmp("sv-state-");
  json(runGroup(host, "cpu_json", { STATE: state }));
  // the older cpu.sh: read -r pt pi < "$STATE/cpu"; di=$((idle - pi))
  const old = spawnSync("bash", ["-c", 'set -u; read -r pt pi < "$1/cpu"; echo $(( 800 - pi + pt * 0 ))', "_", state], { encoding: "utf8" });
  assert.strictEqual(old.status, 0, old.stderr);
  assert.match(fs.readFileSync(path.join(state, "cpu-wait"), "utf8"), /^\d+ \d+\n$/, "iowait and steal live beside it");
});

const PRESSURE = {
  "proc/pressure/cpu": "some avg10=0.43 avg60=0.18 avg300=0.05 total=10361151074\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
  "proc/pressure/memory": "some avg10=0.04 avg60=0.15 avg300=0.20 total=8494872319\nfull avg10=0.04 avg60=0.15 avg300=0.18 total=8074947564\n",
  "proc/pressure/io": "some avg10=14.85 avg60=17.50 avg300=18.90 total=140135240655\nfull avg10=13.29 avg60=15.99 avg300=17.46 total=130849769659\n",
};

test("pressure_json: the share of the last 10 s that some (or all) tasks waited for cpu, memory or disk", () => {
  const host = fakeHost({ ...BASE, ...PRESSURE });
  assert.deepStrictEqual(json(runGroup(host, "pressure_json")), {
    cpu: { some: 0.43, full: 0 }, mem: { some: 0.04, full: 0.04 }, io: { some: 14.85, full: 13.29 },
  });
});

test("pressure_json: a kernel without cpu 'full' (before 5.13) gives null there; without PSI, null", () => {
  const host = fakeHost({ ...BASE, ...PRESSURE, "proc/pressure/cpu": "some avg10=1.50 avg60=0.18 avg300=0.05 total=1\n" });
  assert.deepStrictEqual(json(runGroup(host, "pressure_json")).cpu, { some: 1.5, full: null });
  assert.strictEqual(runGroup(fakeHost(BASE), "pressure_json").stdout.trim(), "null");
  const partial = fakeHost({ ...BASE, "proc/pressure/io": PRESSURE["proc/pressure/io"] });
  assert.deepStrictEqual(json(runGroup(partial, "pressure_json")), { cpu: null, mem: null, io: { some: 14.85, full: 13.29 } });
});

test("temp_json picks the package sensor", () => {
  const t = json(runGroup(fakeHost(BASE), "temp_json"));
  assert.strictEqual(t.package, 46);
  assert.strictEqual(t.max, 51);
  assert.strictEqual(t.sensors.length, 2);
});

test("disks_json reports each DISKS entry with its mountinfo source", () => {
  const d = json(runGroup(fakeHost(BASE), "disks_json", { DISKS: "/, /srv" }));
  assert.deepStrictEqual(d.map((x) => [x.mount, x.source, x.fstype]),
    [["/", "/dev/sda2", "ext4"], ["/srv", "/dev/sdb1", "ext4"]]);
  assert.ok(d[0].size > 0 && d[0].pct >= 0 && d[0].pct <= 100);
});

// /proc/diskstats: major minor name, then reads ... ($6 sectors read) ... ($10 sectors written)
const DISKSTATS = [
  "   8       0 sda 100 0 4000 0 50 0 2000 0 0 0 0 0 0 0 0 0 0",
  "   8       2 sda2 90 0 3000 0 40 0 1000 0 0 0 0 0 0 0 0 0 0",
  "   8      17 sdb1 10 0 200 0 5 0 100 0 0 0 0 0 0 0 0 0 0",
  " 253       0 dm-0 7 0 70 0 7 0 70 0 0 0 0 0 0 0 0 0 0", "",
].join("\n");
// the kernel's own link from a device number to its block device
function linkDevices(host, links) {
  for (const [majmin, target] of Object.entries(links)) {
    fs.mkdirSync(path.join(host, "sys/dev/block"), { recursive: true });
    fs.symlinkSync(target, path.join(host, "sys/dev/block", majmin));
  }
}

test("disks_json names each disk's block device, through its device number (LVM and dm too)", () => {
  const host = fakeHost({ ...BASE, "proc/1/mountinfo": BASE["proc/1/mountinfo"] + "37 25 253:0 / /data rw - xfs /dev/mapper/vg-data rw\n",
    "data/x": "x" });
  linkDevices(host, { "8:2": "../../block/sda/sda2", "8:17": "../../block/sdb/sdb1", "253:0": "../../block/dm-0" });
  const d = json(runGroup(host, "disks_json", { DISKS: "/,/srv,/data" }));
  assert.deepStrictEqual(d.map((x) => [x.mount, x.device]), [["/", "sda2"], ["/srv", "sdb1"], ["/data", "dm-0"]]);
  const plain = json(runGroup(fakeHost(BASE), "disks_json", { DISKS: "/" }));
  assert.strictEqual(plain[0].device, undefined, "no link, no device (and no guess)");
});

test("io_json: bytes read and written by the devices behind the reported disks, each once", () => {
  const host = fakeHost({ ...BASE, "proc/diskstats": DISKSTATS,
    "proc/1/mountinfo": BASE["proc/1/mountinfo"] + "38 25 8:17 /sub /srv2 rw - ext4 /dev/sdb1 rw\n" +
      "39 25 0:50 / /mnt/nas rw - cifs //nas/share rw\n" });
  linkDevices(host, { "8:2": "../../block/sda/sda2", "8:17": "../../block/sdb/sdb1" });
  assert.deepStrictEqual(json(runGroup(host, "io_json", { DISKS: "/, /srv,/srv2,/mnt/nas" })), [
    { device: "sda2", readBytes: 3000 * 512, writeBytes: 1000 * 512 },
    { device: "sdb1", readBytes: 200 * 512, writeBytes: 100 * 512 },
  ], "a network share has no block device; a device mounted twice counts once");
  assert.strictEqual(runGroup(fakeHost(BASE), "io_json", { DISKS: "/" }).stdout.trim(), "null", "no /proc/diskstats: null");
  const noMounts = fakeHost({ ...BASE, "proc/diskstats": DISKSTATS });
  fs.rmSync(path.join(noMounts, "proc/1/mountinfo"));
  assert.deepStrictEqual(json(runGroup(noMounts, "io_json", { DISKS: "/" })), [], "no mountinfo (Android): nothing to match");
});

// each awk the agent must run under: gawk, mawk and busybox (whichever this machine has)
function awkBins() {
  const out = [];
  for (const [name, cmd] of [["gawk", "gawk"], ["mawk", "mawk"], ["busybox", "busybox"]]) {
    const real = spawnSync("bash", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).stdout.trim();
    if (!real) continue;
    const bin = tmp("sv-awk-");
    fs.writeFileSync(path.join(bin, "awk"), `#!/bin/sh\nexec "${real}"${name === "busybox" ? " awk" : ""} "$@"\n`, { mode: 0o755 });
    out.push([name, `${bin}:${process.env.PATH}`]);
  }
  return out;
}

test("review: a mountpoint with a backslash is found by disks_json and io_json, under every awk", () => {
  const host = fakeHost({ ...BASE, "proc/diskstats": DISKSTATS,
    "proc/1/mountinfo": "25 1 8:17 / /mnt/back\\134slash rw - ext4 /dev/sdb1 rw\n", "mnt/back\\slash/x": "x" });
  linkDevices(host, { "8:17": "../../block/sdb/sdb1" });
  for (const [name, PATH] of awkBins()) {
    const d = json(runGroup(host, "disks_json", { DISKS: "/mnt/back\\slash", PATH }));
    assert.deepStrictEqual([d[0].mount, d[0].mounted, d[0].source], ["/mnt/back\\slash", true, "/dev/sdb1"], name);
    assert.deepStrictEqual(json(runGroup(host, "io_json", { DISKS: "/mnt/back\\slash", PATH })),
      [{ device: "sdb1", readBytes: 200 * 512, writeBytes: 100 * 512 }], name);
  }
});

test("net_json without an interface is null", () => {
  assert.strictEqual(runGroup(fakeHost(BASE), 'net_json ""').stdout.trim(), "null");
});

test("a stacked mount reports the top of the stack (cifs on autofs)", () => {
  const host = fakeHost({
    ...BASE,
    "proc/1/mountinfo": BASE["proc/1/mountinfo"] +
      "40 25 0:40 / /mnt/share rw,relatime shared:20 - autofs systemd-1 rw,fd=50\n" +
      "41 40 0:50 / /mnt/share rw,relatime shared:21 - cifs //nas/share rw\n",
    "mnt/share/file": "x",
  });
  const d = json(runGroup(host, "disks_json", { DISKS: "/mnt/share" }));
  assert.deepStrictEqual([d[0].fstype, d[0].source, d[0].mounted], ["cifs", "//nas/share", true]);
});

test("DISKS entries that are not mountpoints say so", () => {
  const host = fakeHost({ ...BASE, "mnt/none/file": "x" });
  const d = json(runGroup(host, "disks_json", { DISKS: "/srv,/mnt/none,/mnt/gone" }));
  assert.deepStrictEqual(d.map((x) => [x.mount, x.mounted]), [["/srv", true], ["/mnt/none", false], ["/mnt/gone", false]]);
  assert.deepStrictEqual(Object.keys(d[1]).sort(), ["mount", "mounted"]);
});

test("a hung statvfs is cut off", () => {
  const stub = tmp("sv-stub-");
  // exec, so `timeout` kills the sleeping process itself and the pipe closes
  fs.writeFileSync(path.join(stub, "stat"), "#!/bin/sh\nexec sleep 10\n", { mode: 0o755 });
  const started = Date.now();
  const r = runGroup(fakeHost(BASE), "disks_json", {
    DISKS: "/srv", STAT_TIMEOUT: "1", PATH: `${stub}:${process.env.PATH}`,
  });
  assert.ok(Date.now() - started < 5000, "finished within the timeout, not after 10 s");
  assert.deepStrictEqual(json(r), []);
});


test("a statvfs that ignores SIGTERM is killed", () => {
  const stub = tmp("sv-stub-");
  fs.writeFileSync(path.join(stub, "stat"), "#!/bin/bash\ntrap '' TERM\nsleep 10 & wait\n", { mode: 0o755 });
  const started = Date.now();
  const r = runGroup(fakeHost(BASE), "disks_json", {
    DISKS: "/srv", STAT_TIMEOUT: "1", PATH: `${stub}:${process.env.PATH}`,
  });
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  assert.deepStrictEqual(json(r), []);
});

test("a STAT_TIMEOUT that is not a number falls back to 5 s", () => {
  const d = json(runGroup(fakeHost(BASE), "disks_json", { DISKS: "/srv", STAT_TIMEOUT: "soon" }));
  assert.strictEqual(d.length, 1);
});


test("DISKS=auto finds real filesystems and skips system, pseudo and bind mounts", () => {
  const host = fakeHost({
    ...BASE,
    "proc/1/mountinfo": [
      "25 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw",
      "26 25 0:5 / /dev rw,nosuid shared:2 - devtmpfs udev rw",
      "27 25 0:25 / /run rw,nosuid shared:3 - tmpfs tmpfs rw",
      "28 25 8:1 / /boot/efi rw,relatime shared:4 - vfat /dev/sda1 rw",
      "29 25 7:3 / /snap/core/17 ro,relatime shared:5 - squashfs /dev/loop3 ro",
      "36 25 8:17 / /srv rw,relatime shared:6 - ext4 /dev/sdb1 rw",
      "37 25 8:17 /media /home/me/media rw,relatime shared:6 - ext4 /dev/sdb1 rw",
      "40 25 0:40 / /mnt/share rw,relatime shared:20 - autofs systemd-1 rw,fd=50",
      "41 40 0:50 / /mnt/share rw,relatime shared:21 - cifs //nas/share rw",
      "45 25 8:33 / /mnt/elements rw,relatime shared:22 - fuseblk /dev/sdc1 rw",
      "50 25 0:60 / /var/lib/docker/overlay2/abc/merged rw,relatime - overlay overlay rw",
      "",
    ].join("\n"),
    "mnt/share/f": "x", "mnt/elements/f": "x",
  });
  const d = json(runGroup(host, "disks_json", { DISKS: "auto" }));
  assert.deepStrictEqual(d.map((x) => x.mount), ["/", "/srv", "/mnt/share", "/mnt/elements"]);
});


test("temperatures outside -50..150 °C (unconnected sensor inputs) are dropped", () => {
  const host = fakeHost({ ...BASE, "sys/class/hwmon/hwmon1/name": "it8728\n", "sys/class/hwmon/hwmon1/temp1_input": "-128000\n",
    "sys/class/hwmon/hwmon1/temp2_input": "255000\n", "sys/class/hwmon/hwmon1/temp3_input": "38000\n" });
  const t = json(runGroup(host, "temp_json"));
  assert.deepStrictEqual(t.sensors.map((x) => x.value).sort((a, b) => a - b), [38, 46, 51]);
  assert.strictEqual(t.max, 51);
});


test("without vnStat or NET_IFACE the interface comes from the host's default route", () => {
  const stub = tmp("sv-stub-");
  fs.writeFileSync(path.join(stub, "vnstat"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const host = fakeHost({ ...BASE,
    "proc/1/net/route": "Iface\tDestination\tGateway\tFlags\nlo\t0000007F\t00000000\t0001\ndocker0\t000011AC\t00000000\t0001\neth9\t00000000\t0101A8C0\t0003\n" });
  const r = runGroup(host, "pick_iface", { PATH: `${stub}:${process.env.PATH}` });
  assert.strictEqual(r.stdout.trim(), "eth9");
  const pinned = runGroup(host, "pick_iface", { IFACE_ENV: "wlan0", PATH: `${stub}:${process.env.PATH}` });
  assert.strictEqual(pinned.stdout.trim(), "wlan0", "NET_IFACE still wins");
});

test("without vnStat the network group still has counters", () => {
  const stub = tmp("sv-stub-");
  fs.writeFileSync(path.join(stub, "vnstat"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const host = fakeHost({ ...BASE, "sys/class/net/eth9/statistics/rx_bytes": "1234\n", "sys/class/net/eth9/statistics/tx_bytes": "99\n" });
  const n = json(runGroup(host, 'net_json eth9', { PATH: `${stub}:${process.env.PATH}` }));
  assert.deepStrictEqual(n, { iface: "eth9", rxBytes: 1234, txBytes: 99, vnstat: null });
});

test("every hwmon chip is read; the CPU sensor, not a disk, is the headline", () => {
  const host = fakeHost({ ...BASE,
    "sys/class/hwmon/hwmon1/name": "nvme\n", "sys/class/hwmon/hwmon1/temp1_input": "60000\n", "sys/class/hwmon/hwmon1/temp1_label": "Composite\n",
    "sys/class/hwmon/hwmon2/name": "drivetemp\n", "sys/class/hwmon/hwmon2/temp1_input": "35000\n" });
  const t = json(runGroup(host, "temp_json"));
  assert.strictEqual(t.package, 46, "coretemp's package sensor, not the NVMe Composite");
  assert.strictEqual(t.max, 60);
  assert.deepStrictEqual(t.sensors.map((x) => x.label).sort(), ["Core 0", "Package id 0", "drivetemp", "nvme Composite"]);
});

test("a laptop or VM with only acpitz still reports a temperature", () => {
  const files = { ...BASE };
  for (const k of Object.keys(files)) if (k.startsWith("sys/class/hwmon/")) delete files[k];
  Object.assign(files, { "sys/class/hwmon/hwmon0/name": "acpitz\n", "sys/class/hwmon/hwmon0/temp1_input": "41000\n" });
  const t = json(runGroup(fakeHost(files), "temp_json"));
  assert.deepStrictEqual([t.package, t.max, t.sensors.length], [41, 41, 1]);
});

module.exports = { fakeHost, runGroup, BASE, json };

// /proc/[pid]/stat: pid (comm) state ppid ... utime(14) stime(15) ... starttime(22) vsize rss(24) ...
const stat = (pid, comm, utime, stime, start, rss) =>
  `${pid} (${comm}) S 1 1 1 0 -1 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${start} 1000 ${rss} 0 0 0 0\n`;

test("processes_json: the five busiest by cpu (share of one core since the last tick) and the five largest by memory", () => {
  const procs = {
    "proc/uptime": "100.00 50.00\n",
    "proc/10/stat": stat(10, "postgres", 1000, 500, 111, 2000),
    "proc/20/stat": stat(20, "web (worker) x", 100, 0, 222, 500),   // a name may hold ") "
    "proc/30/stat": stat(30, "kworker/0:1", 50, 50, 333, 0),
    "proc/40/stat": stat(40, "gone", 10, 10, 444, 100),
  };
  const host = fakeHost({ ...BASE, ...procs });
  const state = tmp("sv-state-");
  const first = json(runGroup(host, "processes_json", { STATE: state }));
  assert.deepStrictEqual(first.cpu, [], "nothing to compare on the first tick");
  assert.deepStrictEqual(first.mem.map((p) => [p.pid, p.name, p.rss]),
    [[10, "postgres", 2000 * 4096], [20, "web (worker) x", 500 * 4096], [40, "gone", 100 * 4096]], "largest first; no kernel threads");
  // 10 s later: postgres used 5 s of cpu, the kworker 1 s; pid 40 exited and a new process took pid 20
  fs.writeFileSync(path.join(host, "proc/uptime"), "110.00 50.00\n");
  fs.writeFileSync(path.join(host, "proc/10/stat"), stat(10, "postgres", 1300, 700, 111, 2100));
  fs.writeFileSync(path.join(host, "proc/20/stat"), stat(20, "newcomer", 900, 0, 999, 10));
  fs.writeFileSync(path.join(host, "proc/30/stat"), stat(30, "kworker/0:1", 100, 100, 333, 0));
  fs.rmSync(path.join(host, "proc/40"), { recursive: true });
  const second = json(runGroup(host, "processes_json", { STATE: state }));
  assert.deepStrictEqual(second.cpu, [
    { pid: 10, name: "postgres", cpuPct: 50, rss: 2100 * 4096 },
    { pid: 30, name: "kworker/0:1", cpuPct: 10, rss: 0 },
  ], "a reused pid (new start time) is not compared with the old process");
  assert.strictEqual(second.mem[0].cpuPct, 50);
  assert.strictEqual(second.mem.find((p) => p.pid === 20).cpuPct, null);
});

test("processes_json: more than five, a name with quotes, no /proc/uptime, and a process the agent may not read", () => {
  const many = { "proc/uptime": "100.00 50.00\n" };
  for (let i = 1; i <= 8; i++) many[`proc/${i}/stat`] = stat(i, i === 3 ? 'say "hi"\\' : `p${i}`, 0, 0, i, i * 10);
  const host = fakeHost({ ...BASE, ...many });
  const d = json(runGroup(host, "processes_json"));
  assert.deepStrictEqual(d.mem.map((p) => p.pid), [8, 7, 6, 5, 4], "the top five");
  const quoted = fakeHost({ ...BASE, ...many, "proc/8/stat": stat(8, 'say "hi"\\', 0, 0, 8, 999) });
  assert.strictEqual(json(runGroup(quoted, "processes_json")).mem[0].name, 'say "hi"\\');
  const noUptime = fakeHost({ ...BASE, ...many });
  fs.rmSync(path.join(noUptime, "proc/uptime"));
  assert.strictEqual(runGroup(noUptime, "processes_json").stdout.trim(), "null");
});

const MAWK = spawnSync("bash", ["-c", "command -v mawk"], { encoding: "utf8" }).stdout.trim();
const ROOT = process.getuid && process.getuid() === 0;

test("processes_json: a process the agent may not read is skipped, also by mawk", {
  skip: ROOT ? "root reads everything" : !MAWK && "mawk is not installed" }, () => {
  // another user's process the agent may not read (Android hides them): skipped, the rest still counts.
  // mawk (Ubuntu's default awk) stops at a file it cannot open, so the agent must not hand it one.
  const many = { "proc/uptime": "100.00 50.00\n" };
  for (let i = 1; i <= 8; i++) many[`proc/${i}/stat`] = stat(i, `p${i}`, 0, 0, i, i * 10);
  const denied = fakeHost({ ...BASE, ...many });
  fs.chmodSync(path.join(denied, "proc/1/stat"), 0);
  const bin = tmp("sv-bin-");
  fs.symlinkSync(MAWK, path.join(bin, "awk"));
  const r = runGroup(denied, "processes_json", { PATH: `${bin}:${process.env.PATH}` });
  assert.deepStrictEqual(json(r).mem.map((p) => p.pid), [8, 7, 6, 5, 4]);
});

test("processes_json: a name with a newline cannot pose as another pid (comm is the process's own to set)", () => {
  const host = fakeHost({ ...BASE, "proc/uptime": "100.00 50.00\n",
    // a process named "x\n1 (systemd": its stat line splits in two after cat
    "proc/3358320/stat": stat(3358320, "x\n1 (systemd", 0, 0, 77, 9000),
    "proc/1/stat": stat(1, "systemd", 0, 0, 1, 10) });
  const d = json(runGroup(host, "processes_json"));
  assert.deepStrictEqual(d.mem.map((p) => [p.pid, p.name]), [[3358320, "x 1 (systemd"], [1, "systemd"]],
    "the pid comes from the path; the split name is joined back");
});

test("processes_json: awk prints its numbers the C way", () => {
  assert.match(fs.readFileSync(path.join(LIB, "processes.sh"), "utf8"), /\| LC_ALL=C awk /);
});

const COMMA_LOCALE = spawnSync("bash", ["-c", "locale -a 2>/dev/null | grep -i -m1 -E '^(de_DE|fr_FR)[.]utf-?8$'"], { encoding: "utf8" }).stdout.trim();

test("processes_json: a comma-decimal locale (de_DE) does not break the cpu shares, also with mawk", {
  skip: !MAWK ? "mawk is not installed" : !COMMA_LOCALE && "no de_DE or fr_FR locale is installed" }, () => {
  const loc = COMMA_LOCALE;
  const bin = tmp("sv-bin-");
  fs.symlinkSync(MAWK, path.join(bin, "awk"));
  const host = fakeHost({ ...BASE, "proc/uptime": "100.00 50.00\n", "proc/10/stat": stat(10, "postgres", 1000, 0, 1, 5) });
  const state = tmp("sv-state-");
  const env = { STATE: state, PATH: `${bin}:${process.env.PATH}`, LC_ALL: loc };
  json(runGroup(host, "processes_json", env));
  fs.writeFileSync(path.join(host, "proc/uptime"), "110.00 50.00\n");
  fs.writeFileSync(path.join(host, "proc/10/stat"), stat(10, "postgres", 1500, 0, 1, 5));
  assert.strictEqual(json(runGroup(host, "processes_json", env)).cpu[0].cpuPct, 50);
});

const NOTIFIER = "var/lib/update-notifier/updates-available";

test("ubuntu_json: pending updates, security updates and a reboot with the packages that ask for it", () => {
  const host = fakeHost({ ...BASE, "var/lib/dpkg/status": "",
    [NOTIFIER]: "\nExpanded Security Maintenance for Applications is not enabled.\n\n12 updates can be applied immediately.\n" +
      "5 of these updates are standard security updates.\nTo see these additional updates run: apt list --upgradable\n",
    "run/reboot-required": "*** System restart required ***\n",
    "run/reboot-required.pkgs": "linux-image-7.0.0-38-generic\nlinux-base\nlinux-image-7.0.0-38-generic\n" });
  assert.deepStrictEqual(json(runGroup(host, "ubuntu_json")),
    { updates: 12, security: 5, rebootRequired: true, rebootPkgs: ["linux-image-7.0.0-38-generic", "linux-base"] });
});

test("ubuntu_json: the other wordings, nothing pending, no update-notifier, and a host without dpkg or systemd", () => {
  const run = (text) => json(runGroup(fakeHost({ ...BASE, "var/lib/dpkg/status": "", ...(text === null ? {} : { [NOTIFIER]: text }) }), "ubuntu_json"));
  assert.deepStrictEqual(run("0 updates can be applied immediately.\n"), { updates: 0, security: 0, rebootRequired: false, rebootPkgs: [] });
  assert.deepStrictEqual(run("1 update can be applied immediately.\n1 of these updates is a standard security update.\n"),
    { updates: 1, security: 1, rebootRequired: false, rebootPkgs: [] });
  // Ubuntu 20.04 and older
  assert.deepStrictEqual(run("7 packages can be updated.\n2 updates are security updates.\n"),
    { updates: 7, security: 2, rebootRequired: false, rebootPkgs: [] });
  assert.deepStrictEqual(run("Mises à jour : 3\n"), { rebootRequired: false, rebootPkgs: [] }, "a wording it does not know: no counts, no guess");
  assert.deepStrictEqual(run(null), { rebootRequired: false, rebootPkgs: [] }, "no update-notifier: no counts");
  assert.strictEqual(runGroup(fakeHost(BASE), "ubuntu_json").stdout.trim(), "null", "no dpkg, not this host's systemd: null");
});

test("failed_units: the names of systemd's failed units, at most 32", () => {
  const bin = tmp("sv-bin-");
  const units = Array.from({ length: 40 }, (_, i) => `unit${i}.service loaded failed failed Something ${i}`).join("\n");
  fs.writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh\n[ "$*" = "--failed --no-legend --plain --no-pager" ] || exit 9\ncat <<'X'\n${units}\nX\n`, { mode: 0o755 });
  const r = runGroup(fakeHost(BASE), "failed_units", { PATH: `${bin}:${process.env.PATH}` });
  assert.strictEqual(r.status, 0, r.stderr);
  const names = r.stdout.trim().split("\n");
  assert.strictEqual(names.length, 32);
  assert.deepStrictEqual(names.slice(0, 2), ["unit0.service", "unit1.service"]);
});

// a fake systemctl, and this host's systemd present (HOST is a fixture, so the agent would not ask)
function fakeSystemctl(script) {
  const bin = tmp("sv-bin-");
  fs.writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH}` };
}
const native = (fn) => `systemd_here() { return 0; }; ${fn}`;

test("ubuntu_json: a systemctl that fails or hangs gives no failedUnits, never an empty list that reads as healthy", () => {
  const host = fakeHost({ ...BASE, "var/lib/dpkg/status": "" });
  const ok = json(runGroup(host, native("ubuntu_json"), fakeSystemctl("echo 'a.service loaded failed failed A'")));
  assert.deepStrictEqual(ok.failedUnits, ["a.service"]);
  const broken = json(runGroup(host, native("ubuntu_json"), fakeSystemctl("echo 'Failed to connect to bus' >&2; exit 1")));
  assert.strictEqual(broken.failedUnits, undefined, "no bus: unknown, not none");
  const t0 = Date.now();
  const stuck = json(runGroup(host, native("ubuntu_json"), fakeSystemctl("sleep 30")));
  assert.strictEqual(stuck.failedUnits, undefined);
  assert.ok(Date.now() - t0 < 9000, "a stuck bus costs at most the timeout");
});

test("ubuntu_json: a systemd host without dpkg (Fedora, Arch) reports failed units, and no reboot flag it never writes", () => {
  const d = json(runGroup(fakeHost(BASE), native("ubuntu_json"), fakeSystemctl("true")));
  assert.deepStrictEqual(d, { failedUnits: [] });
});

test("ubuntu_json: ESM security updates on an Ubuntu Pro host count as security updates", () => {
  const host = fakeHost({ ...BASE, "var/lib/dpkg/status": "",
    [NOTIFIER]: "3 updates can be applied immediately.\n2 of these updates are ESM Infra security updates.\n" +
      "1 of these updates is a standard security update.\n4 additional security updates can be applied with ESM Apps.\n" });
  const d = json(runGroup(host, "ubuntu_json"));
  assert.deepStrictEqual([d.updates, d.security], [3, 3], "ESM Infra plus standard; the \"additional\" ones need a subscription");
  const one = fakeHost({ ...BASE, "var/lib/dpkg/status": "",
    [NOTIFIER]: "1 update can be applied immediately.\n1 of these updates is an ESM Apps security update.\n" });
  assert.strictEqual(json(runGroup(one, "ubuntu_json")).security, 1);
});

test("disks_json reads a partition's disk model and kind from sysfs, its words joined by one space", () => {
  const host = fakeHost({ ...BASE, "sys/class/block/sdb/device/model": "  WD   Red  Plus \n", "sys/class/block/sdb/queue/rotational": "1\n",
    "sys/class/block/sdb/sdb1/partition": "1\n", "sys/class/block/sda/device/model": "PNY\n", "sys/class/block/sda/queue/rotational": "0\n" });
  fs.symlinkSync("sdb/sdb1", path.join(host, "sys/class/block/sdb1"));
  const d = json(runGroup(host, "disks_json", { DISKS: "/srv" }));
  assert.deepStrictEqual([d[0].model, d[0].rotational], ["WD Red Plus", true]);
});

test("temp_json rounds millidegrees as printf %.0f does (half to even), and keeps a label's inner spaces", () => {
  const host = fakeHost({ ...BASE,
    "sys/class/hwmon/hwmon0/temp1_input": "46500\n", "sys/class/hwmon/hwmon0/temp1_label": "Package id 0\n",
    "sys/class/hwmon/hwmon0/temp2_input": "47500\n", "sys/class/hwmon/hwmon0/temp2_label": "Core 0\n",
    "sys/class/hwmon/hwmon0/temp3_input": "-5500\n", "sys/class/hwmon/hwmon0/temp3_label": "Core 1\n",
    "sys/class/hwmon/hwmon0/temp4_input": "51499\n" });
  const d = json(runGroup(host, "temp_json"));
  assert.deepStrictEqual(d.sensors.map((s) => [s.label, s.value]),
    [["Package id 0", 46], ["Core 0", 48], ["Core 1", -6], ["coretemp", 51]], "no label: the chip's name");
});

test("disks_json: a tab inside a DISKS entry is a space, as before, not a lost disks group", () => {
  const d = json(runGroup(fakeHost(BASE), "disks_json", { DISKS: "/,/a\tb" }));
  assert.deepStrictEqual(d.map((x) => [x.mount, x.mounted]), [["/", true], ["/a b", false]]);
});

test("temp_json: a label that cannot be read falls back to the chip's name, as before", () => {
  const host = fakeHost({ ...BASE, "sys/class/hwmon/hwmon0/temp3_input": "45000\n" });
  fs.mkdirSync(path.join(host, "sys/class/hwmon/hwmon0/temp3_label"));   // a read fails for everyone, root too
  const d = json(runGroup(host, "temp_json"));
  assert.deepStrictEqual(d.sensors.find((s) => s.value === 45), { label: "coretemp", value: 45 });
});

test("hardware_json: fans that spin or have a name, voltages in volts, and the battery", () => {
  const host = fakeHost({ ...BASE,
    "sys/class/hwmon/hwmon1/name": "nct6798\n",
    "sys/class/hwmon/hwmon1/fan1_input": "1200\n", "sys/class/hwmon/hwmon1/fan1_label": "CPU fan\n",
    "sys/class/hwmon/hwmon1/fan2_input": "0\n",                                       // an empty header: left out
    "sys/class/hwmon/hwmon1/fan3_input": "0\n", "sys/class/hwmon/hwmon1/fan3_label": "Pump\n", // named and stopped: kept
    "sys/class/hwmon/hwmon1/fan4_input": "860\n",
    "sys/class/hwmon/hwmon1/in0_input": "1216\n", "sys/class/hwmon/hwmon1/in0_label": "Vcore\n",
    "sys/class/hwmon/hwmon1/in1_input": "12096\n",
    "sys/class/power_supply/BAT0/type": "Battery\n", "sys/class/power_supply/BAT0/capacity": "87\n",
    "sys/class/power_supply/BAT0/status": "Discharging\n",
    "sys/class/power_supply/AC/type": "Mains\n", "sys/class/power_supply/AC/capacity": "50\n" });   // not a battery
  assert.deepStrictEqual(json(runGroup(host, "hardware_json")), {
    fans: [{ label: "CPU fan", rpm: 1200 }, { label: "Pump", rpm: 0 }, { label: "nct6798 fan4", rpm: 860 }],
    voltages: [{ label: "Vcore", value: 1.216 }, { label: "nct6798 in1", value: 12.096 }],
    battery: { capacity: 87, status: "Discharging" },
    batteries: [{ name: "BAT0", capacity: 87, status: "Discharging" }],
  });
});

test("hardware_json: nothing to read gives nulls; an odd reading is skipped, not a failed tick", () => {
  assert.deepStrictEqual(json(runGroup(fakeHost(BASE), "hardware_json")), { fans: null, voltages: null, battery: null, batteries: null });
  const host = fakeHost({ ...BASE, "sys/class/hwmon/hwmon1/name": "it87\n",
    "sys/class/hwmon/hwmon1/fan1_input": "abc\n", "sys/class/hwmon/hwmon1/in0_input": "\n",
    "sys/class/hwmon/hwmon1/fan2_input": "900\n",
    "sys/class/power_supply/BAT1/capacity": "140\n", "sys/class/power_supply/BAT1/status": "Full\n" });
  assert.deepStrictEqual(json(runGroup(host, "hardware_json")),
    { fans: [{ label: "it87 fan2", rpm: 900 }], voltages: null, battery: { capacity: 100, status: "Full" },
      batteries: [{ name: "BAT1", capacity: 100, status: "Full" }] }, "capacity at most 100");
});

test("hardware_json: a reading the hub would refuse is skipped, never a refused snapshot; unused 0 V inputs and device batteries left out", () => {
  const host = fakeHost({ ...BASE, "sys/class/hwmon/hwmon1/name": "nct6798\n",
    "sys/class/hwmon/hwmon1/fan1_input": "-5\n", "sys/class/hwmon/hwmon1/fan1_label": "CPU fan\n",
    "sys/class/hwmon/hwmon1/fan2_input": "1350000\n",     // a glitched count on it87/nct
    "sys/class/hwmon/hwmon1/fan3_input": "700\n",
    "sys/class/hwmon/hwmon1/in1_input": "4294967295\n",  // a driver's error value
    "sys/class/hwmon/hwmon1/in5_input": "0\n",           // an unused input
    "sys/class/hwmon/hwmon1/in6_input": "0\n", "sys/class/hwmon/hwmon1/in6_label": "VBAT\n",   // named: kept
    "sys/class/hwmon/hwmon1/in7_input": "3312\n",
    // a wireless mouse: type Battery, but the device's own
    "sys/class/power_supply/hid-aa:bb-battery/type": "Battery\n", "sys/class/power_supply/hid-aa:bb-battery/scope": "Device\n",
    "sys/class/power_supply/hid-aa:bb-battery/capacity": "30\n", "sys/class/power_supply/hid-aa:bb-battery/status": "Discharging\n" });
  const { validate } = require("../hub/lib/snapshot");
  const d = json(runGroup(host, "hardware_json"));
  assert.deepStrictEqual(d, { fans: [{ label: "nct6798 fan3", rpm: 700 }],
    voltages: [{ label: "VBAT", value: 0 }, { label: "nct6798 in7", value: 3.312 }], battery: null, batteries: null });
  const checked = validate({ schema: 1, ts: 1, interval: 60, host: { name: "x" }, ...d });
  assert.ok(checked.ok);
  assert.deepStrictEqual(checked.dropped, [], "the hub keeps every group the agent sends");
});

test("a mountpoint with a space (mountinfo writes \\040), such as a USB drive under /media, is found by name and by DISKS=auto", () => {
  const host = fakeHost({ ...BASE, "proc/1/mountinfo": BASE["proc/1/mountinfo"] + "40 25 8:33 / /media/me/My\\040Drive rw - exfat /dev/sdc1 rw\n",
    "media/me/My Drive/file": "x" });
  const d = json(runGroup(host, "disks_json", { DISKS: "/, /media/me/My Drive" }));
  assert.deepStrictEqual(d.map((x) => [x.mount, x.source, x.fstype]), [["/", "/dev/sda2", "ext4"], ["/media/me/My Drive", "/dev/sdc1", "exfat"]]);
  assert.ok(d[1].size > 0, "measured, not 'not a mountpoint'");
  const auto = runGroup(host, "auto_disks");
  assert.strictEqual(auto.stdout, "/,/srv,/media/me/My Drive");
});

test("cpu_json: guest time is already part of user time, so it is not counted twice (KVM hosts read low)", () => {
  const host = fakeHost({ ...BASE, "proc/stat": "cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 100 0 100 800 0 0 0 0 0 0\n" });
  const state = tmp("sv-state-");
  json(runGroup(host, "cpu_json", { STATE: state, NCPU: "1" }));
  // 500 of 1000 jiffies busy, 400 of them running guests (inside user)
  fs.writeFileSync(path.join(host, "proc/stat"), "cpu  600 0 100 1300 0 0 0 0 400 0\ncpu0 600 0 100 1300 0 0 0 0 400 0\n");
  const s = json(runGroup(host, "cpu_json", { STATE: state, NCPU: "1" }));
  assert.strictEqual(s.usage, 50);
  assert.deepStrictEqual(s.per, [50]);
});

test("ubuntu_json: counts beyond what the hub takes are capped, never a refused group", () => {
  const host = fakeHost({ ...BASE, "var/lib/dpkg/status": "", [NOTIFIER]: "2000000 updates can be applied immediately.\n1500000 of these updates are standard security updates.\n" });
  const u = json(runGroup(host, "ubuntu_json"));
  assert.deepStrictEqual([u.updates, u.security], [1000000, 1000000]);
});

test("failed_units: a status marker before the unit name is not taken for it", () => {
  const env = fakeSystemctl("printf '● nginx.service loaded failed failed A web server\\n* smartd.service loaded failed failed SMART\\nplain.service loaded failed failed X\\n'");
  const r = runGroup(fakeHost(BASE), "failed_units", env);
  assert.deepStrictEqual(r.stdout.trim().split("\n"), ["nginx.service", "smartd.service", "plain.service"]);
});

// --- deferred review items ---

test("hardware_json: every battery is listed (a ThinkPad's BAT0 and BAT1); battery is their sum by energy", () => {
  const ps = "sys/class/power_supply";
  const host = fakeHost({ ...BASE,
    [`${ps}/BAT0/type`]: "Battery\n", [`${ps}/BAT0/capacity`]: "50\n", [`${ps}/BAT0/status`]: "Discharging\n",
    [`${ps}/BAT0/energy_now`]: "20000000\n", [`${ps}/BAT0/energy_full`]: "40000000\n",
    [`${ps}/BAT1/type`]: "Battery\n", [`${ps}/BAT1/capacity`]: "100\n", [`${ps}/BAT1/status`]: "Not charging\n",
    [`${ps}/BAT1/energy_now`]: "30000000\n", [`${ps}/BAT1/energy_full`]: "30000000\n" });
  const d = json(runGroup(host, "hardware_json"));
  assert.deepStrictEqual(d.battery, { capacity: 71, status: "Discharging" }, "50 of 70 Wh; draining while either drains");
  assert.deepStrictEqual(d.batteries, [
    { name: "BAT0", capacity: 50, status: "Discharging" }, { name: "BAT1", capacity: 100, status: "Not charging" }]);
  const { validate } = require("../hub/lib/snapshot");
  const checked = validate({ schema: 1, ts: 1, interval: 60, host: { name: "x" }, ...d });
  assert.deepStrictEqual(checked.value.batteries, d.batteries, "the hub keeps the list");
  // without energy counters on every battery: the mean of the capacities
  const plain = fakeHost({ ...BASE,
    [`${ps}/BAT0/capacity`]: "40\n", [`${ps}/BAT0/status`]: "Charging\n",
    [`${ps}/BAT1/capacity`]: "81\n", [`${ps}/BAT1/status`]: "Full\n", [`${ps}/BAT1/energy_now`]: "1\n", [`${ps}/BAT1/energy_full`]: "1\n" });
  assert.deepStrictEqual(json(runGroup(plain, "hardware_json")).battery, { capacity: 61, status: "Charging" });
  assert.strictEqual(json(runGroup(fakeHost(BASE), "hardware_json")).batteries, null);
});

test("hardware_json: chips in the kernel's order (hwmon2 before hwmon10); same-name chips, empty labels and a missing name stay apart", () => {
  const hw = "sys/class/hwmon";
  const host = fakeHost({ ...BASE,
    [`${hw}/hwmon10/name`]: "it87\n", [`${hw}/hwmon10/fan1_input`]: "900\n",
    [`${hw}/hwmon2/name`]: "it87\n", [`${hw}/hwmon2/fan1_input`]: "800\n",
    [`${hw}/hwmon3/name`]: "nct6798\n", [`${hw}/hwmon3/fan1_input`]: "700\n", [`${hw}/hwmon3/fan1_label`]: "\n",
    [`${hw}/hwmon3/fan2_input`]: "0\n", [`${hw}/hwmon3/fan2_label`]: "\n",   // empty label: not a name, so an empty header
    [`${hw}/hwmon4/fan1_input`]: "600\n" });                              // no name file
  for (const [name, PATH] of awkBins()) {
    assert.deepStrictEqual(json(runGroup(host, "hardware_json", { PATH })).fans, [
      { label: "it87 fan1 (hwmon2)", rpm: 800 }, { label: "nct6798 fan1", rpm: 700 },
      { label: "hwmon4 fan1", rpm: 600 }, { label: "it87 fan1 (hwmon10)", rpm: 900 }], name);
  }
});

test("hardware_json: a HOST_ROOT holding a colon still finds the fans and voltages", () => {
  const host = fakeHost({ ...BASE, "sys/class/hwmon/hwmon1/name": "nct6798\n",
    "sys/class/hwmon/hwmon1/fan1_input": "1200\n", "sys/class/hwmon/hwmon1/in0_input": "1216\n" });
  const colon = path.join(tmp("sv-colon-"), "host:1");
  fs.symlinkSync(host, colon);
  const d = json(runGroup(colon, "hardware_json"));
  assert.deepStrictEqual([d.fans, d.voltages], [[{ label: "nct6798 fan1", rpm: 1200 }], [{ label: "nct6798 in0", value: 1.216 }]]);
});

test("pressure_json: files it cannot parse give a null group, not three nulls", () => {
  const host = fakeHost({ ...BASE, "proc/pressure/cpu": "garbage\n", "proc/pressure/memory": "", "proc/pressure/io": "some avg10=x\n" });
  assert.strictEqual(json(runGroup(host, "pressure_json")), null);
});

test("cpu_json: the first tick has nothing to compare, so usage, iowait and steal are null, not 0", () => {
  const host = fakeHost(BASE);
  const state = tmp("sv-state-");
  const d = json(runGroup(host, "cpu_json", { STATE: state }));
  assert.deepStrictEqual([d.usage, d.iowait, d.steal], [null, null, null]);
  const { validate } = require("../hub/lib/snapshot");
  assert.deepStrictEqual(validate({ schema: 1, ts: 1, interval: 60, host: { name: "x" }, cpu: d }).dropped, []);
  // no time passed (or counters that went back after a reboot): nothing to measure either
  assert.strictEqual(json(runGroup(host, "cpu_json", { STATE: state })).usage, null);
});

test("cpu_json: the share helper has a name of its own in the shared shell", () => {
  const r = runGroup(fakeHost(BASE), "type -t share || echo none; type -t cpu_share");
  assert.strictEqual(r.stdout, "none\nfunction\n");
});

test("disks_json and io_json: a cciss device (sysfs cciss!c0d0p1, diskstats cciss/c0d0p1) has one name in both", () => {
  const host = fakeHost({ ...BASE,
    "proc/1/mountinfo": "25 1 104:1 / / rw - ext4 /dev/cciss/c0d0p1 rw\n",
    "proc/diskstats": " 104 1 cciss/c0d0p1 10 0 200 0 5 0 100 0 0 0 0 0 0 0 0 0 0\n",
    "sys/devices/pci0/cciss0/block/cciss!c0d0/device/model": "LOGICAL VOLUME\n",
    "sys/devices/pci0/cciss0/block/cciss!c0d0/cciss!c0d0p1/partition": "1\n" });
  fs.mkdirSync(path.join(host, "sys/class/block"), { recursive: true });
  fs.symlinkSync("../../devices/pci0/cciss0/block/cciss!c0d0/cciss!c0d0p1", path.join(host, "sys/class/block/cciss!c0d0p1"));
  fs.symlinkSync("../../devices/pci0/cciss0/block/cciss!c0d0", path.join(host, "sys/class/block/cciss!c0d0"));
  linkDevices(host, { "104:1": "../../devices/pci0/cciss0/block/cciss!c0d0/cciss!c0d0p1" });
  const d = json(runGroup(host, "disks_json", { DISKS: "/" }));
  const io = json(runGroup(host, "io_json", { DISKS: "/" }));
  assert.deepStrictEqual([d[0].device, d[0].model, io[0].device], ["cciss/c0d0p1", "LOGICAL VOLUME", "cciss/c0d0p1"]);
});

test("io_json trims the DISKS entries as disks_json does (any space, a tab inside is a space)", () => {
  const host = fakeHost({ ...BASE, "proc/diskstats": DISKSTATS,
    "proc/1/mountinfo": BASE["proc/1/mountinfo"] + "37 25 8:2 / /my\\040disk rw - ext4 /dev/sda2 rw\n", "my disk/x": "x" });
  linkDevices(host, { "8:2": "../../block/sda/sda2", "8:17": "../../block/sdb/sdb1" });
  for (const [name, PATH] of awkBins()) {
    const env = { DISKS: "/srv\r\n,/my\tdisk", PATH };
    assert.deepStrictEqual(json(runGroup(host, "disks_json", env)).map((x) => x.mount), ["/srv", "/my disk"], name);
    assert.deepStrictEqual(json(runGroup(host, "io_json", env)).map((x) => x.device), ["sda2", "sdb1"], name);
    // a newline inside an entry cannot be matched: that entry is left out, never the whole group
    assert.deepStrictEqual(json(runGroup(host, "disks_json", { DISKS: "/srv,/mnt/a\nb", PATH })).map((x) => x.mount), ["/srv"], name);
  }
});

test("processes_json: a state directory it cannot write gives null, quietly", { skip: process.getuid && process.getuid() === 0 }, () => {
  const host = fakeHost({ ...BASE, "proc/10/stat": "10 (sshd) S 1 1 1 0 -1 0 0 0 0 0 5 5 0 0 20 0 1 0 100 1000 25 0 0\n" });
  const state = tmp("sv-state-");
  fs.chmodSync(state, 0o555);
  for (const [name, PATH] of awkBins()) {
    const r = runGroup(host, "processes_json", { STATE: state, PATH });
    assert.deepStrictEqual([r.stdout.trim(), r.stderr], ["null", ""], name);
  }
  fs.chmodSync(state, 0o755);
});

test("ubuntu_json: HOST_ROOT=// is the native host too; a NUL byte in reboot-required.pkgs is dropped quietly", () => {
  const r = runGroup(fakeHost(BASE), 'HOST=/; systemd_here; a=$?; HOST=//; systemd_here; echo "$a $?"');
  const [a, b] = r.stdout.trim().split(" ");
  assert.strictEqual(b, a, "// is / to the kernel");
  const host = fakeHost({ ...BASE, "var/lib/dpkg/status": "", "run/reboot-required": "",
    "run/reboot-required.pkgs": "linux-image\0-7.0\nlinux-base\n" });
  const u = runGroup(host, "ubuntu_json");
  assert.strictEqual(u.stderr, "");
  assert.deepStrictEqual(json(u).rebootPkgs, ["linux-image-7.0", "linux-base"]);
});

test("temp_json: a value too long for bash arithmetic is dropped, not wrapped into a plausible reading", () => {
  const host = fakeHost({ ...BASE, "sys/class/hwmon/hwmon0/temp3_input": "18446744073709597616\n",
    "sys/class/hwmon/hwmon0/temp3_label": "Core 1\n" });
  const r = runGroup(host, "temp_json");
  assert.strictEqual(r.stderr, "");
  assert.deepStrictEqual(json(r).sensors.map((s) => s.label), ["Package id 0", "Core 0"]);
});

test("disks_json and io_json: a btrfs mount (major 0, Fedora's default) names its device through /sys/fs/btrfs, plain or in LUKS", () => {
  const UUID = "sys/fs/btrfs/0f1e2d3c-aaaa-bbbb-cccc-000000000001/devices";
  const stats = " 259 3 nvme0n1p3 10 0 200 0 5 0 100 0 0 0 0 0 0 0 0 0 0\n 253 0 dm-0 7 0 70 0 7 0 70 0 0 0 0 0 0 0 0 0 0\n";
  const plain = fakeHost({ ...BASE, "proc/diskstats": stats, [`${UUID}/nvme0n1p3`]: "",
    "proc/1/mountinfo": "25 1 0:35 /root / rw - btrfs /dev/nvme0n1p3 rw,subvol=/root\n" });
  assert.strictEqual(json(runGroup(plain, "disks_json", { DISKS: "/" }))[0].device, "nvme0n1p3");
  assert.deepStrictEqual(json(runGroup(plain, "io_json", { DISKS: "/" })), [{ device: "nvme0n1p3", readBytes: 200 * 512, writeBytes: 100 * 512 }]);
  const luks = fakeHost({ ...BASE, "proc/diskstats": stats, [`${UUID}/dm-0`]: "", "sys/block/dm-0/dm/name": "luks-1234\n",
    "proc/1/mountinfo": "25 1 0:35 /root / rw - btrfs /dev/mapper/luks-1234 rw,subvol=/root\n" });
  assert.strictEqual(json(runGroup(luks, "disks_json", { DISKS: "/" }))[0].device, "dm-0");
  assert.deepStrictEqual(json(runGroup(luks, "io_json", { DISKS: "/" })).map((x) => x.device), ["dm-0"]);
  const unknown = fakeHost({ ...BASE, "proc/diskstats": stats,
    "proc/1/mountinfo": "25 1 0:35 /root / rw - btrfs /dev/nvme0n1p3 rw,subvol=/root\n" });
  assert.strictEqual(json(runGroup(unknown, "disks_json", { DISKS: "/" }))[0].device, undefined, "not in /sys/fs/btrfs: no guess");
  assert.deepStrictEqual(json(runGroup(unknown, "io_json", { DISKS: "/" })), []);
});

test("io_json lists only the devices of the disks that are reported (a disk dropped after a stat timeout takes its io along)", () => {
  const real = spawnSync("bash", ["-c", "command -v stat"], { encoding: "utf8" }).stdout.trim();
  const stub = tmp("sv-stub-");
  fs.writeFileSync(path.join(stub, "stat"), `#!/bin/bash\ncase "\${@: -1}" in */srv) exit 1 ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const host = fakeHost({ ...BASE, "proc/diskstats": DISKSTATS });
  linkDevices(host, { "8:2": "../../block/sda/sda2", "8:17": "../../block/sdb/sdb1" });
  const env = { DISKS: "/,/srv", PATH: `${stub}:${process.env.PATH}` };
  assert.deepStrictEqual(json(runGroup(host, "disks_json", env)).map((x) => x.mount), ["/"]);
  assert.deepStrictEqual(json(runGroup(host, "io_json", env)).map((x) => x.device), ["sda2"]);
});

test("processes_json: more processes than one command line holds (past ~75,000 on a real host) are all read", () => {
  const many = { "proc/uptime": "100.00 50.00\n" };
  for (let i = 1; i <= 200; i++) many[`proc/${i}/stat`] = stat(i, `p${i}`, 0, 0, i, i);
  // the smallest stack limit gives the kernel's smallest argument space (128 KiB), which
  // 200 paths of about 1 KiB overflow (a HOST_ROOT of four 250-byte directory names)
  const host = path.join(tmp("sv-long-"), "x".repeat(250), "y".repeat(250), "z".repeat(250), "w".repeat(250));
  fs.mkdirSync(path.dirname(host), { recursive: true });
  fs.symlinkSync(fakeHost({ ...BASE, ...many }), host);
  const d = json(runGroup(host, "ulimit -s 256; processes_json"));
  assert.deepStrictEqual(d.mem.map((p) => p.pid), [200, 199, 198, 197, 196]);
});

test("processes_json: a share after a long gap or across a reboot is not 'since the last tick': nothing to compare", () => {
  const ticks = (first, second) => {
    const host = fakeHost({ ...BASE, "proc/uptime": first.uptime, "proc/sys/kernel/random/boot_id": first.boot,
      "proc/10/stat": stat(10, "postgres", 1000, 0, 1, 5) });
    const state = tmp("sv-state-");
    json(runGroup(host, "processes_json", { STATE: state }));
    fs.writeFileSync(path.join(host, "proc/uptime"), second.uptime);
    fs.writeFileSync(path.join(host, "proc/sys/kernel/random/boot_id"), second.boot);
    fs.writeFileSync(path.join(host, "proc/10/stat"), stat(10, "postgres", 1500, 0, 1, 5));
    return json(runGroup(host, "processes_json", { STATE: state })).cpu;
  };
  assert.strictEqual(ticks({ uptime: "100.00 0\n", boot: "aaa\n" }, { uptime: "110.00 0\n", boot: "aaa\n" })[0].cpuPct, 50);
  assert.deepStrictEqual(ticks({ uptime: "100.00 0\n", boot: "aaa\n" }, { uptime: "110.00 0\n", boot: "bbb\n" }), [],
    "another boot, even with a longer uptime and the same start time");
  assert.deepStrictEqual(ticks({ uptime: "100.00 0\n", boot: "aaa\n" }, { uptime: "5000.00 0\n", boot: "aaa\n" }), [],
    "the agent was stopped for over an hour");
});

test("ubuntu_json: the older update-notifier wording 'can be installed immediately' (Ubuntu 20.10, 21.04) counts too", () => {
  const host = fakeHost({ ...BASE, "var/lib/dpkg/status": "",
    [NOTIFIER]: "3 updates can be installed immediately.\n1 of these updates is a security update.\n" });
  assert.deepStrictEqual(json(runGroup(host, "ubuntu_json")), { updates: 3, security: 1, rebootRequired: false, rebootPkgs: [] });
});

test("disks_json and io_json: without /sys/dev/block (a container without the host's sysfs) the device comes from /proc/diskstats by number", () => {
  const host = fakeHost({ ...BASE, "proc/diskstats": DISKSTATS });
  assert.deepStrictEqual(json(runGroup(host, "disks_json", { DISKS: "/,/srv" })).map((x) => x.device), ["sda2", "sdb1"]);
  assert.deepStrictEqual(json(runGroup(host, "io_json", { DISKS: "/,/srv" })).map((x) => x.device), ["sda2", "sdb1"]);
});

test("io_json: a disks group that failed (not a list) gives a null io, not an empty one", () => {
  const host = fakeHost({ ...BASE, "proc/diskstats": DISKSTATS });
  for (const bad of ["", "null", "[{\"mount\""]) assert.strictEqual(runGroup(host, `io_json / '${bad}'`).stdout.trim(), "null", JSON.stringify(bad));
});

const WHOLE_DISK = {   // a filesystem on the whole disk, no partition table: /dev/sdb itself
  ...BASE, "proc/1/mountinfo": "36 25 8:16 / /srv rw - ext4 /dev/sdb rw\n",
  "sys/class/block/sdb/device/model": "WDC WD40\n", "sys/class/block/sdb/queue/rotational": "1\n",
  "proc/diskstats": "   8      16 sdb 10 0 200 0 5 0 100 0 0 0 0 0 0 0 0 0 0\n",
};

test("disks_json and io_json: a whole-disk source (no partition) reads its own model and kind, and is its own device", () => {
  const host = fakeHost(WHOLE_DISK);
  linkDevices(host, { "8:16": "../../block/sdb" });
  const [d] = json(runGroup(host, "disks_json", { DISKS: "/srv" }));
  assert.deepStrictEqual([d.source, d.model, d.rotational, d.device], ["/dev/sdb", "WDC WD40", true, "sdb"]);
  assert.deepStrictEqual(json(runGroup(host, "io_json", { DISKS: "/srv" })), [{ device: "sdb", readBytes: 102400, writeBytes: 51200 }]);
});

test("disks_json: a disk without model or rotational files (virtio, some USB bridges) has an empty model and is not rotational", () => {
  const host = fakeHost({ ...BASE, "sys/class/block/sdb/sdb1/partition": "1\n" });
  fs.symlinkSync("sdb/sdb1", path.join(host, "sys/class/block/sdb1"));
  const [d] = json(runGroup(host, "disks_json", { DISKS: "/srv" }));
  assert.deepStrictEqual([d.mounted, d.source, d.model, d.rotational], [true, "/dev/sdb1", "", false]);
  const none = json(runGroup(fakeHost(BASE), "disks_json", { DISKS: "/srv" }))[0];
  assert.deepStrictEqual([none.model, none.rotational], ["", false], "no sysfs at all: the same");
});

test("disks_json: a mount listed twice in DISKS is reported once", { todo: "disks_json reports a repeated DISKS entry once per mention (DISKS=auto dedups; an explicit list does not)" }, () => {
  const d = json(runGroup(fakeHost(BASE), "disks_json", { DISKS: "/srv,/srv, /srv" }));
  assert.deepStrictEqual(d.map((x) => x.mount), ["/srv"]);
});

test("io_json: a mount listed twice in DISKS counts its device once", () => {
  const host = fakeHost(WHOLE_DISK);
  linkDevices(host, { "8:16": "../../block/sdb" });
  assert.deepStrictEqual(json(runGroup(host, "io_json", { DISKS: "/srv,/srv, /srv" })).map((x) => x.device), ["sdb"]);
});

test("temp_json: a reading just below zero (-0, -400, -500 millidegrees) is 0 °C, never -0", () => {
  const host = fakeHost({ ...BASE, "sys/class/hwmon/hwmon0/temp1_input": "-0\n",
    "sys/class/hwmon/hwmon0/temp2_input": "-400\n", "sys/class/hwmon/hwmon0/temp3_input": "-500\n" });
  const r = runGroup(host, "temp_json");
  assert.doesNotMatch(r.stdout, /-0\b/, "no -0 in the JSON");
  const d = json(r);
  for (const v of [...d.sensors.map((s) => s.value), d.package, d.max]) assert.ok(Object.is(v, 0), `${v} is +0`);
});
