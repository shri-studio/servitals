// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startHub, login, cookieFrom, request } = require("./helpers/hub");

const { WWW } = require("./helpers/page");
const { VERSION } = require("../hub/lib/version");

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

test("a page file that is a symlink counts toward the build id", () => {
  const { buildId } = require("../hub/lib/build");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sv-www-"));
  const shared = path.join(dir, "shared.css");
  fs.mkdirSync(path.join(dir, "www"));
  fs.writeFileSync(path.join(dir, "www", "index.html"), "<head></head>");
  fs.writeFileSync(shared, "a{}");
  fs.symlinkSync(shared, path.join(dir, "www", "x.css"));
  const before = buildId(path.join(dir, "www"));
  fs.writeFileSync(shared, "b{}");
  assert.notStrictEqual(buildId(path.join(dir, "www")), before);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the build id goes right after <head>, whatever the charset line looks like", () => {
  const { buildTransform } = require("../hub/lib/build");
  const out = buildTransform("0123456789")["/index.html"]('<!doctype html><html><head lang="en"><meta charset=utf-8 /><script src="boot.js"></script></head>');
  assert.match(out, /<head lang="en">\n<meta name="servitals-build" content="0123456789">/);
});

test("the rewritten page answers 304 to the etag it sent", async () => {
  const hub = await startHub({ UPSTREAM: "" });
  try {
    const cookie = cookieFrom(await login(hub.port));
    const first = await request(hub.port, { path: "/", headers: { cookie } });
    assert.ok(first.headers.etag);
    const again = await request(hub.port, { path: "/", headers: { cookie, "if-none-match": first.headers.etag } });
    assert.strictEqual(again.status, 304);
  } finally { await hub.stop(); }
});
