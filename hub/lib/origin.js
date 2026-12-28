// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const net = require("node:net");
const { isLoopback } = require("./clientip");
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
// the Origin check (Origin and Host both say that name), and from a LAN browser (never
// blocked) could guess the password without limit. So a login or save must use one of our
// names: PUBLIC_URL's, one in ALLOWED_HOSTS, an IP address, localhost, or a local name
// that no outside page can point at us (one label, or .local .lan .home .home.arpa
// .internal .intranet .localdomain .corp .fritz.box). A proxy on this host (a tunnel,
// nginx) has already chosen which names reach the hub; another trusted proxy's
// forwarded name is checked like any other.
const LOCAL_NAME = /^(?:[a-z0-9-]+|[a-z0-9.-]+\.(?:local|lan|home|home\.arpa|internal|intranet|localdomain|corp|fritz\.box))$/;

// a Host value as a bare name: lower case, no port, no brackets, no trailing dot
function hostName(raw) {
  const h = String(raw || "").trim().toLowerCase();
  if (net.isIPv6(h)) return h;   // an ALLOWED_HOSTS entry written without brackets
  const name = h.startsWith("[") ? h.slice(1, h.indexOf("]") < 0 ? h.length : h.indexOf("]")) : h.replace(/:\d*$/, "");
  return name.replace(/\.$/, "");
}
// ALLOWED_HOSTS: comma or space separated; an entry may carry a port or brackets
const parseHostNames = (s) => String(s || "").split(/[\s,]+/).map(hostName).filter(Boolean);

const loopbackProxy = (client) => client.peerTrusted && isLoopback(client.peer);

// is the name the request was sent to one of ours? names: ALLOWED_HOSTS plus PUBLIC_URL's
// (server.js joins them once); client: resolveClient's
function ourName(req, client, names = []) {
  const name = hostName((client.peerTrusted && lastHeaderValue(req.headers["x-forwarded-host"])) || req.headers.host);
  return !!name && !!(net.isIP(name) || name === "localhost" || LOCAL_NAME.test(name) || names.includes(name));
}
function hostAllowed(req, client, names = []) {
  return loopbackProxy(client) || ourName(req, client, names);
}
// passed only because a proxy on this host sent it: that may be a tunnel, or a rebinding
// page in a browser on this host, which writes its own X-Forwarded-For. Such a request is
// never whitelisted by its forwarded address (server.js)
const onlyByLocalProxy = (req, client, names = []) => loopbackProxy(client) && !ourName(req, client, names);

function requestIsHttps(req, { publicUrl, peerTrusted } = {}) {
  if (req.socket && req.socket.encrypted) return true;
  if (publicUrl && /^https:/i.test(publicUrl)) return true;
  return !!peerTrusted && lastHeaderValue(req.headers["x-forwarded-proto"]) === "https";
}

module.exports = { originAllowed, hostAllowed, onlyByLocalProxy, requestIsHttps, lastHeaderValue, parseHostNames };
