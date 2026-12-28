// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
// One temporary directory per test file, removed when the file's tests end:
// tmp("sv-host-") makes a fresh directory inside it.
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sv-test-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const tmp = (prefix) => fs.mkdtempSync(path.join(TMP, prefix));

module.exports = { TMP, tmp };
