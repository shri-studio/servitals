// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startHub, login, cookieFrom, request } = require("./helpers/hub");

const WWW = path.join(__dirname, "..", "www");
const VERSION = fs.readFileSync(path.join(__dirname, "..", "VERSION"), "utf8").trim();

async function pageOf(env) {
  const hub = await startHub({ UPSTREAM: "", ...env });
  try {
    const cookie = cookieFrom(await login(hub.port));
    const page = (await request(hub.port, { path: "/", headers: { cookie } })).body;
    const sw = (await request(hub.port, { path: "/sw.js", headers: { cookie } })).body;
    return { page, sw };
  } finally { await hub.stop(); }
}

test("the page names every file it loads with this build's id, and the worker's cache carries it", async () => {
  const { page, sw } = await pageOf({});
  const id = (/<meta name="servitals-build" content="([0-9a-f]{10})">/.exec(page) || [])[1];
  assert.ok(id, "the page carries the build id");
  for (const f of ["boot.js", "app.css", "js/i18n.js", "js/app.js"]) assert.ok(page.includes(`"${f}?v=${id}"`), f);
  assert.ok(sw.includes(`const VERSION = "${VERSION}+${id}";`), "the worker's cache name changes with the build");
});

test("a changed page file is a new build id", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sv-www-"));
  fs.cpSync(WWW, dir, { recursive: true });
  const idOf = async () => /content="([0-9a-f]{10})"/.exec((await pageOf({ WWW_DIR: dir })).page)[1];
  const before = await idOf();
  fs.appendFileSync(path.join(dir, "js", "settings.js"), "\n// changed\n");
  assert.notStrictEqual(await idOf(), before);
  fs.rmSync(dir, { recursive: true, force: true });
});
