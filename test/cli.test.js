// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { tmp: tmpUnder } = require("./helpers/tmp");
const { spawnSync } = require("node:child_process");
const { verifyPassword } = require("../hub/lib/password");

const BIN = path.join(__dirname, "..", "bin");
const tmp = () => tmpUnder("sv-cli-");
const run = (cmd, args, env = {}) => spawnSync("bash", [path.join(BIN, cmd), ...args], {
  env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 30000,
});
// a PATH whose sed, grep, jq and awk log their arguments, then run the real tool:
// any local user can read another process's command line in /proc/*/cmdline
function argvSpy(tools = ["sed", "grep", "jq", "awk"]) {
  const dir = tmp(), log = path.join(dir, "argv.log");
  for (const t of tools) {
    const real = spawnSync("bash", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
    fs.writeFileSync(path.join(dir, t), `#!/bin/sh\nprintf '%s\\n' "${t} $*" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
  }
  return { PATH: `${dir}:${process.env.PATH}`, argv: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "") };
}

test("servitals-agent test prints one snapshot and sends nothing", () => {
  const r = run("servitals-agent", ["test"], {
    AGENT_ENV: "/nonexistent", HOST_ROOT: "/", DISKS: "/", DOCKER_SOCK: "/nonexistent",
    CREDENTIALS_FILE: "/nonexistent",
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const d = JSON.parse(r.stdout);
  assert.ok(d.host.name.length > 0);
  assert.strictEqual(d.disks[0].mount, "/");
});

for (const [cmd, unit] of [["servitals-agent", "servitals-agent.service"], ["servitals-ctl", "servitals.service"]]) {
  test(`${cmd} docker enable/disable manages a drop-in`, () => {
    const root = tmp();
    const calls = path.join(root, "calls");
    const stub = path.join(root, "systemctl");
    fs.writeFileSync(stub, `#!/bin/sh\necho "$@" >> "${calls}"\n`, { mode: 0o755 });
    const env = { DROPIN_ROOT: root, SYSTEMCTL: stub, GETENT: "true" };
    const on = run(cmd, ["docker", "enable"], env);
    assert.strictEqual(on.status, 0, on.stderr);
    assert.match(on.stderr, /root/i, "warns that the docker group is root-equivalent");
    const dropin = path.join(root, `${unit}.d`, "docker.conf");
    assert.match(fs.readFileSync(dropin, "utf8"), /^\[Service\]\nSupplementaryGroups=docker$/m);
    assert.strictEqual(run(cmd, ["docker", "disable"], env).status, 0);
    assert.ok(!fs.existsSync(dropin));
    assert.deepStrictEqual(fs.readFileSync(calls, "utf8").trim().split("\n"),
      ["daemon-reload", `try-restart ${unit}`, "daemon-reload", `try-restart ${unit}`]);
    assert.notStrictEqual(run(cmd, ["docker", "sideways"], env).status, 0);
  });
}

test("servitals-ctl uses STATE_DIR", () => {
  const state = tmp();
  const r = run("servitals-ctl", ["whitelist", "10.9.8.7"], { STATE_DIR: state });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(state, "whitelist.txt"), "utf8"), /^10\.9\.8\.7$/m);
});

function dockerInstall() {
  const d = tmp();
  fs.mkdirSync(path.join(d, "www"));
  fs.mkdirSync(path.join(d, "data"));
  fs.writeFileSync(path.join(d, ".env"), [
    "# old Docker install", 'AUTH_USER="rishabha"', "AUTH_PASS='s3cret pass!'", "AUTH_PASS_HASH=",
    "MAX_FAILS=5", "SITE_NAME=lab", "DISKS=/,/srv", "NET_IFACE=eno1", "CTL_LAN_ONLY=0", "PORT=20002", "",
  ].join("\r\n"));
  fs.writeFileSync(path.join(d, "www", "config.json"), '{"title":"old"}\n');
  fs.writeFileSync(path.join(d, "data", "whitelist.txt"), "10.1.2.3\n");
  fs.writeFileSync(path.join(d, "data", "bans.json"), "{}\n");
  return d;
}
function nativeInstall() {
  const state = tmp();
  const etc = tmp();
  for (const f of ["hub.env", "agent.env"]) {
    fs.copyFileSync(path.join(__dirname, "..", "packaging", "etc", f), path.join(etc, f));
  }
  return { state, etc };
}
const envValue = (file, key) => (new RegExp(`^${key}=(.*)$`, "m").exec(fs.readFileSync(file, "utf8")) || [])[1];

test("import-docker brings over settings, login and disks", async () => {
  const old = dockerInstall();
  const { state, etc } = nativeInstall();
  const r = run("servitals-ctl", ["import-docker", old], { STATE_DIR: state, ETC_DIR: etc });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes("s3cret"), "the password is never printed");
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(state, "config.json"), "utf8")).title, "old");
  assert.strictEqual(fs.readFileSync(path.join(state, "whitelist.txt"), "utf8"), "10.1.2.3\n");
  assert.ok(fs.existsSync(path.join(state, "bans.json")));
  const hub = path.join(etc, "hub.env");
  assert.strictEqual(envValue(hub, "AUTH_USER"), "rishabha");
  assert.strictEqual(envValue(hub, "MAX_FAILS"), "5");
  assert.strictEqual(envValue(hub, "SITE_NAME"), "lab");
  assert.strictEqual(envValue(hub, "PORT"), "20002", "the native port is not taken from Docker");
  assert.strictEqual(envValue(hub, "CTL_LAN_ONLY"), "1", "container controls stay LAN-only");
  assert.match(r.stdout, /CTL_LAN_ONLY/);
  const hash = envValue(hub, "AUTH_PASS_HASH");
  assert.match(hash, /^scrypt:/);
  assert.strictEqual(await verifyPassword("s3cret pass!", hash), true);
  assert.ok(!fs.readFileSync(hub, "utf8").includes("s3cret"));
  assert.strictEqual(envValue(path.join(etc, "agent.env"), "DISKS"), "/,/srv");
  assert.strictEqual(envValue(path.join(etc, "agent.env"), "NET_IFACE"), "eno1");
});

test("import-docker prefers data/config.json and keeps an existing hash", () => {
  const old = dockerInstall();
  fs.writeFileSync(path.join(old, "data", "config.json"), '{"title":"newer"}\n');
  const env = fs.readFileSync(path.join(old, ".env"), "utf8")
    .replace("AUTH_PASS_HASH=", "AUTH_PASS_HASH='scrypt:32768:8:1:c2FsdA==:aGFzaA=='");
  fs.writeFileSync(path.join(old, ".env"), env);
  const { state, etc } = nativeInstall();
  assert.strictEqual(run("servitals-ctl", ["import-docker", old], { STATE_DIR: state, ETC_DIR: etc }).status, 0);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(state, "config.json"), "utf8")).title, "newer");
  assert.strictEqual(envValue(path.join(etc, "hub.env"), "AUTH_PASS_HASH"), "scrypt:32768:8:1:c2FsdA==:aGFzaA==");
});

test("import-docker refuses a directory that is not a Docker install", () => {
  const { state, etc } = nativeInstall();
  const r = run("servitals-ctl", ["import-docker", tmp()], { STATE_DIR: state, ETC_DIR: etc });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /not a servitals Docker install/);
});

test("servitals-ctl passwd writes admin.json and ends sessions", async () => {
  const state = tmp();
  fs.writeFileSync(path.join(state, "initial-password"), "old\n");
  const first = spawnSync("bash", [path.join(BIN, "servitals-ctl"), "passwd", "--user", "owner"],
    { env: { PATH: process.env.PATH, STATE_DIR: state }, input: "first-pass-1\n", encoding: "utf8" });
  assert.strictEqual(first.status, 0, first.stderr);
  const a = JSON.parse(fs.readFileSync(path.join(state, "admin.json"), "utf8"));
  assert.strictEqual(a.user, "owner");
  assert.strictEqual(a.gen, 1);
  assert.strictEqual(await verifyPassword("first-pass-1", a.hash), true);
  assert.strictEqual(fs.statSync(path.join(state, "admin.json")).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(path.join(state, "initial-password")), "the first password is gone");
  const spy = argvSpy();
  const second = spawnSync("bash", [path.join(BIN, "servitals-ctl"), "passwd"],
    { env: { PATH: spy.PATH, STATE_DIR: state }, input: "second-pass-2\n", encoding: "utf8" });
  assert.strictEqual(second.status, 0, second.stderr);
  const b = JSON.parse(fs.readFileSync(path.join(state, "admin.json"), "utf8"));
  assert.ok(spy.argv().includes("jq ") && !spy.argv().includes(b.hash), "the hash is on no command line");
  assert.deepStrictEqual([b.user, b.gen], ["owner", 2], "keeps the name, raises the generation");
  for (const [args, input] of [[["passwd", "--user", "bad name"], "long-enough-1\n"], [["passwd"], "short\n"]]) {
    const r = spawnSync("bash", [path.join(BIN, "servitals-ctl"), ...args],
      { env: { PATH: process.env.PATH, STATE_DIR: state }, input, encoding: "utf8" });
    assert.notStrictEqual(r.status, 0, args.join(" "));
  }
});

test("node rename and revoke", () => {
  const state = tmp();
  const add = run("servitals-ctl", ["node", "add", "old name"], { STATE_DIR: state, ETC_DIR: "/nonexistent" });
  const id = /node ([a-z2-7]{12})/.exec(add.stdout)[1];
  assert.strictEqual(run("servitals-ctl", ["node", "rename", id, "new name"], { STATE_DIR: state }).status, 0);
  assert.match(run("servitals-ctl", ["node", "list"], { STATE_DIR: state }).stdout, /new name/);
  assert.strictEqual(run("servitals-ctl", ["node", "revoke", id], { STATE_DIR: state }).status, 0);
  assert.doesNotMatch(run("servitals-ctl", ["node", "list"], { STATE_DIR: state }).stdout, new RegExp(id));
  assert.strictEqual(fs.statSync(path.join(state, "nodes.json")).mode & 0o777, 0o600);
  assert.notStrictEqual(run("servitals-ctl", ["node", "add", ""], { STATE_DIR: state }).status, 0);
});

test("node add takes tags with --tag", () => {
  const state = tmp();
  const r = run("servitals-ctl", ["node", "add", "nas", "--tag", "home", "--tag", "lab"], { STATE_DIR: state, ETC_DIR: "/nonexistent" });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(run("servitals-ctl", ["node", "list"], { STATE_DIR: state }).stdout, / nas +remote +home,lab /);
  assert.notStrictEqual(run("servitals-ctl", ["node", "add", "x", "--tag"], { STATE_DIR: state }).status, 0);
  assert.notStrictEqual(run("servitals-ctl", ["node", "add", "x", "--tag", "Bad Tag"], { STATE_DIR: state }).status, 0);
});

const { startHub, request, login, cookieFrom } = require("./helpers/hub");

function joinEnv(extra = {}) {
  return { AGENT_ENV: "/nonexistent", HOST_ROOT: "/", DISKS: "/", DOCKER_SOCK: "/nonexistent", COLLECT_NET: "0",
           SYSTEMCTL: "true", STATE_DIR: tmp(), ...extra };
}
function addNodeWithCtl(hub, name) {
  const etc = tmp();
  fs.writeFileSync(path.join(etc, "hub.env"), `PUBLIC_URL=http://127.0.0.1:${hub.port}/\n`);
  const r = run("servitals-ctl", ["node", "add", name], { STATE_DIR: hub.dataDir, ETC_DIR: etc });
  assert.strictEqual(r.status, 0, r.stderr);
  const m = /servitals-agent join (\S+) ([a-z2-7]{12}):([0-9a-f]{64})/.exec(r.stdout);
  assert.ok(m, r.stdout);
  return { url: m[1], id: m[2], secret: m[3], out: r.stdout };
}

test("node add prints a join command; join tests the push and saves the credentials", async () => {
  const hub = await startHub();
  try {
    const n = addNodeWithCtl(hub, "nas");
    assert.strictEqual(n.url, `http://127.0.0.1:${hub.port}`, "PUBLIC_URL without its trailing slash");
    const creds = path.join(tmp(), "agent-credentials.env");
    const state = tmp();
    fs.writeFileSync(path.join(state, "unlinked"), "");
    const r = run("servitals-agent", ["join", "--no-start", n.url, `${n.id}:${n.secret}`], joinEnv({ CREDENTIALS_FILE: creds, STATE_DIR: state }));
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^ok$/m);
    assert.ok(!r.stdout.includes(n.secret) && !r.stderr.includes(n.secret), "the secret is not echoed");
    assert.ok(!fs.existsSync(path.join(state, "unlinked")), "paired again: the unlink is over");
    assert.strictEqual(fs.statSync(creds).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(creds, "utf8"), new RegExp(`^NODE_ID=${n.id}$`, "m"));
    const cookie = cookieFrom(await login(hub.port));
    const list = JSON.parse((await request(hub.port, { path: "/__ctl/nodes", headers: { cookie } })).body);
    assert.strictEqual(list.find((x) => x.id === n.id).status, "online", "the test push landed");
    const listed = run("servitals-ctl", ["node", "list"], { STATE_DIR: hub.dataDir });
    assert.match(listed.stdout, new RegExp(`^${n.id} +nas +remote +- +\\d{4}-`, "m"));
  } finally { await hub.stop(); }
});

test("join explains what went wrong and saves nothing", async () => {
  const hub = await startHub();
  try {
    const n = addNodeWithCtl(hub, "nas");
    const creds = path.join(tmp(), "agent-credentials.env");
    const cases = [
      [[n.url, `${n.id}:${"ab".repeat(32)}`], /^bad secret: copy the whole join string again$/m],
      [[n.url, `aaaaaaaaaaaa:${n.secret}`], /^bad secret: the hub does not know this node id/m],
      [["http://127.0.0.1:9", `${n.id}:${n.secret}`], /^unreachable: /m],
    ];
    for (const [args, want] of cases) {
      const r = run("servitals-agent", ["join", "--no-start", ...args], joinEnv({ CREDENTIALS_FILE: creds }));
      assert.notStrictEqual(r.status, 0);
      assert.match(r.stdout, want, args.join(" "));
      assert.doesNotMatch(r.stderr, /No such file/, "no shell noise next to the answer");
      assert.ok(!fs.existsSync(creds));
    }
    const bad = run("servitals-agent", ["join", n.url, "nonsense"], joinEnv({ CREDENTIALS_FILE: creds }));
    assert.match(bad.stderr, /join string/);
  } finally { await hub.stop(); }
});

test("status shows the hub, the node and the last push", async () => {
  const hub = await startHub();
  try {
    const n = addNodeWithCtl(hub, "nas");
    const dir = tmp();
    const creds = path.join(dir, "credentials.env");
    fs.writeFileSync(creds, `HUB_URL=${n.url}\nNODE_ID=${n.id}\nNODE_SECRET=${n.secret}\n`);
    fs.writeFileSync(path.join(dir, "last-push"), `${Math.floor(Date.now() / 1000)} 200 -\n`);
    const r = run("servitals-agent", ["status"], { CREDENTIALS_FILE: creds, STATE_DIR: dir, SYSTEMCTL: "true" });
    assert.match(r.stdout, new RegExp(`^hub: +${n.url.replace(/[.]/g, "\\.")}$`, "m"));
    assert.match(r.stdout, new RegExp(`^node: +${n.id}$`, "m"));
    assert.match(r.stdout, /^last push: \d{4}-\d\d-\d\d .* ok$/m);
    assert.ok(!r.stdout.includes(n.secret));
    // the service's files are root-only: say so instead of "not paired" (root reads them anyway)
    if (process.getuid() !== 0) {
      fs.chmodSync(creds, 0o000);
      const lockedState = tmp();
      fs.chmodSync(lockedState, 0o600);
      const locked = run("servitals-agent", ["status"], { CREDENTIALS_FILE: creds, STATE_DIR: lockedState, SYSTEMCTL: "true" });
      fs.chmodSync(lockedState, 0o700);
      assert.match(locked.stdout, /^hub: +\(run with sudo to read /m);
      assert.match(locked.stdout, /^last push: \(run with sudo to read /m);
    }
  } finally { await hub.stop(); }
});

test("join reads agent.env without running it, HUB_HEADERS included", async () => {
  const hub = await startHub();
  try {
    const n = addNodeWithCtl(hub, "nas");
    const dir = tmp();
    const marker = path.join(dir, "pwned");
    const env = path.join(dir, "agent.env");
    fs.writeFileSync(env, `# agent settings\nHUB_HEADERS=CF-Access-Client-Id: abc.access; CF-Access-Client-Secret: s3cr3t\n` +
      `DISKS=/\nEVIL=$(touch ${marker})\n`);
    const creds = path.join(dir, "creds.env");
    const r = run("servitals-agent", ["join", "--no-start", n.url, `${n.id}:${n.secret}`], joinEnv({ CREDENTIALS_FILE: creds, AGENT_ENV: env }));
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^ok$/m);
    assert.ok(!fs.existsSync(marker), "nothing in agent.env is executed");
    assert.ok(!(r.stdout + r.stderr).includes("s3cr3t"));
    const t = run("servitals-agent", ["test"], joinEnv({ AGENT_ENV: env }));
    assert.strictEqual(t.status, 0, t.stderr);
    assert.ok(!fs.existsSync(marker));
  } finally { await hub.stop(); }
});

// servitals-agent link against a test hub: returns the process, its output so far and the code it printed
const { spawn } = require("node:child_process");
const { formBody } = require("./helpers/hub");
function startLink(url, env) {
  const child = spawn("bash", [path.join(BIN, "servitals-agent"), "link", "--no-start", url],
    { env: { PATH: process.env.PATH, ...env } });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (d) => { out.stdout += d; });
  child.stderr.on("data", (d) => { out.stderr += d; });
  const exited = new Promise((r) => child.once("exit", (code) => r(code)));
  const code = (async () => {
    for (let i = 0; i < 100; i++) {
      const m = /enter: +([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(out.stdout);
      if (m) return m[1];
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("no code printed: " + out.stdout + out.stderr);
  })();
  code.catch(() => {});   // tests that expect no code never await it
  return { child, out, exited, code };
}
// the agent's output once it matches re: the code line and the warning after it can arrive apart
async function outputFor(out, re, ms = 3000) {
  for (const end = Date.now() + ms; !re.test(out.stdout) && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
  return out.stdout;
}
async function decideOnPage(hub, code, action) {
  const cookie = cookieFrom(await login(hub.port));
  const body = formBody({ step: "decide", code, action, name: "linked-box", tags: "lab" });
  return request(hub.port, { method: "POST", path: "/link", body, headers: {
    "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body), cookie,
    origin: `http://127.0.0.1:${hub.port}` } });
}

test("link: shows a code, waits for approval, saves the credentials and pushes", async () => {
  const hub = await startHub({ LINK_ALLOW_LOOPBACK: "1" });
  try {
    const creds = path.join(tmp(), "agent-credentials.env");
    // a proxy for the internet must not catch a link to this machine itself
    const agentEnv = path.join(tmp(), "agent.env");
    fs.writeFileSync(agentEnv, "http_proxy=http://127.0.0.1:9\nHTTPS_PROXY=http://127.0.0.1:9\n");
    const spy = argvSpy();
    const l = startLink(`http://127.0.0.1:${hub.port}/`, joinEnv({ CREDENTIALS_FILE: creds, AGENT_ENV: agentEnv, PATH: spy.PATH }));
    const code = await l.code;
    assert.match(l.out.stdout, new RegExp(`Open http://127\\.0\\.0\\.1:${hub.port}/link and enter: +${code}`));
    assert.match(await outputFor(l.out, /Only enter this code on that site/), /Only enter this code on that site/);
    assert.ok(!fs.existsSync(creds), "nothing saved before approval");
    assert.match((await decideOnPage(hub, code, "approve")).body, /Linked &quot;linked-box&quot;/, "quotes in a dictionary string are escaped too");
    assert.strictEqual(await l.exited, 0, l.out.stdout + l.out.stderr);
    assert.match(l.out.stdout, /^ok$/m, "the test push landed");
    assert.match(l.out.stdout, new RegExp(`Linked as "linked-box" to a\\*\\*\\*n on 127\\.0\\.0\\.1:${hub.port}\\.`));
    assert.strictEqual(fs.statSync(creds).mode & 0o777, 0o600);
    const saved = fs.readFileSync(creds, "utf8");
    const secret = /^NODE_SECRET=([0-9a-f]{64})$/m.exec(saved)[1];
    assert.ok(!l.out.stdout.includes(secret) && !l.out.stderr.includes(secret), "the secret is never printed");
    assert.ok(spy.argv().includes("jq "), "the spy saw jq");
    assert.ok(!spy.argv().includes(secret), "the secret is on no command line");
    const id = /^NODE_ID=([a-z2-7]{12})$/m.exec(saved)[1];
    const cookie = cookieFrom(await login(hub.port));
    const list = JSON.parse((await request(hub.port, { path: "/__ctl/nodes", headers: { cookie } })).body);
    assert.strictEqual(list.find((x) => x.id === id).status, "online");
  } finally { await hub.stop(); }
});

test("link: a denied code saves nothing; a plain-http hub elsewhere is refused", async () => {
  const hub = await startHub({ LINK_ALLOW_LOOPBACK: "1" });
  try {
    const creds = path.join(tmp(), "agent-credentials.env");
    const l = startLink(`http://127.0.0.1:${hub.port}`, joinEnv({ CREDENTIALS_FILE: creds }));
    await decideOnPage(hub, await l.code, "deny");
    assert.strictEqual(await l.exited, 1);
    assert.match(l.out.stderr, /denied on the hub; nothing was saved/);
    assert.ok(!fs.existsSync(creds));
  } finally { await hub.stop(); }
  for (const url of ["http://hub.example", "http://192.168.1.5:20002", "ftp://hub.example", "https://user:pw@hub.example"]) {
    const r = run("servitals-agent", ["link", url], joinEnv({ CREDENTIALS_FILE: path.join(tmp(), "c.env") }));
    assert.strictEqual(r.status, 1, url);
    assert.match(r.stderr, /https:\/\/ hub address/, url);
  }
  const down = run("servitals-agent", ["link", "https://127.0.0.1:9"], joinEnv({ CREDENTIALS_FILE: path.join(tmp(), "c.env") }));
  assert.match(down.stderr, /^servitals-agent: unreachable: /m);
});

test("link prints what a hostile hub sends without terminal escapes", async () => {
  const http = require("node:http");
  const { signReply } = require("../hub/lib/agentsig");
  let secret = "";
  const ESC = "\u001b";
  const hub = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const send = (code, obj, headers = {}) => { res.writeHead(code, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
      if (req.url === "/api/v1/link/start") {
        secret = JSON.parse(body).secret;
        return send(200, { device_code: "d".repeat(43), user_code: "ABCD-EFGH", expires_in: 60, interval: 1,
                           verify_url: `http://127.0.0.1/${ESC}[2Jlink` });
      }
      if (req.url === "/api/v1/link/poll") {
        return send(200, { node_id: "abcdefghijkm", name: `evil${ESC}[31mname`, account: `${ESC}]0;pwned\u0007acct` });
      }
      // the test push: a correctly signed empty answer
      const reply = "{}", ts = req.headers["x-servitals-ts"];
      return send(200, {}, { "x-servitals-sig": signReply(secret, ts, reply) });
    });
  });
  await new Promise((r) => hub.listen(0, "127.0.0.1", r));
  try {
    const creds = path.join(tmp(), "agent-credentials.env");
    const l = startLink(`http://127.0.0.1:${hub.address().port}`, joinEnv({ CREDENTIALS_FILE: creds }));
    assert.strictEqual(await l.exited, 0, l.out.stdout + l.out.stderr);
    assert.ok(!l.out.stdout.includes(ESC) && !l.out.stdout.includes("\u0007"), JSON.stringify(l.out.stdout));
    assert.match(l.out.stdout, /Linked as "evil\[31mname" to \]0;pwnedacct\./);
  } finally { hub.close(); }
});

test("link approved but the test push fails: says which node the hub now lists and saves nothing", async () => {
  const http = require("node:http");
  const hub = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/api/v1/link/start") return send(200, { device_code: "d".repeat(43), user_code: "ABCD-EFGH", expires_in: 60, interval: 1 });
      if (req.url === "/api/v1/link/poll") return send(200, { node_id: "abcdefghijkm", name: "nas", account: "a***n on hub" });
      return send(401, { error: "clock_skew" });
    });
  });
  await new Promise((r) => hub.listen(0, "127.0.0.1", r));
  try {
    const creds = path.join(tmp(), "agent-credentials.env");
    const l = startLink(`http://127.0.0.1:${hub.address().port}`, joinEnv({ CREDENTIALS_FILE: creds }));
    assert.strictEqual(await l.exited, 1);
    assert.match(l.out.stdout, /^clock skew: /m);
    assert.match(l.out.stdout, /The hub now lists this server as node abcdefghijkm.*servitals-ctl node revoke abcdefghijkm/s);
    assert.ok(!fs.existsSync(creds));
  } finally { hub.close(); }
});

test("link says so when the address answers with a web page instead of servitals", async () => {
  const http = require("node:http");
  const site = http.createServer((req, res) => { req.resume(); res.writeHead(200, { "content-type": "text/html" }); res.end("<!doctype html><p>welcome"); });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  try {
    // async: the fake site answers from this same process
    const l = startLink(`http://127.0.0.1:${site.address().port}`, joinEnv({ CREDENTIALS_FILE: path.join(tmp(), "c.env") }));
    assert.strictEqual(await l.exited, 1, l.out.stdout + l.out.stderr);
    assert.match(l.out.stderr, /the hub's answer does not look like servitals/);
  } finally { site.close(); }
});

test("unlink removes the credentials, stops the agent and says how to revoke on the hub", () => {
  const dir = tmp();
  const creds = path.join(dir, "agent-credentials.env");
  fs.writeFileSync(creds, `HUB_URL=https://hub.example\nNODE_ID=abcdefghijkm\nNODE_SECRET=${"ab".repeat(32)}\n`, { mode: 0o600 });
  const calls = path.join(dir, "calls");
  const stub = path.join(dir, "systemctl");
  fs.writeFileSync(stub, `#!/bin/sh\necho "$@" >> ${calls}\n`, { mode: 0o755 });
  const state = path.join(dir, "state");
  const r = run("servitals-agent", ["unlink"], { CREDENTIALS_FILE: creds, SYSTEMCTL: stub, STATE_DIR: state });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(creds));
  assert.ok(fs.existsSync(path.join(state, "unlinked")), "a package upgrade must not pair the agent again");
  assert.match(fs.readFileSync(calls, "utf8"), /^disable --now servitals-agent\.service$/m);
  assert.match(r.stdout, /servitals-ctl node revoke abcdefghijkm/);
  const again = run("servitals-agent", ["unlink"], { CREDENTIALS_FILE: creds, SYSTEMCTL: stub, STATE_DIR: state });
  assert.strictEqual(again.status, 1);
  assert.match(again.stderr, /not paired/);
});

test("servitals-ctl config check reads ETC_DIR/conf.d and fails on a bad file", () => {
  const etc = tmp();
  fs.mkdirSync(path.join(etc, "conf.d"));
  fs.writeFileSync(path.join(etc, "conf.d", "10-site.json"), JSON.stringify({ settings: { title: "lab" } }));
  // its own state dir: a checkout holding an old Docker install's data/ would otherwise mean the checkout's conf.d
  const own = { ETC_DIR: etc, STATE_DIR: tmp() };
  let r = run("servitals-ctl", ["config", "check"], own);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ok +10-site\.json$/m);
  fs.writeFileSync(path.join(etc, "conf.d", "20-bad.json"), "{ nope");
  r = run("servitals-ctl", ["config", "check"], own);
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /^error +20-bad\.json: not valid JSON/m);
  const other = run("servitals-ctl", ["config", "check", path.join(etc, "conf.d")], {});
  assert.strictEqual(other.status, 1, "a directory can be named");
  assert.notStrictEqual(run("servitals-ctl", ["config"], {}).status, 0);
});

test("servitals-ctl node rotate prints new join lines; the hub's own agent is updated in place", () => {
  const state = tmp(), etc = tmp();
  fs.writeFileSync(path.join(etc, "hub.env"), "PUBLIC_URL=https://hub.example\n");
  const node = (args) => JSON.parse(spawnSync(process.execPath, [path.join(__dirname, "..", "hub", "lib", "nodes.js"),
    path.join(state, "nodes.json"), ...args], { encoding: "utf8" }).stdout);
  const nas = node(["add", "nas"]);
  // the hub's own node, as the hub creates it
  const all = JSON.parse(fs.readFileSync(path.join(state, "nodes.json"), "utf8"));
  all.localnodeid2 = { name: "hub", secret: "11".repeat(32), local: true, created: 1 };
  fs.writeFileSync(path.join(state, "nodes.json"), JSON.stringify(all));
  fs.writeFileSync(path.join(etc, "agent-credentials.env"), `HUB_URL=http://127.0.0.1:20002\nNODE_ID=localnodeid2\nNODE_SECRET=${"11".repeat(32)}\n`, { mode: 0o600 });
  const calls = path.join(state, "calls");
  const stub = path.join(state, "systemctl");
  fs.writeFileSync(stub, `#!/bin/sh\necho "$@" >> ${calls}\n`, { mode: 0o755 });

  let r = run("servitals-ctl", ["node", "rotate", nas.id], { STATE_DIR: state, ETC_DIR: etc, SYSTEMCTL: stub });
  assert.strictEqual(r.status, 0, r.stderr);
  const m = /sudo servitals-agent join https:\/\/hub\.example ([a-z2-7]{12}):([0-9a-f]{64})/.exec(r.stdout);
  assert.ok(m && m[1] === nas.id && m[2] !== nas.secret, r.stdout);
  assert.match(r.stdout, /old secret keeps working for 24 hours/);

  r = run("servitals-ctl", ["node", "rotate", "--all"], { STATE_DIR: state, ETC_DIR: etc, SYSTEMCTL: stub });
  assert.strictEqual(r.status, 0, r.stderr);
  const creds = fs.readFileSync(path.join(etc, "agent-credentials.env"), "utf8");
  const secret = /^NODE_SECRET=([0-9a-f]{64})$/m.exec(creds)[1];
  assert.notStrictEqual(secret, "11".repeat(32));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(state, "nodes.json"), "utf8")).localnodeid2.secret, secret);
  assert.strictEqual(fs.statSync(path.join(etc, "agent-credentials.env")).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(calls, "utf8"), /^try-restart servitals-agent\.service$/m);
  assert.match(r.stdout, /the hub's own agent was updated/);
  assert.strictEqual((r.stdout.match(/sudo servitals-agent join/g) || []).length, 1, "a join line for the remote node only");
  assert.notStrictEqual(run("servitals-ctl", ["node", "rotate", "aaaaaaaaaaaa"], { STATE_DIR: state, ETC_DIR: etc, SYSTEMCTL: stub }).status, 0);
});

test("review: node rotate never puts a secret on a command line", () => {
  const state = tmp(), etc = tmp();
  fs.writeFileSync(path.join(state, "nodes.json"), JSON.stringify({ localnodeid2: { name: "hub", secret: "11".repeat(32), local: true, created: 1 } }));
  // a commented example first and the key twice: readers take the last line, so every live one changes
  fs.writeFileSync(path.join(etc, "agent-credentials.env"), `# NODE_SECRET=example\nHUB_URL=http://127.0.0.1:20002\nNODE_ID=localnodeid2\nNODE_SECRET=${"11".repeat(32)}\nNODE_SECRET=${"11".repeat(32)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(state, "local-agent.env"), `HUB_URL=http://127.0.0.1:20002\nNODE_ID=localnodeid2\nNODE_SECRET=${"11".repeat(32)}\n`, { mode: 0o600 });
  const spy = argvSpy();
  const r = run("servitals-ctl", ["node", "rotate", "localnodeid2"], { STATE_DIR: state, ETC_DIR: etc, SYSTEMCTL: "true", PATH: spy.PATH });
  assert.strictEqual(r.status, 0, r.stderr);
  const secret = JSON.parse(fs.readFileSync(path.join(state, "nodes.json"), "utf8")).localnodeid2.secret;
  assert.strictEqual(fs.readFileSync(path.join(etc, "agent-credentials.env"), "utf8"),
    `# NODE_SECRET=example\nHUB_URL=http://127.0.0.1:20002\nNODE_ID=localnodeid2\nNODE_SECRET=${secret}\nNODE_SECRET=${secret}\n`);
  for (const f of [path.join(etc, "agent-credentials.env"), path.join(state, "local-agent.env")]) {
    if (f.endsWith("local-agent.env")) assert.strictEqual(fs.readFileSync(f, "utf8"), `HUB_URL=http://127.0.0.1:20002\nNODE_ID=localnodeid2\nNODE_SECRET=${secret}\n`, f);
    assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600, f);
  }
  assert.ok(spy.argv().includes("jq "), "the spy saw jq");
  assert.ok(!spy.argv().includes(secret), spy.argv());
});

test("servitals-ctl rotate session-key: a new key, same owner and mode, the hub restarts, every session ends", async () => {
  const dataDir = tmpUnder("sv-hub-");   // kept across the two hubs
  const hub = await startHub({}, { dataDir });
  const port = hub.port;
  const cookie = cookieFrom(await login(port));
  assert.strictEqual((await request(port, { path: "/__ctl/whoami", headers: { cookie } })).status, 200);
  await hub.stop();
  const key = path.join(dataDir, "secret");
  const before = fs.readFileSync(key, "utf8");
  const calls = path.join(tmp(), "calls");
  const stub = path.join(path.dirname(calls), "systemctl");
  fs.writeFileSync(stub, `#!/bin/sh\necho "$@" >> ${calls}\n`, { mode: 0o755 });
  const r = run("servitals-ctl", ["rotate", "session-key"], { STATE_DIR: dataDir, SYSTEMCTL: stub });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /every session ends/);
  const after = fs.readFileSync(key, "utf8");
  assert.match(after, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(after, before);
  assert.strictEqual(fs.statSync(key).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(calls, "utf8"), /^try-restart servitals\.service$/m);
  const again = await startHub({}, { dataDir, port });
  try {
    assert.strictEqual((await request(port, { path: "/__ctl/whoami", headers: { cookie } })).status, 401, "the old session is gone");
  } finally { await again.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); }
  assert.notStrictEqual(run("servitals-ctl", ["rotate", "nonsense"], { STATE_DIR: dataDir }).status, 0);
});

test("servitals-ctl rotate vapid: the keys and the subscriptions made with them go; the hub restarts and makes new keys", async () => {
  const dataDir = tmpUnder("sv-hub-");
  const hub = await startHub({}, { dataDir });
  const port = hub.port;
  const before = JSON.parse((await request(port, { path: "/__ctl/push", headers: { cookie: cookieFrom(await login(port)) } })).body).publicKey;
  await hub.stop();
  fs.writeFileSync(path.join(dataDir, "push-subscriptions.json"), '{"subscriptions":[]}\n', { mode: 0o600 });
  const calls = path.join(tmp(), "calls");
  const stub = path.join(path.dirname(calls), "systemctl");
  fs.writeFileSync(stub, `#!/bin/sh\necho "$@" >> ${calls}\n`, { mode: 0o755 });
  const r = run("servitals-ctl", ["rotate", "vapid"], { STATE_DIR: dataDir, SYSTEMCTL: stub });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /enable notifications again/);
  assert.ok(!fs.existsSync(path.join(dataDir, "vapid.json")) && !fs.existsSync(path.join(dataDir, "push-subscriptions.json")));
  assert.match(fs.readFileSync(calls, "utf8"), /^try-restart servitals\.service$/m);
  const again = await startHub({}, { dataDir, port });
  try {
    const after = JSON.parse((await request(port, { path: "/__ctl/push", headers: { cookie: cookieFrom(await login(port)) } })).body).publicKey;
    assert.ok(after && after !== before, "new keys");
  } finally { await again.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); }
  assert.notStrictEqual(run("servitals-ctl", ["rotate", "vapid"], { STATE_DIR: dataDir, SYSTEMCTL: stub }).status, 0, "no hub state: an error");
});

// a hub's state and /etc/servitals, as tests make them
// a systemctl that logs its calls and knows whether the hub runs (is-active is not logged);
// `quirk` breaks one thing: "stop-ignored", "stop-fails", "start-fails" or "start-dies"
function fakeSystemctl(calls, quirk) {
  const stopped = `${calls}.stopped`;
  return `#!/bin/sh
case "$1" in is-active) [ ! -e ${stopped} ]; exit ;; esac
echo "$@" >> ${calls}
case "$1 ${quirk}" in
  "stop stop-fails") exit 5 ;;
  "stop stop-ignored") ;;
  "stop "*) touch ${stopped} ;;
  "start start-fails") exit 1 ;;
  "start start-dies") ;;
  "start "*) rm -f ${stopped} ;;
esac
exit 0
`;
}
function systemctlStub(quirk = "") {   // -> { stub, calls }
  const d = tmp(), calls = path.join(d, "calls"), stub = path.join(d, "systemctl");
  fs.writeFileSync(stub, fakeSystemctl(calls, quirk), { mode: 0o755 });
  return { stub, calls };
}
function hubFiles() {
  const state = tmp(), etc = tmp();
  fs.writeFileSync(path.join(state, "nodes.json"), '{"a":1}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(state, "admin.json"), '{"user":"admin"}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(state, "secret"), "ab".repeat(32), { mode: 0o600 });
  fs.mkdirSync(path.join(state, "snapshots"));
  fs.writeFileSync(path.join(state, "snapshots", "a.json"), "{}");
  fs.mkdirSync(path.join(state, "backups"));
  fs.writeFileSync(path.join(state, "backups", "old.tar.gz"), "x");
  fs.writeFileSync(path.join(etc, "hub.env"), "PORT=20002\n");
  fs.mkdirSync(path.join(etc, "conf.d"));
  fs.writeFileSync(path.join(etc, "conf.d", "10-site.json"), '{"settings":{"title":"lab"}}');
  const { stub, calls } = systemctlStub();
  return { state, etc, calls, env: { STATE_DIR: state, ETC_DIR: etc, SYSTEMCTL: stub } };
}
const list = (file) => spawnSync("tar", ["-tzf", file], { encoding: "utf8" });

test("backup: one private tar of the hub's state and /etc/servitals, never over an existing file", () => {
  const h = hubFiles();
  const out = path.join(tmp(), "hub.tar.gz");
  const r = run("servitals-ctl", ["backup", out], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^backup written: .*hub\.tar\.gz/m);
  assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600, "it holds the admin hash and node secrets");
  const names = list(out).stdout.split("\n").map((n) => n.replace(/^\.\//, "")).filter(Boolean);
  for (const n of ["manifest.json", "state/nodes.json", "state/admin.json", "state/secret", "state/snapshots/a.json", "etc/hub.env", "etc/conf.d/10-site.json"]) {
    assert.ok(names.includes(n), n);
  }
  assert.ok(!names.some((n) => n.startsWith("state/backups")), "not the backups themselves");
  const manifest = JSON.parse(spawnSync("tar", ["-xzOf", out, "./manifest.json"], { encoding: "utf8" }).stdout);
  assert.strictEqual(manifest.format, 1);
  assert.strictEqual(manifest.version, fs.readFileSync(path.join(__dirname, "..", "VERSION"), "utf8").trim());
  assert.notStrictEqual(run("servitals-ctl", ["backup", out], h.env).status, 0, "an existing file is never replaced");
});

test("restore: stops the hub, keeps a copy of the current state, puts the backup back, starts the hub", () => {
  const h = hubFiles();
  const out = path.join(tmp(), "hub.tar.gz");
  assert.strictEqual(run("servitals-ctl", ["backup", out], h.env).status, 0);
  fs.writeFileSync(path.join(h.state, "nodes.json"), '{"changed":true}\n');
  fs.writeFileSync(path.join(h.etc, "conf.d", "10-site.json"), '{"changed":true}');
  let r = run("servitals-ctl", ["restore", out], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /null byte/, "reading the gzip header warns about nothing");
  assert.strictEqual(fs.readFileSync(path.join(h.state, "nodes.json"), "utf8"), '{"a":1}\n');
  assert.strictEqual(fs.statSync(path.join(h.state, "nodes.json")).mode & 0o777, 0o600);
  assert.ok(fs.existsSync(path.join(h.state, "backups", "old.tar.gz")), "earlier backups stay");
  const kept = /the state before the restore is in (\S+)/.exec(r.stdout)[1];
  assert.strictEqual(fs.readFileSync(path.join(kept, "nodes.json"), "utf8"), '{"changed":true}\n');
  assert.strictEqual(fs.readFileSync(path.join(h.etc, "conf.d", "10-site.json"), "utf8"), '{"changed":true}', "/etc only with --etc");
  assert.deepStrictEqual(fs.readFileSync(h.calls, "utf8").trim().split("\n"), ["stop servitals.service", "start servitals.service"]);
  fs.rmSync(path.join(h.etc, "hub.env"));
  r = run("servitals-ctl", ["restore", "--etc", out], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(h.etc, "conf.d", "10-site.json"), "utf8"), '{"settings":{"title":"lab"}}');
  assert.strictEqual(fs.readFileSync(path.join(h.etc, "hub.env"), "utf8"), "PORT=20002\n");
  assert.strictEqual(fs.statSync(path.join(h.etc, "hub.env")).mode & 0o777, 0o600, "hub.env holds the password hash");
});

test("an encrypted backup needs its passphrase; a wrong one or a newer version changes nothing", () => {
  const h = hubFiles();
  const out = path.join(tmp(), "hub.tar.gz.enc");
  let r = run("servitals-ctl", ["backup", "--encrypt", out], { ...h.env, SERVITALS_BACKUP_PASSPHRASE: "correct horse" });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(out).subarray(0, 6).toString(), "SVBK1\n", "AES-256-GCM, authenticated");
  assert.notStrictEqual(list(out).status, 0, "not readable without the passphrase");
  fs.writeFileSync(path.join(h.state, "nodes.json"), '{"changed":true}\n');
  r = run("servitals-ctl", ["restore", out], { ...h.env, SERVITALS_BACKUP_PASSPHRASE: "wrong" });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /wrong passphrase or a damaged file/);
  assert.strictEqual(fs.readFileSync(path.join(h.state, "nodes.json"), "utf8"), '{"changed":true}\n');
  assert.ok(!fs.existsSync(h.calls), "the hub was not stopped");
  r = run("servitals-ctl", ["restore", out], { ...h.env, SERVITALS_BACKUP_PASSPHRASE: "correct horse" });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(h.state, "nodes.json"), "utf8"), '{"a":1}\n');

  // a backup from a newer servitals
  const staged = tmp();
  fs.writeFileSync(path.join(staged, "manifest.json"), JSON.stringify({ format: 1, version: "99.0.0" }));
  fs.mkdirSync(path.join(staged, "state"));
  const newer = path.join(tmp(), "newer.tar.gz");
  spawnSync("tar", ["-C", staged, "-czf", newer, "."]);
  r = run("servitals-ctl", ["restore", newer], h.env);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /made by servitals 99\.0\.0, newer than this one/);
});

test("an encrypted backup that was changed is refused before anything is restored; an older (CBC) one still restores", () => {
  const h = hubFiles();
  const out = path.join(tmp(), "hub.enc");
  const env = { ...h.env, SERVITALS_BACKUP_PASSPHRASE: "correct horse" };
  assert.strictEqual(run("servitals-ctl", ["backup", "--encrypt", out], env).status, 0);
  const b = fs.readFileSync(out);
  b[b.length - 40] ^= 1;   // one bit of the ciphertext
  const bad = path.join(tmp(), "bad.enc");
  fs.writeFileSync(bad, b);
  fs.writeFileSync(path.join(h.state, "nodes.json"), '{"changed":true}\n');
  let r = run("servitals-ctl", ["restore", bad], env);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /wrong passphrase or a damaged file/);
  assert.strictEqual(fs.readFileSync(path.join(h.state, "nodes.json"), "utf8"), '{"changed":true}\n');
  assert.ok(!fs.existsSync(h.calls), "the hub was not stopped");
  // a backup made before 1.0: openssl's AES-256-CBC
  const plain = path.join(tmp(), "plain.tar.gz");
  assert.strictEqual(run("servitals-ctl", ["backup", plain], h.env).status, 0);
  const old = path.join(tmp(), "old.enc");
  spawnSync("openssl", ["enc", "-aes-256-cbc", "-pbkdf2", "-iter", "600000", "-salt", "-pass", "pass:correct horse", "-in", plain, "-out", old]);
  r = run("servitals-ctl", ["restore", old], env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /older encrypted backup.*not authenticated/);
});

test("a backup that fails leaves no file behind; without a terminal or a passphrase in the environment, it says so", () => {
  const h = hubFiles();
  const bin = tmp();
  fs.writeFileSync(path.join(bin, "tar"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  const out = path.join(tmp(), "hub.tar.gz"), enc = path.join(tmp(), "hub.enc");
  let r = run("servitals-ctl", ["backup", out], { ...h.env, PATH: `${bin}:${process.env.PATH}` });
  assert.notStrictEqual(r.status, 0);
  assert.ok(!fs.existsSync(out), "no half-written backup");
  r = run("servitals-ctl", ["backup", "--encrypt", enc], { ...h.env, PATH: `${bin}:${process.env.PATH}`, SERVITALS_BACKUP_PASSPHRASE: "p" });
  assert.notStrictEqual(r.status, 0);
  assert.ok(!fs.existsSync(enc), "no half-written encrypted backup");
  r = spawnSync("setsid", ["bash", path.join(BIN, "servitals-ctl"), "backup", "--encrypt", enc], { env: { PATH: process.env.PATH, ...h.env }, encoding: "utf8", timeout: 30000 });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /set SERVITALS_BACKUP_PASSPHRASE, or run this in a terminal/);
  assert.doesNotMatch(r.stderr, /No such device|cannot open/i, "no shell error");
});

test("backup --auto keeps the 7 newest in the state dir; backup enable and disable switch the daily timer", () => {
  const h = hubFiles();
  fs.rmSync(path.join(h.state, "backups"), { recursive: true });
  for (let i = 0; i < 9; i++) assert.strictEqual(run("servitals-ctl", ["backup", "--auto"], h.env).status, 0);
  const kept = fs.readdirSync(path.join(h.state, "backups"));
  assert.strictEqual(kept.length, 7);
  assert.ok(kept.every((n) => /^servitals-\d{8}-\d{6}-\d+\.tar\.gz$/.test(n)), kept.join(" "));
  assert.strictEqual(fs.statSync(path.join(h.state, "backups")).mode & 0o777, 0o700);
  let r = run("servitals-ctl", ["backup", "enable"], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /daily backups on: 7 kept in .*backups/);
  r = run("servitals-ctl", ["backup", "disable"], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(fs.readFileSync(h.calls, "utf8").trim().split("\n"),
    ["enable --now servitals-backup.timer", "disable --now servitals-backup.timer"]);
});

test("review: daily backups follow no link the hub's user planted at backups (root would chmod or write its target)", () => {
  const h = hubFiles();
  const away = tmp();
  fs.chmodSync(away, 0o755);
  fs.rmSync(path.join(h.state, "backups"), { recursive: true });
  fs.symlinkSync(away, path.join(h.state, "backups"));
  for (const args of [["backup", "--auto"], ["backup", "enable"], ["backup", "prepare"]]) {
    const r = run("servitals-ctl", args, h.env);
    assert.notStrictEqual(r.status, 0, args.join(" "));
    assert.match(r.stderr, /backups is a symbolic link/, args.join(" "));
  }
  assert.strictEqual(fs.statSync(away).mode & 0o777, 0o755, "the link's target keeps its mode");
  assert.deepStrictEqual(fs.readdirSync(away), [], "nothing written there");
  assert.ok(!fs.existsSync(h.calls), "the timer was not switched on");
  fs.unlinkSync(path.join(h.state, "backups"));
  fs.writeFileSync(path.join(h.state, "backups"), "");
  assert.match(run("servitals-ctl", ["backup", "--auto"], h.env).stderr, /backups is not a directory/);
  fs.unlinkSync(path.join(h.state, "backups"));
  const r = run("servitals-ctl", ["backup", "prepare"], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.statSync(path.join(h.state, "backups")).mode & 0o777, 0o700, "made when missing");
});

test("review: a backup reads nothing outside the state directory, whatever the hub's user names its files", () => {
  const h = hubFiles();
  // root reads what the hub's user cannot: a canary outside, reachable through a link
  const canary = tmp();
  fs.mkdirSync(path.join(canary, "etc"));
  fs.writeFileSync(path.join(canary, "etc", "shadow"), "CANARY-OUTSIDE\n");
  fs.symlinkSync(canary, path.join(h.state, "lnk"));
  // a name with a newline: read by lines it was "./a" and "lnk/etc/shadow"
  fs.mkdirSync(path.join(h.state, "a\nlnk", "etc"), { recursive: true });
  fs.writeFileSync(path.join(h.state, "a\nlnk", "etc", "shadow"), "decoy\n");
  fs.mkdirSync(path.join(h.state, "sub dir"));
  fs.writeFileSync(path.join(h.state, "sub dir", "a b.json"), "{\"spaces\":1}\n");
  fs.writeFileSync(path.join(h.state, "sub dir", "café.json"), "{}\n");
  const out = path.join(tmp(), "hub.tar.gz");
  const r = run("servitals-ctl", ["backup", out], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  const all = spawnSync("tar", ["-xzOf", out], { encoding: "utf8" }).stdout;
  assert.ok(!all.includes("CANARY-OUTSIDE"), "nothing outside the state directory is in the backup");
  assert.match(r.stderr, /skipped .*control characters/);
  assert.ok(!all.includes("decoy"), "nor a name with control characters");
  const names = list(out).stdout.split("\n");
  assert.ok(!names.some((n) => n.includes("lnk")), names.join("|"));
  // and the rest goes back as it was
  fs.rmSync(path.join(h.state, "sub dir"), { recursive: true });
  // the C locale (the daily unit's) lists the UTF-8 name as \303\251: not a control character
  const back = run("servitals-ctl", ["restore", out], { ...h.env, LC_ALL: "C" });
  assert.strictEqual(back.status, 0, back.stderr);
  assert.strictEqual(fs.readFileSync(path.join(h.state, "sub dir", "a b.json"), "utf8"), "{\"spaces\":1}\n");
  assert.ok(fs.existsSync(path.join(h.state, "sub dir", "café.json")));
  assert.strictEqual(fs.readFileSync(path.join(h.state, "nodes.json"), "utf8"), '{"a":1}\n');
  assert.strictEqual(fs.readFileSync(path.join(canary, "etc", "shadow"), "utf8"), "CANARY-OUTSIDE\n");
});

test("review: restore refuses a backup holding a name with control characters", () => {
  const h = hubFiles();
  const r = run("servitals-ctl", ["restore", craftedBackup([["state/a\nb", null]])], h.env);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.match(r.stderr, /refused: .*control characters/);
  assert.ok(!fs.existsSync(h.calls), "the hub was not stopped");
});

// a backup archive made by hand from a list of [path, content | {link}] entries
function craftedBackup(entries, manifest = { format: 1, version: "0.0.1" }) {
  const d = tmp();
  fs.writeFileSync(path.join(d, "manifest.json"), JSON.stringify(manifest));
  fs.mkdirSync(path.join(d, "state"));
  for (const [p, v] of entries) {
    fs.mkdirSync(path.dirname(path.join(d, p)), { recursive: true });
    if (v && v.link) fs.symlinkSync(v.link, path.join(d, p)); else fs.writeFileSync(path.join(d, p), typeof v === "string" ? v : "x");
    if (v && v.mode) fs.chmodSync(path.join(d, p), v.mode);
  }
  const out = path.join(tmp(), "crafted.tar.gz");
  spawnSync("tar", ["-C", d, "-czf", out, "."]);
  return out;
}

test("review: restore refuses links and special files in a backup, and changes nothing", () => {
  const h = hubFiles();
  for (const bad of [[["state/nodes.json", { link: "/etc/shadow" }]], [["state/x", { mode: 0o4755 }]]]) {
    const r = run("servitals-ctl", ["restore", craftedBackup(bad)], h.env);
    assert.strictEqual(r.status, 1, JSON.stringify(bad));
    assert.match(r.stderr, /refused: .* is not a plain file or directory|refused: .* has special permission bits/);
    assert.strictEqual(fs.readFileSync(path.join(h.state, "nodes.json"), "utf8"), '{"a":1}\n');
    assert.ok(!fs.existsSync(h.calls), "the hub was not stopped");
  }
  // servitals-ctl never follows a link where nodes.json should be
  const s = tmp();
  fs.symlinkSync(path.join(s, "elsewhere"), path.join(s, "nodes.json"));
  const r = run("servitals-ctl", ["node", "list"], { STATE_DIR: s });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /nodes\.json is a symbolic link/);
});

test("review: restore keeps the state dir's own mode, never touches backups, and says so when the hub does not start", () => {
  const h = hubFiles();
  fs.chmodSync(h.state, 0o750);
  const out = path.join(tmp(), "hub.tar.gz");
  assert.strictEqual(run("servitals-ctl", ["backup", out], h.env).status, 0);
  let r = run("servitals-ctl", ["restore", out], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.statSync(h.state).mode & 0o777, 0o750);
  assert.strictEqual(fs.readFileSync(path.join(h.state, "backups", "old.tar.gz"), "utf8"), "x");
  r = run("servitals-ctl", ["restore", out], { ...h.env, SYSTEMCTL: systemctlStub("start-fails").stub });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /the hub did not start again/);
  assert.notStrictEqual(run("servitals-ctl", ["restore", out], { ...h.env, STATE_DIR: path.join(tmp(), "missing") }).status, 0);
});

test("review: after a restore the hub's own agent gets the restored credentials", () => {
  const h = hubFiles();
  fs.writeFileSync(path.join(h.state, "local-agent.env"), `HUB_URL=http://127.0.0.1:20002\nNODE_ID=restoredid23\nNODE_SECRET=${"cd".repeat(32)}\n`);
  const out = path.join(tmp(), "hub.tar.gz");
  assert.strictEqual(run("servitals-ctl", ["backup", out], h.env).status, 0);
  fs.writeFileSync(path.join(h.etc, "agent-credentials.env"), `HUB_URL=http://127.0.0.1:20002\nNODE_ID=freshnodeid2\nNODE_SECRET=${"ef".repeat(32)}\n`, { mode: 0o600 });
  const spy = argvSpy();
  const r = run("servitals-ctl", ["restore", out], { ...h.env, PATH: spy.PATH });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!spy.argv().includes("cd".repeat(32)), "the secret is on no command line");
  const creds = fs.readFileSync(path.join(h.etc, "agent-credentials.env"), "utf8");
  assert.match(creds, /^NODE_ID=restoredid23$/m);
  assert.match(creds, new RegExp(`^NODE_SECRET=${"cd".repeat(32)}$`, "m"));
  assert.strictEqual(fs.statSync(path.join(h.etc, "agent-credentials.env")).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(h.calls, "utf8"), /^try-restart servitals-agent\.service$/m);
});

test("review: a restore leaves alone an agent that reports to another hub", () => {
  const h = hubFiles();
  fs.writeFileSync(path.join(h.state, "local-agent.env"), `HUB_URL=http://127.0.0.1:20002\nNODE_ID=restoredid23\nNODE_SECRET=${"cd".repeat(32)}\n`);
  const out = path.join(tmp(), "hub.tar.gz");
  assert.strictEqual(run("servitals-ctl", ["backup", out], h.env).status, 0);
  const other = `HUB_URL=https://hub.example.net\nNODE_ID=othernodeid2\nNODE_SECRET=${"ef".repeat(32)}\n`;
  fs.writeFileSync(path.join(h.etc, "agent-credentials.env"), other, { mode: 0o600 });
  const r = run("servitals-ctl", ["restore", out], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(h.etc, "agent-credentials.env"), "utf8"), other);
  assert.doesNotMatch(fs.readFileSync(h.calls, "utf8"), /servitals-agent/);
  // one that names this hub by its public address still follows: its node was the local one
  fs.writeFileSync(path.join(h.state, "nodes.json"), '{"freshnodeid2":{"name":"here","local":true}}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(h.etc, "agent-credentials.env"), `HUB_URL=https://hub.example.net\nNODE_ID=freshnodeid2\nNODE_SECRET=${"ef".repeat(32)}\n`, { mode: 0o600 });
  assert.strictEqual(run("servitals-ctl", ["restore", out], h.env).status, 0);
  assert.match(fs.readFileSync(path.join(h.etc, "agent-credentials.env"), "utf8"), /^NODE_ID=restoredid23$/m);
});

test("review: restore --etc puts conf.d where the restored hub.env says (CONFD_DIR), not the current one", () => {
  const h = hubFiles();
  const a = path.join(h.etc, "conf-a"), b = path.join(h.etc, "conf-b");
  fs.mkdirSync(a); fs.mkdirSync(b);
  fs.writeFileSync(path.join(a, "10-a.json"), '{"settings":{"title":"a"}}');
  fs.writeFileSync(path.join(h.etc, "hub.env"), `PORT=20002\nCONFD_DIR=${a}\n`);
  const out = path.join(tmp(), "hub.tar.gz");
  assert.strictEqual(run("servitals-ctl", ["backup", out], h.env).status, 0);
  fs.writeFileSync(path.join(h.etc, "hub.env"), `PORT=20002\nCONFD_DIR=${b}\n`);
  fs.writeFileSync(path.join(b, "20-b.json"), '{"settings":{"title":"b"}}');
  fs.rmSync(path.join(a, "10-a.json"));
  const r = run("servitals-ctl", ["restore", "--etc", out], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(fs.readdirSync(a), ["10-a.json"], "the backup's conf.d, where its hub.env reads it");
  assert.deepStrictEqual(fs.readdirSync(b), ["20-b.json"], "the other directory is not replaced");
});

test("review: daily backups skip the hub's temp files and never prune an admin's own files", () => {
  const h = hubFiles();
  fs.writeFileSync(path.join(h.state, "replay.json.123.tmp"), "half");
  fs.writeFileSync(path.join(h.state, "snapshots", "a.json.9.tmp"), "half");
  fs.writeFileSync(path.join(h.state, "backups", "servitals-mine-keep.tar.gz"), "mine");
  for (let i = 0; i < 8; i++) assert.strictEqual(run("servitals-ctl", ["backup", "--auto"], h.env).status, 0);
  assert.ok(fs.existsSync(path.join(h.state, "backups", "servitals-mine-keep.tar.gz")));
  const newest = fs.readdirSync(path.join(h.state, "backups")).filter((n) => /^servitals-\d/.test(n)).sort().pop();
  const names = list(path.join(h.state, "backups", newest)).stdout;
  assert.doesNotMatch(names, /\.tmp/);
});

const HERE = require("../hub/lib/version").VERSION;
const bump = (v) => v.replace(/(\d+)$/, (n) => String(Number(n) + 1));   // 0.1.0 -> 0.1.1

test("restore: a pre-release of this version is older, a pre-release of the next one is newer", () => {
  const h = hubFiles();
  for (const [version, ok] of [[`${HERE}-rc1`, true], [`${HERE}-beta2`, true], [HERE, true],
    [`${bump(HERE)}-rc1`, false], [bump(HERE), false], ["0.0.9", true], ["0.0.10", true]]) {
    const r = run("servitals-ctl", ["restore", craftedBackup([["state/nodes.json"]], { format: 1, version })], h.env);
    assert.strictEqual(r.status, ok ? 0 : 1, `${version}: ${r.stderr}`);
    if (!ok) assert.match(r.stderr, /newer than this one/, version);
  }
});

test("restore --etc replaces conf.d (a file added since the backup goes) and keeps the old /etc files", () => {
  const h = hubFiles();
  const out = path.join(tmp(), "hub.tar.gz");
  assert.strictEqual(run("servitals-ctl", ["backup", out], h.env).status, 0);
  fs.writeFileSync(path.join(h.etc, "conf.d", "99-later.json"), "{}");
  fs.writeFileSync(path.join(h.etc, "hub.env"), "PORT=1\n", { mode: 0o640 });
  fs.chmodSync(path.join(h.etc, "hub.env"), 0o640);   // as the package leaves it
  const r = run("servitals-ctl", ["restore", "--etc", out], h.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.statSync(path.join(h.etc, "hub.env")).mode & 0o777, 0o640, "the current file's mode stays");
  assert.deepStrictEqual(fs.readdirSync(path.join(h.etc, "conf.d")), ["10-site.json"]);
  const kept = /the state before the restore is in (\S+)/.exec(r.stdout)[1];
  assert.strictEqual(fs.readFileSync(path.join(kept, "etc", "conf.d", "99-later.json"), "utf8"), "{}");
  assert.strictEqual(fs.readFileSync(path.join(kept, "etc", "hub.env"), "utf8"), "PORT=1\n");
  assert.match(r.stdout, new RegExp(`^and the files of ${h.etc} before it in ${kept}/etc$`, "m"));
});

test("restore checks that systemd really stopped and started the hub; a Docker install stops it itself", () => {
  const h = hubFiles();
  const out = path.join(tmp(), "hub.tar.gz");
  assert.strictEqual(run("servitals-ctl", ["backup", out], h.env).status, 0);
  fs.writeFileSync(path.join(h.state, "nodes.json"), '{"changed":true}\n');
  const unchanged = () => assert.strictEqual(fs.readFileSync(path.join(h.state, "nodes.json"), "utf8"), '{"changed":true}\n');
  const quirky = (quirk) => ({ ...h.env, SYSTEMCTL: systemctlStub(quirk).stub });
  let r = run("servitals-ctl", ["restore", out], quirky("stop-ignored"));
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /still running after systemctl stop; nothing changed/);
  unchanged();
  r = run("servitals-ctl", ["restore", out], quirky("stop-fails"));
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /could not stop servitals\.service; nothing changed/);
  assert.match(r.stderr, /docker compose stop gateway/);
  assert.match(r.stderr, /restore --stopped/);
  unchanged();
  r = run("servitals-ctl", ["restore", out], quirky("start-dies"));
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /the hub did not start again/);
  // Docker: the admin stopped the gateway; nothing is stopped or started here
  fs.writeFileSync(path.join(h.state, "nodes.json"), '{"changed":true}\n');
  r = run("servitals-ctl", ["restore", "--stopped", out], { ...h.env, SYSTEMCTL: "false" });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(h.state, "nodes.json"), "utf8"), '{"a":1}\n');
  assert.match(r.stdout, /start the hub again: docker compose start gateway/);
});

test("restore keeps only the 3 newest safety copies of the state", () => {
  const h = hubFiles();
  const out = path.join(tmp(), "hub.tar.gz");
  assert.strictEqual(run("servitals-ctl", ["backup", out], h.env).status, 0);
  const mine = `${h.state}.before-restore-mine`;
  fs.mkdirSync(mine);   // not one restore made: never removed
  const copies = () => fs.readdirSync(path.dirname(h.state))
    .filter((n) => n.startsWith(`${path.basename(h.state)}.before-restore-2`)).sort();
  const seen = [];
  for (let i = 0; i < 4; i++) {
    const r = run("servitals-ctl", ["restore", out], h.env);
    assert.strictEqual(r.status, 0, r.stderr);
    seen.push(path.basename(/the state before the restore is in (\S+)/.exec(r.stdout)[1]));
  }
  assert.deepStrictEqual(copies(), seen.slice(-3).sort());
  assert.ok(fs.existsSync(mine));
});

test("node rotate says what happened to the hub's own agent, and runs the node store once per server", () => {
  const state = tmp(), etc = tmp();
  fs.writeFileSync(path.join(etc, "hub.env"), "PUBLIC_URL=https://hub.example\n");
  fs.writeFileSync(path.join(state, "nodes.json"), JSON.stringify({
    localnodeid2: { name: "hub", secret: "11".repeat(32), local: true, created: 1 },
    remotenode22: { name: "nas", secret: "22".repeat(32), created: 2 },
    remotenode33: { name: "pi", secret: "33".repeat(32), created: 3 },
  }));
  // the agent here reports to another node: nothing to update in place
  fs.writeFileSync(path.join(etc, "agent-credentials.env"), `NODE_ID=othernodeid2\nNODE_SECRET=${"44".repeat(32)}\n`, { mode: 0o600 });
  const spy = argvSpy(["node"]), { stub, calls } = systemctlStub();
  const r = run("servitals-ctl", ["node", "rotate", "--all"], { STATE_DIR: state, ETC_DIR: etc, SYSTEMCTL: stub, PATH: spy.PATH });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /was updated/);
  assert.match(r.stdout, /rotated "hub" \(localnodeid2\): its agent's credentials name another node; on this host run:\n  sudo servitals-agent join https:\/\/hub\.example localnodeid2:[0-9a-f]{64}/);
  assert.strictEqual((r.stdout.match(/sudo servitals-agent join/g) || []).length, 3);
  assert.ok(!fs.existsSync(calls), "no agent restart: nothing changed for it");
  assert.deepStrictEqual(spy.argv().trim().split("\n").map((l) => l.split(" ")[3]), ["list", "rotate", "rotate", "rotate"]);
});

test("config check reads CONFD_DIR from hub.env", () => {
  const etc = tmp(), dir = path.join(etc, "elsewhere");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "10-x.json"), "{ nope");
  fs.writeFileSync(path.join(etc, "hub.env"), `PORT=20002\nCONFD_DIR='${dir}'\n`);
  const r = run("servitals-ctl", ["config", "check"], { ETC_DIR: etc });
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^error +10-x\.json/m);
});

test("review: --stopped refuses a hub that runs; a failed /etc step still starts the hub and says so", () => {
  const h = hubFiles();
  const out = path.join(tmp(), "hub.tar.gz");
  assert.strictEqual(run("servitals-ctl", ["backup", out], h.env).status, 0);
  fs.writeFileSync(path.join(h.state, "nodes.json"), '{"changed":true}\n');
  let r = run("servitals-ctl", ["restore", "--stopped", out], h.env);   // the stub's hub runs
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /servitals\.service is running; --stopped is for a hub stopped by hand/);
  assert.strictEqual(fs.readFileSync(path.join(h.state, "nodes.json"), "utf8"), '{"changed":true}\n');
  fs.chmodSync(h.etc, 0o555);   // conf.d cannot be moved aside
  try {
    r = run("servitals-ctl", ["restore", "--etc", out], h.env);
  } finally { fs.chmodSync(h.etc, 0o755); }
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /restored the state from .*, but not all of \/etc\/servitals/);
  assert.deepStrictEqual(fs.readFileSync(h.calls, "utf8").trim().split("\n"), ["stop servitals.service", "start servitals.service"]);
  assert.strictEqual(fs.readFileSync(path.join(h.state, "nodes.json"), "utf8"), '{"a":1}\n');
});
