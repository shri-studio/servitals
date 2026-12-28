// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
// Start a real gateway (hub/server.js) as a child process for tests.
const { spawn } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SERVER = path.join(__dirname, "..", "..", "hub", "server.js");
const DEFAULT_PASS = "correct horse battery";

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function startUpstream() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("upstream-ok " + req.url);
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}

function request(port, { method = "GET", path: p = "/", headers = {}, body, timeout } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (timeout) req.setTimeout(timeout, () => req.destroy(new Error("timeout")));
    if (body) req.write(body);
    req.end();
  });
}

async function waitForHealth(port, logs, exited = () => false) {
  for (let i = 0; i < 100 && !exited(); i++) {
    try {
      // bounded: a squatter on the port may accept and never answer
      const r = await request(port, { path: "/__auth/health", timeout: 1000 });
      // the gateway's own answer: a fake upstream on this port would answer 200 too
      if (r.status === 200 && r.body === "ok") return;
    } catch (_) { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("gateway did not become healthy:\n" + logs());
}

function baseEnv(port, dataDir, upstreamPort) {
  return {
    PATH: process.env.PATH,
    PORT: String(port),
    DATA_DIR: dataDir,
    UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    AUTH_USER: "admin",
    AUTH_PASS: DEFAULT_PASS,
    LOG_LEVEL: "debug",
    CONFD_DIR: "/nonexistent/servitals-test/conf.d",   // never this host's /etc/servitals/conf.d
  };
}

async function startHub(env = {}, { dataDir: keepDir, port: fixedPort } = {}) {
  // the upstream first: a port freePort() just released can go to the next listen(0)
  const upstream = await startUpstream();
  const dataDir = keepDir || fs.mkdtempSync(path.join(os.tmpdir(), "sv-hub-"));
  // another process can still take the port between freePort() and the hub's listen:
  // the hub then exits with EADDRINUSE, and it gets another port
  const launch = async () => {
    const port = fixedPort || await freePort();
    const child = spawn(process.execPath, [SERVER], {
      env: { ...baseEnv(port, dataDir, upstream.address().port), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const run = { port, child, output: "", closed: false };
    child.stdout.on("data", (d) => { run.output += d; });
    child.stderr.on("data", (d) => { run.output += d; });
    child.on("close", () => { run.closed = true; });   // after its output, unlike "exit"
    return run;
  };
  let run;
  for (let attempt = 1; ; attempt++) {
    run = await launch();
    try {
      await waitForHealth(run.port, () => run.output, () => run.closed);
      break;
    } catch (e) {
      run.child.kill("SIGKILL");
      if (!fixedPort && attempt < 5 && /EADDRINUSE/.test(run.output)) continue;
      upstream.close();
      if (!keepDir) fs.rmSync(dataDir, { recursive: true, force: true });
      throw e;
    }
  }
  const { port, child } = run;
  const logs = () => run.output;
  // the log so far, once it matches re (the hub's stdout pipe can lag its HTTP answer)
  const waitLog = async (re, ms = 2000) => {
    for (const end = Date.now() + ms; !re.test(run.output) && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
    return run.output;
  };
  return {
    port,
    dataDir,
    logs,
    waitLog,
    async stop() {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }
      upstream.close();
      if (!keepDir) fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// Run a gateway that is expected to exit on its own (bad configuration).
async function runHubUntilExit(env = {}, timeoutMs = 5000) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sv-hub-"));
  const child = spawn(process.execPath, [SERVER], {
    env: { ...baseEnv(port, dataDir, 9), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const code = await new Promise((resolve) => {
    const t = setTimeout(() => { child.kill("SIGKILL"); resolve("timeout"); }, timeoutMs);
    child.once("exit", (c) => { clearTimeout(t); resolve(c); });
  });
  fs.rmSync(dataDir, { recursive: true, force: true });
  return { code, logs: output };
}

function formBody(fields) {
  return new URLSearchParams(fields).toString();
}

async function login(port, { user = "admin", pass = DEFAULT_PASS, headers = {}, origin, form = {} } = {}) {
  const body = formBody({ username: user, password: pass, ...form });
  const h = {
    "content-type": "application/x-www-form-urlencoded",
    "content-length": Buffer.byteLength(body),
    ...headers,
  };
  if (origin !== null) h.origin = origin || `http://127.0.0.1:${port}`;
  return request(port, { method: "POST", path: "/__auth/login", headers: h, body });
}

function cookieFrom(res) {
  const set = res.headers["set-cookie"] || [];
  for (const c of set) {
    const m = /^sv_session=([^;]*)/.exec(c);
    if (m && m[1]) return `sv_session=${m[1]}`;
  }
  return null;
}

// POST to a /__ctl route as the logged-in browser would (session + same Origin)
function ctlPost(port, cookie, p, body) {
  const headers = { cookie, origin: `http://127.0.0.1:${port}` };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    headers["content-length"] = Buffer.byteLength(body);
  }
  return request(port, { method: "POST", path: p, headers, body });
}

// the audit log's entries, oldest first
const audits = (dataDir) => fs.readFileSync(path.join(dataDir, "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

module.exports = { audits, startHub, runHubUntilExit, request, login, cookieFrom, formBody, DEFAULT_PASS, ctlPost };
