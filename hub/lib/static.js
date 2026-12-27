// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/*
 * Static files from WWW_DIR for native installs (the Docker install keeps
 * nginx through UPSTREAM). GET and HEAD only, no directory listing, dotfiles
 * refused, every path kept inside the root after symlinks are resolved.
 * Validators like nginx's defaults: Last-Modified and an mtime-size ETag.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// the dashboard's policy (spec 10.5): its own files only, plus the weather service
const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
  "connect-src 'self' https://api.open-meteo.com https://geocoding-api.open-meteo.com; object-src 'none'; " +
  "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

// transform: { "/path": (text) => text } for files served rewritten (the page and its
// worker carry the build id)
function createStatic(root, { transform = {} } = {}) {
  const base = fs.realpathSync(root);   // throws when the directory is missing
  const made = new Map();               // rewritten files, made on first use
  return function serveStatic(req, res) {
    const send = (code, text, extra = {}) => {
      res.writeHead(code, { "content-type": "text/plain; charset=utf-8", ...extra });
      res.end(req.method === "HEAD" ? undefined : text);
    };
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(405, "method not allowed", { allow: "GET, HEAD" });
    }
    let rel;
    try { rel = decodeURIComponent(new URL(req.url, "http://x").pathname); }
    catch { return send(400, "bad path"); }
    if (rel.includes("\0")) return send(400, "bad path");
    // "." and ".." are dotfile segments too, so this also stops traversal
    if (rel.split("/").some((seg) => seg.startsWith("."))) return send(404, "not found");
    if (rel.endsWith("/")) rel += "index.html";
    let real, st;
    try {
      real = fs.realpathSync(path.join(base, rel));
      st = fs.statSync(real);
    } catch { return send(404, "not found"); }
    if (real !== base && !real.startsWith(base + path.sep)) return send(404, "not found");
    if (!st.isFile()) return send(404, "not found");   // directories: no listing
    const ext = path.extname(real).toLowerCase();
    // revalidate every time (a 304 is cheap), so an upgrade shows at once
    const common = { "content-type": TYPES[ext] || "application/octet-stream", "cache-control": "no-cache",
                     "x-content-type-options": "nosniff", ...(ext === ".html" ? { "content-security-policy": PAGE_CSP } : {}) };
    const inm = req.headers["if-none-match"];
    if (Object.hasOwn(transform, rel)) {
      // made once: the build id is fixed for this process
      if (!made.has(rel)) {
        let body;
        try { body = Buffer.from(transform[rel](fs.readFileSync(real, "utf8"))); } catch { return send(500, "unreadable"); }
        made.set(rel, { body, etag: `"${crypto.createHash("sha256").update(body).digest("hex").slice(0, 16)}"` });
      }
      const { body, etag } = made.get(rel);
      if (inm === etag) { res.writeHead(304, { etag, "cache-control": "no-cache" }); return res.end(); }
      res.writeHead(200, { ...common, "content-length": body.length, etag });
      return res.end(req.method === "HEAD" ? undefined : body);
    }
    const mtime = Math.floor(st.mtimeMs / 1000);
    const etag = `"${mtime.toString(16)}-${st.size.toString(16)}"`;
    const ims = Date.parse(req.headers["if-modified-since"] || "");
    if (inm ? inm === etag : (Number.isFinite(ims) && mtime * 1000 <= ims)) {
      res.writeHead(304, { etag, "last-modified": st.mtime.toUTCString(), "cache-control": "no-cache" });
      return res.end();
    }
    res.writeHead(200, { ...common, "content-length": st.size, "last-modified": st.mtime.toUTCString(), etag });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(real).on("error", () => res.destroy()).pipe(res);
  };
}

module.exports = { createStatic, TYPES, PAGE_CSP };
