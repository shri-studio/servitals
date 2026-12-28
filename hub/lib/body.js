// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/*
 * Request bodies. Chunks are kept as Buffers and decoded once at the end, so
 * a multibyte character split across chunks arrives intact. A body over max
 * bytes answers 413 at once; the rest is never read: the answer must close the
 * connection (closeIf413), or node would read it all to keep the connection alive.
 */
// the headers that answer goes with
const closeIf413 = (code) => (code === 413 ? { connection: "close" } : {});

// the body as a Buffer, or null past max bytes (or when the client went away)
function readLimited(req, max) {
  return new Promise((resolve) => {
    const chunks = [];
    let n = 0, over = false;
    req.on("data", (c) => {
      if (over) return;
      n += c.length;
      if (n > max) { over = true; chunks.length = 0; resolve(null); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(over ? null : Buffer.concat(chunks)));
    req.on("error", () => resolve(null));
    req.on("close", () => resolve(null));   // gone before the end; after "end" this changes nothing
  });
}

// the body as text: { text }, or { code: 413, error } when too large (or cut short)
async function readText(req, max) {
  const buf = await readLimited(req, max);
  return buf ? { text: buf.toString("utf8") } : { code: 413, error: `too large: at most ${Math.round(max / 1024)} KiB` };
}

// a JSON body of at most max bytes: { body } or { error, code } (413 too large, 400 not JSON)
async function readJson(req, max) {
  const got = await readText(req, max);
  if (got.code) return got;
  try { return { body: JSON.parse(got.text) }; } catch (_) { return { code: 400, error: "invalid json" }; }
}

module.exports = { readLimited, readText, readJson, closeIf413 };
