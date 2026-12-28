// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/*
 * The page's build id: a hash of every file the page is made of. The hub
 * names each file the page loads with it (?v=<id>) and puts it in the
 * worker's cache name, so after an upgrade a browser can never pair a new
 * page with a script it kept from before (spec 10.3).
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// every file, symlinks followed (they are served through their targets too); a linked
// directory that leads back into one it is under is skipped, not walked until ELOOP
function filesUnder(dir, above = new Set()) {
  const here = fs.realpathSync(dir);
  if (above.has(here)) return [];
  above.add(here);
  const out = fs.readdirSync(dir).sort().flatMap((name) => {
    const p = path.join(dir, name);
    let st;
    try { st = fs.statSync(p); } catch { return []; }   // a dangling link
    return st.isDirectory() ? filesUnder(p, above) : st.isFile() ? [p] : [];
  });
  above.delete(here);
  return out;
}

// 10 hex characters over the contents of the www directory and any extra files
function buildId(wwwDir, extra = []) {
  const h = crypto.createHash("sha256");
  for (const f of [...filesUnder(wwwDir), ...extra]) {
    h.update(path.relative(wwwDir, f) + "\0");
    h.update(fs.readFileSync(f));
  }
  return h.digest("hex").slice(0, 10);
}

// the page and its worker as served: local .js and .css names get ?v=<id>; the page
// carries the id for the files it loads later; the worker's VERSION gets +<id>
function buildTransform(id) {
  return {
    "/index.html": (text) => text
      .replace(/\b(src|href)="((?![a-z]+:|\/\/|#)[^"?]+\.(?:js|css))"/g, `$1="$2?v=${id}"`)
      .replace(/<head\b[^>]*>/i, (m) => `${m}\n<meta name="servitals-build" content="${id}">`),
    "/sw.js": (text) => text.replace(/^const VERSION = "([^"]+)";/m, `const VERSION = "$1+${id}";`),
  };
}

module.exports = { buildId, buildTransform };
