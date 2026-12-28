// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const fs = require("fs");
const crypto = require("crypto");

// Write through a temp file and rename, so readers never see half a file. The temp name is
// random and created exclusively (O_EXCL: a link planted there makes it fail, never followed),
// so even a root writer in a directory others can write to cannot be redirected.
function writeFileAtomic(file, data, mode = 0o644) {
  for (let i = 0; ; i++) {
    const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try { fs.writeFileSync(tmp, data, { mode, flag: "wx" }); }
    catch (e) { if (e.code === "EEXIST" && i < 4) continue; throw e; }
    try { fs.renameSync(tmp, file); }
    catch (e) { try { fs.unlinkSync(tmp); } catch (_) { /* gone */ } throw e; }
    return;
  }
}

module.exports = { writeFileAtomic };
