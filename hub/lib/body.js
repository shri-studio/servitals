// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/*
 * Request bodies. Chunks are kept as Buffers and decoded once at the end, so
 * a multibyte character split across chunks arrives intact. A body over max
 * bytes answers 413 at once; the rest is discarded unread (node closes the
 * connection once the answer is sent).
 */
function readText(req, max) {
  return new Promise((resolve) => {
    const chunks = [];
    let n = 0, big = false, done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(big ? { code: 413, error: `too large: at most ${Math.round(max / 1024)} KiB` }
        : { text: Buffer.concat(chunks).toString("utf8") });
    };
    req.on("data", (c) => {
      if (big) return;
      n += c.length;
      if (n > max) { big = true; chunks.length = 0; finish(); return; }
      chunks.push(c);
    });
    req.on("end", finish);
    req.on("close", finish);   // a client that went away
  });
}

// a JSON body of at most max bytes: { body } or { error, code } (413 too large, 400 not JSON)
async function readJson(req, max) {
  const got = await readText(req, max);
  if (got.code) return got;
  try { return { body: JSON.parse(got.text) }; } catch (_) { return { code: 400, error: "invalid json" }; }
}

module.exports = { readText, readJson };
