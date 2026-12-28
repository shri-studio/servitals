// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/*
 * nodes.json: { "<node id>": { name, secret, local, created, tags?, revoked?, oldSecret?, oldUntil? } },
 * mode 0600. oldSecret is the secret before a rotate, accepted until oldUntil (ms), then removed.
 * Re-read when its mtime changes, so servitals-ctl can edit it without a
 * restart. A file that does not parse keeps the last good copy in memory.
 */
const crypto = require("crypto");
const fs = require("fs");
const { writeFileAtomic } = require("./fsutil");

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const NODE_ID = /^[a-z2-7]{12}$/;
// printable: no control characters (C0, DEL, C1), no bidi marks or overrides (a name
// that reads backwards) and no zero-width spaces (two names that look alike). The
// zero-width joiners U+200C and U+200D stay: emoji such as 👩‍💻 and some scripts need them.
const NAME = /^[^\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]{1,64}$/;
const TAG = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const newNodeId = () => [...crypto.randomBytes(12)].map((b) => B32[b & 31]).join("");

// a node's old secret (from rotate) still in its 24-hour window; dropping it
const oldOpen = (n) => !!n.oldSecret && Number(n.oldUntil) > Date.now();
const dropOld = (n) => { delete n.oldSecret; delete n.oldUntil; };
// drop each old secret whose window is over; true when one was dropped
function pruneOld(all) {
  let dropped = false;
  for (const n of Object.values(all)) {
    if (!n || typeof n !== "object" || !("oldSecret" in n || "oldUntil" in n) || oldOpen(n)) continue;
    dropOld(n);
    dropped = true;
  }
  return dropped;
}

function createNodeStore(file) {
  let nodes = {};
  let mtime = -1;
  let unreadable = false;   // the file exists but never parsed: never overwrite it

  // write the list and remember the file's mtime, so this write is not read back as an edit
  function persist(all) {
    writeFileAtomic(file, JSON.stringify(all, null, 2) + "\n", 0o600);
    mtime = fs.statSync(file).mtimeMs;
  }

  function load() {
    let st;
    try { st = fs.statSync(file); } catch (_) { nodes = {}; mtime = -1; unreadable = false; return nodes; }
    if (st.mtimeMs === mtime) return nodes;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      nodes = parsed;
      mtime = st.mtimeMs;
      unreadable = false;
      // an expired old secret leaves the file too, not just this copy, unless the file changed
      // since it was read (servitals-ctl wrote it: its edit wins, the next read prunes); a file
      // that cannot be written (read-only) keeps it, harmless: it is never accepted
      if (pruneOld(nodes)) {
        try { if (fs.statSync(file).mtimeMs === st.mtimeMs) persist(nodes); } catch (_) { /* kept on disk */ }
      }
    } catch (_) {
      // half-written or bad hand edit: keep the last good copy; with none, refuse to write
      if (mtime === -1) unreadable = true;
    }
    return nodes;
  }

  // change a copy of the list and keep it only once it is written, so a change that never
  // reached the file (a full disk) cannot linger in memory and be saved later
  function commit(fn) {
    const next = structuredClone(nodes);
    const out = fn(next);
    pruneOld(next);
    persist(next);
    nodes = next;
    return out;
  }

  function get(id) {
    const n = Object.prototype.hasOwnProperty.call(load(), id) ? nodes[id] : null;
    return n && !n.revoked ? n : null;
  }

  function localId() {
    const all = load();
    return Object.keys(all).find((id) => all[id].local && !all[id].revoked) || null;
  }

  function ensureLocal(name) {
    const existing = localId();
    if (existing) return { id: existing, created: false };
    if (unreadable) throw new Error(`${file} exists but does not parse; fix or remove it`);
    const id = newNodeId();
    commit((all) => { all[id] = { name, secret: crypto.randomBytes(32).toString("hex"), local: true, created: Date.now() }; });
    return { id, created: true };
  }

  function checkName(name) {
    const n = String(name || "").trim();
    if (!NAME.test(n)) throw new Error("name: 1-64 printable characters");
    return n;
  }

  // throws with a message for the person when a name or tag is not allowed
  function checkTags(tags) {
    for (const t of tags) if (!TAG.test(t)) throw new Error(`tag "${t}": lowercase letters, digits, dot, dash, underscore`);
  }
  function check(name, tags = []) {
    const clean = checkName(name);
    checkTags(tags);
    return clean;
  }

  // a remote node: returns its id and secret (the secret is shown once, in the join string).
  // A linked agent brings its own secret (spec 6.1.1).
  function add(name, tags = [], secret = crypto.randomBytes(32).toString("hex")) {
    const clean = check(name, tags);
    if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error("secret: 64 hex characters");
    load();
    if (unreadable) throw new Error(`${file} exists but does not parse; fix or remove it`);
    let id;
    do { id = newNodeId(); } while (nodes[id]);
    commit((all) => { all[id] = { name: clean, secret, local: false, created: Date.now(), tags: [...new Set(tags)] }; });
    return { id, secret };
  }

  function change(id, fn) {
    load();
    if (!Object.prototype.hasOwnProperty.call(nodes, id) || nodes[id].revoked) throw new Error(`no node ${id}`);
    commit((all) => fn(all[id]));
  }
  const rename = (id, name) => change(id, (n) => { n.name = checkName(name); });
  const setTags = (id, tags) => change(id, (n) => {
    if (!Array.isArray(tags) || !tags.every((t) => typeof t === "string")) throw new Error("tags: a list of words");
    checkTags(tags);   // not the stored name: one saved under older rules keeps its tags editable
    n.tags = [...new Set(tags)];
  });
  const revoke = (id) => change(id, (n) => {
    if (n.local) throw new Error("the local node cannot be revoked");
    n.revoked = true;
    n.secret = "";
    dropOld(n);
  });
  // a new secret; the old one keeps working for 24 hours (spec 17)
  const OVERLAP_MS = 24 * 3600e3;
  function rotate(id) {
    const secret = crypto.randomBytes(32).toString("hex");
    change(id, (n) => {
      // rotated again within 24 hours: the original secret, which the server may still
      // hold, keeps its window; the one in between is dropped
      if (!oldOpen(n)) {
        n.oldSecret = n.secret;
        n.oldUntil = Date.now() + OVERLAP_MS;
      }
      n.secret = secret;
    });
    return { id, secret };
  }

  // every node that is not revoked, without secrets
  function list() {
    const all = load();
    return Object.keys(all).filter((id) => !all[id].revoked).map((id) => ({
      id, name: all[id].name, local: !!all[id].local, created: all[id].created, tags: all[id].tags || [],
    }));
  }

  return { get, localId, ensureLocal, check, checkTags, add, rename, setTags, revoke, rotate, list, all: load };
}

const localAgentEnv = (hubUrl, id, secret) => `HUB_URL=${hubUrl}\nNODE_ID=${id}\nNODE_SECRET=${secret}\n`;

module.exports = { createNodeStore, newNodeId, localAgentEnv, NODE_ID, NAME, TAG };

// CLI for servitals-ctl: node nodes.js <nodes.json> add <name> [tag...] | list | rename <id> <name> | revoke <id> | rotate <id>
if (require.main === module) {
  const [file, cmd, ...args] = process.argv.slice(2);
  try {
    const store = createNodeStore(file);
    let out;
    if (cmd === "add") out = store.add(args[0], args.slice(1));
    else if (cmd === "list") out = store.list();
    else if (cmd === "rename") { store.rename(args[0], args[1]); out = { ok: true }; }
    else if (cmd === "revoke") { store.revoke(args[0]); out = { ok: true }; }
    else if (cmd === "rotate") out = store.rotate(args[0]);
    else throw new Error("usage: nodes.js <nodes.json> add|list|rename|revoke|rotate ...");
    process.stdout.write(JSON.stringify(out) + "\n");
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
