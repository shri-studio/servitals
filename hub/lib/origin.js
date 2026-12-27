// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const net = require("node:net");
/*
 * CSRF defence for state-changing browser requests: the Origin header's host
 * must be one of ours (Host, X-Forwarded-Host from a trusted proxy, or
 * PUBLIC_URL). Also answers "did the browser use HTTPS?" for Secure cookies.
 */
function lastHeaderValue(v) {
  if (!v) return "";
  const parts = String(v).split(",");
  return parts[parts.length - 1].trim().toLowerCase();
}

function expectedHosts(req, { publicUrl, peerTrusted }) {
  const hosts = new Set();
  if (req.headers.host) hosts.add(String(req.headers.host).toLowerCase());
  if (peerTrusted && req.headers["x-forwarded-host"]) hosts.add(lastHeaderValue(req.headers["x-forwarded-host"]));
  if (publicUrl) {
    try { hosts.add(new URL(publicUrl).host.toLowerCase()); } catch (_) { /* ignore bad PUBLIC_URL */ }
  }
  return hosts;
}

function originAllowed(req, opts = {}) {
  const origin = req.headers.origin;
  if (!origin || origin === "null") return false;
  let host;
  try { host = new URL(origin).host.toLowerCase(); } catch (_) { return false; }
  return host !== "" && expectedHosts(req, opts).has(host);
}

// DNS rebinding: a page on a name the attacker controls, pointed at this hub, would pass
// the Origin check (Origin and Host both say that name). With PUBLIC_URL or ALLOWED_HOSTS
// set, a request straight from a browser must use one of our names: PUBLIC_URL's, one in
// ALLOWED_HOSTS, an IP address, localhost, or a local name (one label, .local, .lan,
// .home.arpa, .internal), which no outside page can point at us. A trusted proxy has
// already chosen which names reach the hub.
const LOCAL_NAME = /^(?:[a-z0-9-]+|[a-z0-9.-]+\.(?:local|lan|home\.arpa|internal))$/;
function hostAllowed(req, { publicUrl, peerTrusted, allowedHosts = [] } = {}) {
  if (peerTrusted || (!publicUrl && !allowedHosts.length)) return true;
  const host = String(req.headers.host || "").toLowerCase();
  const name = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.replace(/:\d+$/, "");
  if (!name) return false;
  if (net.isIP(name) || name === "localhost" || LOCAL_NAME.test(name)) return true;
  if (allowedHosts.includes(name)) return true;
  try { return !!publicUrl && new URL(publicUrl).hostname.toLowerCase() === name; } catch (_) { return false; }
}

function requestIsHttps(req, { publicUrl, peerTrusted } = {}) {
  if (req.socket && req.socket.encrypted) return true;
  if (publicUrl && /^https:/i.test(publicUrl)) return true;
  return !!peerTrusted && lastHeaderValue(req.headers["x-forwarded-proto"]) === "https";
}

module.exports = { originAllowed, hostAllowed, requestIsHttps };
