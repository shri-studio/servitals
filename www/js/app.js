// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/* ------------------------------------------------------------------ utils */
const $  = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
// package temp (°C) -> 0-100% of the display band, for the meter and sparkline
const tempPct = t => clamp((t - 30) / 65 * 100, 0, 100);

/* units (spec 10.4): the hub's default from config.json, like the other settings */
const UNIT_CHOICES = { temp: ["c", "f"], size: ["binary", "decimal"], rate: ["bytes", "bits"], clock: ["auto", "24h", "12h"] };
function units() {
  const u = (typeof cfg === "object" && cfg && cfg.units) || {};
  const out = {};
  for (const [k, choices] of Object.entries(UNIT_CHOICES)) out[k] = choices.includes(u[k]) ? u[k] : choices[0];
  return out;
}
// temperatures are Celsius everywhere inside the page; only the text changes
function tempUnit() { return units().temp === "f" ? "°F" : "°C"; }
function fmtTemp(c, withUnit) {
  if (c == null || !Number.isFinite(Number(c))) return "–";
  const n = Math.round(units().temp === "f" ? Number(c) * 9 / 5 + 32 : Number(c));
  return withUnit ? n + tempUnit() : n + tempUnit().slice(0, 1);
}
// minutes: hours and minutes only, no seconds
function fmtTime(date, timeZone, minutes) {
  const c = units().clock;
  // zone clocks read 24 hour, as they always did, unless a clock is chosen
  const locale = timeZone && c === "auto" ? "en-GB" : undefined;
  const o = { timeZone, hour12: c === "12h" ? true : c === "24h" ? false : undefined };
  return date.toLocaleTimeString(locale, minutes ? { ...o, hour: "2-digit", minute: "2-digit" } : o);
}
// a date without the year: "Jan 5"
function fmtDay(d) { return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }); }
// a time: the clock today, the date and the clock before
function alertWhen(t) {
  const d = new Date(t);
  return d.toDateString() === new Date().toDateString() ? fmtTime(d) : fmtDay(d) + " " + fmtTime(d);
}
/* CSP (spec 10.5): generated markup carries no style attributes. Sizes arrive as
   data-w / data-h (percent) and are set through the CSSOM, which the policy allows,
   before the next paint. */
function applySizes(root) {
  const els = root.matches && root.matches("[data-w],[data-h]") ? [root] : [];
  for (const el of [...els, ...(root.querySelectorAll ? root.querySelectorAll("[data-w],[data-h]") : [])]) {
    if (el.dataset.w !== undefined) el.style.width = el.dataset.w + "%";
    if (el.dataset.h !== undefined) el.style.height = el.dataset.h + "%";
  }
}
// inserted elements, and a data-w / data-h changed on one already there
function sizeChanges(list) {
  for (const m of list) {
    if (m.type === "attributes") applySizes(m.target);
    else for (const n of m.addedNodes) if (n.nodeType === 1) applySizes(n);
  }
}
new MutationObserver(sizeChanges)
  .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-w", "data-h"] });

// v in the largest of the units it reaches, one decimal below 10
function scaled(v, base, u, sep) {
  let i = 0;
  while (v >= base && i < u.length - 1) { v /= base; i++; }
  return (v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)) + sep + u[i];
}
function fmtBytes(n) {
  return scaled(Number(n) || 0, units().size === "decimal" ? 1000 : 1024, ["B", "K", "M", "G", "T", "P"], "");
}
// the network follows the "network" unit setting; a disk passes inBytes, always bytes
function fmtRate(Bps, inBytes) {
  Bps = Number(Bps) || 0;
  const bits = !inBytes && units().rate === "bits";
  const base = bits || units().size === "decimal" ? 1000 : 1024;   // network speeds in bits are always powers of 1000
  return scaled(bits ? Bps * 8 : Bps, base, bits ? ["bit/s", "kbit/s", "Mbit/s", "Gbit/s"] : ["B/s", "KB/s", "MB/s", "GB/s"], " ");
}
// a time in the future (a clock ahead of the hub's) is no time ago
function fmtDur(sec) {
  sec = Math.max(0, Number(sec) || 0);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return (d ? d + "d " : "") + (h || d ? h + "h " : "") + m + "m";
}

// health -> "ok" | "warn" | "crit"  (value, warn threshold, crit threshold)
function health(v, warn, crit) { return v >= crit ? "crit" : v >= warn ? "warn" : "ok"; }
const HCLS = { ok: "c-green", warn: "c-amber", crit: "c-red" };   // big numbers / meters
const HL   = { ok: "",        warn: "hl-amber", crit: "hl-red" };  // inline value highlight

// a share of time: whole percent, one decimal below 10 for the kernel's averages
// (what rounds to 0.0 reads 0%, and to 10.0 reads 10%)
function fmtShare(v) {
  if (v == null || !Number.isFinite(Number(v))) return "–";
  const tenth = Math.round(Number(v) * 10) / 10;
  return (tenth > 0 && tenth < 10 && !Number.isInteger(Number(v)) ? tenth.toFixed(1) : Math.round(v)) + "%";
}
// iowait / steal: the cpu idle while the disk works, and time a hypervisor took
function waitHtml(c) {
  const steal = c.steal || 0;
  return `<span class="${HL[health(c.iowait, 10, 30)]}">${fmtShare(c.iowait)}</span>`
    + ` / <span class="${HL[health(steal, 5, 20)]}">${fmtShare(steal)}</span>`;
}
// pressure (PSI "some", last 10 s) for cpu / mem / io; a resource the kernel lacks is a dash
function pressureHtml(p) {
  return ["cpu", "mem", "io"].map(k => {
    const v = p[k] && p[k].some;
    return v == null ? "–" : `<span class="${HL[health(v, 10, 30)]}">${fmtShare(v)}</span>`;
  }).join(" / ");
}

// a disk's read and write rates (its block device's), once the hub has two samples
function diskIo(dk, io) {
  const r = dk.device && (io || []).find(x => x.device === dk.device);
  if (!r || r.readRate == null || r.writeRate == null) return "";
  // the dot stays with the line before: a wrapped line starts with the rates
  return `&nbsp;· <span class="dio">${esc(tr("disk.io", { read: fmtRate(r.readRate, true), write: fmtRate(r.writeRate, true) }))}</span>`;
}

// one column of the processes panel: name (the whole name and the pid in the title) and a value
function procRows(list, value) {
  if (!list || !list.length) return `<span class="muted">${esc(tr("procs.none"))}</span>`;
  return list.map(p => `<div class="row" title="${esc(tr("procs.title", { name: p.name, pid: p.pid }))}">`
    + `<span class="k pname">${esc(p.name)}</span><span class="v">${value(p)}</span></div>`).join("");
}

// the system panel's rows: updates, a reboot the system asks for, systemd's failed units;
// a count the agent could not read is a dash
function systemHtml(u) {
  const units = Array.isArray(u.failedUnits) ? u.failedUnits : null;
  return {
    updates: typeof u.updates !== "number" ? "–" : u.updates === 0 ? esc(tr("sys.upToDate"))
      : u.updates + (u.security > 0 ? ` · <span class="hl-amber">${esc(tr("sys.security", { n: u.security }))}</span>` : ""),
    reboot: typeof u.rebootRequired !== "boolean" ? "–"
      : u.rebootRequired ? `<span class="hl-amber">${esc(tr("sys.rebootYes"))}</span>` : esc(tr("sys.rebootNo")),
    rebootTitle: (u.rebootPkgs || []).join(", "),
    failed: !units ? "–" : units.length ? `<span class="hl-red">${units.length}</span>` : esc(tr("sys.none")),
    units: esc((units || []).join(", ")),
  };
}

// the hardware panel: the battery (red or amber when low and draining), fans (one the
// agent lists at 0 rpm has a name, so it should spin: red) and voltages
function hardwareHtml(d) {
  const row = (k, v) => `<div class="row"><span class="k">${esc(k)}</span><span class="v">${v}</span></div>`;
  let h = "";
  const bat = (label, b) => {
    if (!b || (typeof b.capacity !== "number" && !b.status)) return;
    // the kernel's words (Charging, Not charging...) in the dictionary, in any case; others as sent
    const word = String(b.status || "").toLowerCase().replace(/ /g, "");
    const draining = word === "discharging", known = typeof b.capacity === "number";
    const cls = known && draining && b.capacity < 20 ? "hl-red" : known && draining && b.capacity < 40 ? "hl-amber" : "";
    const status = b.status ? " · " + esc(STRINGS["hw.bat." + word] ? tr("hw.bat." + word) : b.status) : "";
    h += row(label, `<span class="${cls}">${known ? b.capacity + "%" : "–"}</span>${status}`);
  };
  // all batteries as one, then each by name when there are several (a ThinkPad's BAT0 and BAT1)
  bat(tr("hw.battery"), d.battery);
  if (Array.isArray(d.batteries) && d.batteries.length > 1) for (const b of d.batteries) bat(b.name || "–", b);
  if (d.fans && d.fans.length) {
    h += `<div class="plbl">${esc(tr("hw.fans"))}</div>` + d.fans.map(f => {
      const rpm = esc(tr("hw.rpm", { n: Number(f.rpm) || 0 }));
      return row(f.label || "–", f.rpm > 0 ? rpm : `<span class="hl-red">${rpm}</span>`);
    }).join("");
  }
  if (d.voltages && d.voltages.length) {
    h += `<div class="plbl">${esc(tr("hw.voltages"))}</div>` + d.voltages.map(v => row(v.label || "–", esc(tr("hw.volts", { v: Number.isFinite(v.value) ? v.value.toFixed(2) : "–" })))).join("");
  }
  return h;
}

function meter(pct, forceCls) {
  pct = clamp(pct, 0, 100);
  const cls = forceCls || HCLS[health(pct, 70, 90)];
  return `<div class="meter ${cls}"><div class="track"><i data-w="${pct.toFixed(1)}"></i></div>`
    + `<span class="pct">${Math.round(pct)}%</span></div>`;
}

// trend line as inline SVG; `pct` values are 0–100, coloured green→amber→red
// by height (a past spike stays visibly red at that point of the line)
let sparkUid = 0;
function sparkSvg(pcts) {
  const vals = pcts.filter(v => v != null);
  if (vals.length < 3) return "";
  const W = 240, H = 22, id = "sg" + (++sparkUid);
  const step = W / (vals.length - 1);
  const y = v => H - 1.5 - (clamp(v, 0, 100) / 100) * (H - 3);
  const pts = vals.map((v, i) => `${(i * step).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">`
    + `<defs><linearGradient id="${id}" x1="0" y1="${H}" x2="0" y2="0" gradientUnits="userSpaceOnUse">`
    + `<stop offset="0" class="s-green"/>`
    + `<stop offset="0.62" class="s-green"/>`
    + `<stop offset="0.78" class="s-amber"/>`
    + `<stop offset="0.92" class="s-red"/></linearGradient></defs>`
    + `<polyline points="${pts}" fill="none" stroke="url(#${id})" stroke-width="1.5" `
    + `stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>`;
}

/* i18n (spec 10.3): every word comes from the dictionary, js/i18n.js (tr, STRINGS).
   The markup keeps the English text for the first paint; its keys are in data-i18n. */
function applyStrings(root) {
  for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = tr(el.dataset.i18n);
  for (const a of ["placeholder", "title", "aria-label"]) {
    for (const el of root.querySelectorAll(`[data-i18n-${a}]`)) el.setAttribute(a, tr(el.getAttribute("data-i18n-" + a)));
  }
}

/* ------------------------------------------------------------------ config */
// per-browser settings; values stored under the pre-rename prefix move over once
function lsGet(key) {
  try {
    const v = localStorage.getItem("servitals." + key);
    if (v !== null) return v;
    const old = localStorage.getItem("sysdash." + key); // legacy-name
    if (old !== null) {
      localStorage.setItem("servitals." + key, old);
      localStorage.removeItem("sysdash." + key); // legacy-name
    }
    return old;
  } catch (e) { return null; }
}
function lsSet(key, value) { try { localStorage.setItem("servitals." + key, value); } catch (e) {} }
function lsDel(key) { try { localStorage.removeItem("servitals." + key); } catch (e) {} }
let DEFAULTS = {};
let cfg = {};

let configSeen = "";   // config.json as last read
// again: a later check, a function that says whether a change may still be applied; it keeps
// what the page has when config.json is unchanged or out of reach. True when something new was read.
async function loadConfig(again) {
  let fromHub;
  try {
    const r = await fetch("config.json?t=" + Date.now());
    if (!r.ok) throw new Error(r.status);   // an error page, even one in JSON, is not the hub's settings
    fromHub = await r.json();
  } catch (e) {
    if (again) return false;
    fromHub = {};
  }
  if (!fromHub || typeof fromHub !== "object" || Array.isArray(fromHub)) fromHub = {};
  const text = JSON.stringify(fromHub);
  if (again && (text === configSeen || !again())) return false;
  configSeen = text;
  DEFAULTS = fromHub;
  const builtin = {
    title: "servitals", favicon: "", refreshSec: 60,
    weather: [], clocks: [], disks: {},
    panels: { mem: 1, cpu: 1, temp: 1, hist: 1, storage: 1, network: 1, docker: 1, procs: 1, system: 1, hw: 1, clocks: 1, weather: 1 },
    panelOrder: ["mem", "cpu", "temp", "hist", "storage", "network", "docker", "procs", "system", "hw", "clocks", "weather"],
    panelSize: { mem: "normal", cpu: "normal", temp: "normal", hist: "full", storage: "wide",
                 network: "wide", docker: "full", procs: "wide", system: "normal", hw: "normal", clocks: "normal", weather: "normal" }
  };
  // a conf.d file may set only a few panels: the others keep their built-in values
  for (const k of ["panels", "panelSize"]) {
    if (DEFAULTS[k] && typeof DEFAULTS[k] === "object") DEFAULTS[k] = { ...builtin[k], ...DEFAULTS[k] };
  }
  DEFAULTS = Object.assign(builtin, DEFAULTS);

  let saved = null;
  try { saved = JSON.parse(lsGet("cfg") || "null"); } catch (e) {}
  cfg = saved ? deepMerge(structuredClone(DEFAULTS), saved) : structuredClone(DEFAULTS);
  applyManaged();
  fixPanelOrder();
  return true;
}
// what config.json decides on the page, on load and after a change; wx: the weather asked again
function applyConfig(wx = true) {
  applyAppearanceDefaults();
  applyBranding();
  renderClocks();
  applyLayout();
  renderWeather(wx);
}
/* kiosk screens have no one to reload them (spec 10.3): every 5 minutes they read config.json
   again and apply what changed; never while settings are open on the screen */
async function recheckConfig() {
  const idle = () => document.documentElement.hasAttribute("data-kiosk") && !$("#overlay").classList.contains("open");
  if (!idle()) return;
  const places = JSON.stringify(cfg.weather);
  if (!(await loadConfig(idle))) return;   // asked again once read: settings may have opened meanwhile
  applyConfig(JSON.stringify(cfg.weather) !== places);
  startKiosk();
  scheduleLoop();
  renderFleetIfShown();
  renderAlertCount();
}
/* config as code (spec 12): what files in /etc/servitals/conf.d set (the hub
   lists it in _managed) wins, also over a copy saved in this browser */
function managedPaths() {
  return Array.isArray(DEFAULTS._managed) ? DEFAULTS._managed.filter(p => typeof p === "string") : [];
}
function applyManaged() {
  delete cfg._managed;   // the hub's list, never part of a copy saved here or exported
  for (const p of managedPaths()) {
    const [k, sub] = p.split(".");
    if (sub === undefined) { if (DEFAULTS[k] !== undefined) cfg[k] = structuredClone(DEFAULTS[k]); }
    else if (DEFAULTS[k] && DEFAULTS[k][sub] !== undefined) {
      if (!cfg[k] || typeof cfg[k] !== "object") cfg[k] = {};
      cfg[k][sub] = structuredClone(DEFAULTS[k][sub]);
    }
  }
}
// the settings control for a managed path, or null
function managedSelector(p) {
  const plain = { title: "#cfg-name", refreshSec: "#cfg-refresh", kiosk: "#cfg-kiosk", kioskSec: "#cfg-kiosksec",
                  style: "#cfg-def-style", mode: "#cfg-def-mode", density: "#cfg-def-density",
                  panelOrder: "#cfg-panels [data-up], #cfg-panels [data-down]",
                  "fleet.sort": "#cfg-f-sort", "fleet.group": "#cfg-f-group", "fleet.card": "#cfg-f-card input",
                  "fleet.pinned": "#cfg-servers .srv-pin", "fleet.hidden": "#cfg-servers .srv-hide" };
  if (plain[p]) return plain[p];
  const m = /^(units|panels|panelSize)\.([a-z]+)$/.exec(p);
  if (!m) return null;
  if (m[1] === "units") return `#cfg-u-${m[2]}`;
  return `#cfg-panels [data-p="${m[2]}"] [data-${m[1] === "panels" ? "vis" : "sz"}]`;
}
function markManaged() {
  const note = tr("set.managed");
  // what files no longer manage (config.json read again on a kiosk screen) is free again
  for (const box of $$("#overlay .managed")) {
    box.classList.remove("managed");
    for (const c of [box, ...$$("[data-managed]", box)]) delete c.dataset.managed;
    for (const el of $$("input, select, button", box)) if (el.title === note) { el.disabled = false; el.title = ""; }
  }
  for (const p of managedPaths()) {
    // files set the shared panel set; a server's own set stays its own
    if (panelFor !== "all" && /^panel(s|Size)\./.test(p)) continue;
    const sel = managedSelector(p);
    if (!sel) continue;
    for (const el of $$(sel)) {
      el.disabled = true;
      el.title = note;
      const box = el.closest(".field, .check, .pcf");
      if (!box) continue;
      box.classList.add("managed");
      // shown after the caption by the stylesheet (content: attr(data-managed))
      const caption = box.matches(".field") ? box.querySelector("span") : box.matches(".pcf") ? box.querySelector(".pn") : box;
      if (caption) caption.dataset.managed = tr("set.managedShort");
    }
  }
}
// every panel appears exactly once in the order list
function fixPanelOrder() {
  const known = Object.keys(DEFAULTS.panels);
  const order = Array.isArray(cfg.panelOrder) ? cfg.panelOrder : [];
  cfg.panelOrder = [...new Set(order.filter(p => known.includes(p))), ...known.filter(p => !order.includes(p))];
}

function applyBranding() {
  const name = cfg.title || "servitals";
  document.title = name;
  if (cfg.favicon) $("#favicon").href = cfg.favicon;
}
// the panel set of one server: its own when it has one, else the shared one (spec 10.4)
function panelSet(id) {
  const own = id && cfg.nodePanels && cfg.nodePanels[id];
  // a hand-edited or imported entry without panels falls back to the shared set
  return own && own.panels && typeof own.panels === "object" ? own : { panels: cfg.panels, panelSize: cfg.panelSize };
}
function applyLayout() {
  const grid = $("#grid");
  const set = panelSet(currentNode || localNode);
  const order = (cfg.panelOrder && cfg.panelOrder.length) ? cfg.panelOrder : Object.keys(DEFAULTS.panels);
  order.forEach((p, i) => {
    const el = grid.querySelector(`[data-panel="${p}"]`);
    if (!el) return;
    el.style.order = i;
    const size = (set.panelSize && set.panelSize[p]) || "normal";
    el.classList.remove("p-normal", "p-wide", "p-full");
    el.classList.add("p-" + size);
    el.classList.toggle("hidden", set.panels[p] === false);
  });
}
function deepMerge(a, b) {
  // own keys only, and never the ones that reach Object.prototype (settings can be imported)
  for (const k of Object.keys(b)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (b[k] && typeof b[k] === "object" && !Array.isArray(b[k])) {
      a[k] = deepMerge(a[k] || {}, b[k]);
    } else { a[k] = b[k]; }
  }
  return a;
}
function saveConfig() { lsSet("cfg", JSON.stringify(cfg)); }
// cfg kept for everyone when the hub takes it, else in this browser; the toast says which
async function persistConfig(saved = tr("set.saved")) {
  const { favicon, ...rest } = cfg;   // favicon last, so config.json stays readable
  try {
    const { r, j } = await postJson("/__ctl/config", { ...rest, favicon });
    if (r.ok) { lsDel("cfg"); toast(saved); return; }
    saveConfig(); toast(j.error ? tr("set.savedLocalWhy", { error: j.error }) : tr("set.savedLocal"));
  } catch (e) {
    saveConfig(); toast(tr("set.savedLocal"));
  }
}
// a panel's hide button: gone from this server's view (from its own set when it has one, else
// from the shared one) and saved at once; settings → panels shows it again
function hidePanel(p) {
  const set = panelSet(currentNode || localNode);
  if (set.panels === cfg.panels && managedPaths().includes("panels." + p)) { toast(tr("set.managed"), true); return; }
  set.panels[p] = false;
  applyLayout();
  persistConfig(tr("panel.hidden", { panel: tr("panel." + p) }));
}

/* ------------------------------------------------------------------ version */
// Footer shows the running version; after an update, a one-time note says so.
function applyVersion(v) {
  if (!v || v === "unknown") return;
  $("#sv-version").textContent = v;
  const seen = lsGet("version");
  if (seen && seen !== v) {
    $("#updver").textContent = v;
    $("#updnote").hidden = false;
    $("#upddismiss").onclick = () => { $("#updnote").hidden = true; };
  }
  lsSet("version", v);
}

/* ------------------------------------------------------------------ appearance
   Style and mode are independent (spec 10.2). A choice made in this browser
   wins; otherwise the hub's default from config.json applies. Each style but
   classic is a file in styles/, loaded only when chosen. */
// names are in the dictionary as style.<id>
const STYLES = [
  { id: "classic", group: "v1" }, { id: "8bit", group: "v1" }, { id: "phosphor", group: "v1" }, { id: "eink", group: "v1" },
  { id: "contrast", group: "access" },
  { id: "nord", group: "palette" }, { id: "gruvbox", group: "palette" }, { id: "dracula", group: "palette" },
  { id: "catppuccin", group: "palette" }, { id: "solarized", group: "palette" },
];
const STYLE_GROUPS = ["v1", "access", "palette"];   // named styles.<group> in the dictionary
const MODES = ["system", "light", "dark"];
const DENSITIES = ["compact", "comfortable", "large"];

function currentStyle() { return document.documentElement.getAttribute("data-style") || "classic"; }
function currentMode() { return document.documentElement.getAttribute("data-theme") || "system"; }
function currentDensity() { return document.documentElement.getAttribute("data-density") || "comfortable"; }

function applyStyle(id) {
  if (!STYLES.some(s => s.id === id)) id = "classic";
  const d = document.documentElement;
  let link = $("#style-css");
  if (id === "classic") {
    d.removeAttribute("data-style");
    if (link) link.remove();
  } else {
    if (!link) {
      link = document.createElement("link");
      link.rel = "stylesheet"; link.id = "style-css";
      document.head.appendChild(link);
    }
    link.href = `styles/${id}.css${buildQuery}`;
    d.setAttribute("data-style", id);
  }
  $("#btn-style").textContent = tr("key.styleNow", { style: tr("style." + id) });
}
function applyMode(m) {
  if (m === "light" || m === "dark") document.documentElement.setAttribute("data-theme", m);
  else document.documentElement.removeAttribute("data-theme");
  $("#btn-theme").textContent = tr("key.themeNow", { mode: tr("mode." + currentMode()) });
}
function applyDensity(n) {
  if (n === "compact" || n === "large") document.documentElement.setAttribute("data-density", n);
  else document.documentElement.removeAttribute("data-density");
}
// the keys change this browser only
function toggleStyle() {
  const i = STYLES.findIndex(s => s.id === currentStyle());
  const next = STYLES[(i + 1) % STYLES.length].id;
  applyStyle(next); lsSet("style", next);
}
function toggleTheme() {
  const next = MODES[(MODES.indexOf(currentMode()) + 1) % MODES.length];
  applyMode(next); lsSet("theme", next);
}
// after config.json: the hub's defaults where this browser has no choice of its own
function applyAppearanceDefaults() {
  applyStyle(lsGet("style") || cfg.style || "classic");
  applyMode(lsGet("theme") || cfg.mode || "system");
  applyDensity(lsGet("density") || cfg.density || "comfortable");
  // this screen's own ?kiosk / ?kiosk=0 wins; otherwise the hub decides, also when it turned kiosk off
  const own = lsGet("kiosk");
  document.documentElement.toggleAttribute("data-kiosk", own === "1" || (own !== "0" && cfg.kiosk === true));
  // remembered for the next visit, so the hub's look paints at once
  for (const k of ["style", "mode", "density"]) lsSet("hub." + k, cfg[k] || "");
  lsSet("hub.kiosk", cfg.kiosk === true ? "1" : "");
}

/* ------------------------------------------------------------------ kiosk
   Cycles through the nodes every kioskSec seconds (spec 10.3). */
let kioskTimer = null;
// again after a change in settings: never two timers
function startKiosk() {
  clearInterval(kioskTimer);
  kioskTimer = null;
  if (!document.documentElement.hasAttribute("data-kiosk")) return;
  kioskTimer = setInterval(() => {
    const ids = fleetNodes.filter(n => !hiddenIds().has(n.id)).map(n => n.id);
    if (ids.length < 2) return;
    const now = view === "fleet" ? -1 : ids.indexOf(currentNode || localNode);
    location.hash = "#node=" + ids[(now + 1) % ids.length];
  }, clamp(+cfg.kioskSec || 20, 5, 600) * 1000);
}
// a phone or the installed app has no keyboard or address bar to leave kiosk with: a tap (or the
// mouse moving) shows a small button for a few seconds; this screen remembers the choice, as with ?kiosk=0
let pokeTimer = null;
function pokeKiosk() {
  if (!document.documentElement.hasAttribute("data-kiosk")) return;
  document.documentElement.classList.add("poke");
  clearTimeout(pokeTimer);
  pokeTimer = setTimeout(() => document.documentElement.classList.remove("poke"), 4000);
}
function leaveKiosk() {
  lsSet("kiosk", "0");
  document.documentElement.removeAttribute("data-kiosk");
  document.documentElement.classList.remove("poke");
  if (/[?&]kiosk/.test(location.search)) {
    const u = new URL(location.href);
    u.searchParams.delete("kiosk");
    history.replaceState(null, "", u);
  }
  startKiosk();
  toast(tr("kiosk.left"));
}

/* ------------------------------------------------------------------ render: metrics */
let lastData = null;
const HISTLEN = 60;   // matches the agent's `tail -n 60`: 60 samples = 60 × INTERVAL of trend
let hist = { cpu: [], mem: [], temp: [] };
let trendFromServer = false;
function pushHist(k, v) {
  if (trendFromServer) return;   // the agent's `d.trend` is the source once we've seen it
  hist[k].push(v); if (hist[k].length > HISTLEN) hist[k].shift();
}

// the agent keeps a rolling cpu/mem/temp history and ships it in `d.trend`,
// so the sparklines are populated on the first load instead of after several
// polls. Fall back to accumulating client-side if an older agent omits it.
function seedTrend(d) {
  if (!Array.isArray(d.trend) || d.trend.length < 2) return;
  hist = {
    cpu:  d.trend.map(x => x.cpu).slice(-HISTLEN),
    mem:  d.trend.map(x => x.mem).slice(-HISTLEN),
    temp: d.trend.map(x => x.temp).filter(v => v != null).slice(-HISTLEN),
  };
  trendFromServer = true;
}

/* ------------------------------------------------------------------ fleet
   With more than one node the page opens on the fleet grid (#fleet); the tabs
   and the cards open one node's view (#node=<id>). With one node it is the
   node view, as before. Container buttons exist only for the hub's own host. */
let fleetNodes = [];
let localNode = null;
let view = "node";            // "node" | "fleet"
let currentNode = null;       // the node in the node view; null means the local node

const isLocalView = () => !currentNode || currentNode === localNode;
const nodeQuery = () => (currentNode ? "?node=" + encodeURIComponent(currentNode) : "");

// "ok", "down" (no answer: offline, or the hub is gone), "login" (the session ended) or
// "refused" (403: the hub refused this browser, a ban or a name it does not answer to)
let hubState = "ok";
// what an answer says about the hub: JSON is the hub's own; the login page (200 or 401)
// means the session ended; any other 403 (the ban page, a refused name) is a refusal; any other
// answer is a proxy saying the hub is down
function hubStateOf(r) {
  if (r.status === 401) return "login";
  if (/json/.test(r.headers.get("content-type") || "")) return "ok";
  if (r.status === 403) return "refused";
  return r.ok ? "login" : "down";
}
// the hub's JSON API, for this file and the ones loaded later. postJson: { r, j }, j the
// answer's JSON or {}; it throws only when the hub cannot be reached. getJson: the JSON, or null.
// A login page (the session ended) or a gateway's error page (the hub is gone) is no
// answer: it throws too, its message in words and .state "login" or "down", never a quiet
// "saved". The hub's own plain-text errors (500, a refused origin) are answers: r.status shows.
async function postJson(url, body) {
  const r = await fetch(url, body === undefined ? { method: "POST" }
    : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const state = hubStateOf(r);
  if (state === "login") throw Object.assign(new Error(tr("status.loggedOut")), { state });
  if (state === "down" && [502, 503, 504].includes(r.status)) throw Object.assign(new Error(tr("status.hubDown")), { state });
  return { r, j: await r.json().catch(() => ({})) };
}
async function getJson(url) {
  try {
    const r = await fetch(url);
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}
// the installed app has no reload button of its own: one in the header while the hub is out of
// reach or the session ended
function offerReload() {
  const standalone = (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
  $("#btn-reload").hidden = hubState === "ok" || !standalone;
}
function hubText() {
  return hubState === "login" ? tr("status.loggedOut") : hubState === "refused" ? tr("status.refused")
    : tr("status.hubDown") + (navigator.onLine === false ? " " + tr("status.deviceOffline") : "");
}
// nodesSeq: each load's number; an answer for an older one is dropped (never drawn over a newer one)
let nodesAt = 0, nodesSeq = 0;
async function loadNodes() {
  nodesAt = Date.now();
  const before = fleetNodes.length, seq = ++nodesSeq;
  let list, state;
  try {
    const r = await fetch("/__ctl/nodes?t=" + Date.now());
    state = hubStateOf(r);
    if (state === "ok") list = r.ok ? await r.json() : null;
  } catch (e) { state = "down"; }
  if (seq !== nodesSeq) return;
  if (!Array.isArray(list)) { hubState = state === "ok" ? "down" : state; return; }
  fleetNodes = list;
  hubState = "ok";
  const local = fleetNodes.find(n => n.local);
  localNode = local ? local.id : null;
  // the app started offline (no servers known) and the hub is back with several: the fleet
  if (before < 2 && fleetNodes.length > 1 && !location.hash) { route(); renderAlertCount(); return; }
  renderTabs();
  renderAlertCount();
}

/* alert badges (spec 10.1): per node the firing alerts that were told, their worst
   severity as the colour; the header adds them up */
const ALERT_SEV = ["critical", "warning", "info"];   // worst first
// a badge's count and severity in words, for a screen reader and a title
function badgeWords(n, sev) { return tr("alerts.badge", { n, severity: tr("alert.sev." + sev) }); }
function alertBadge(a) {
  if (!a || !(a.count > 0)) return "";
  const sev = ALERT_SEV.includes(a.worst) ? a.worst : "info";
  const words = esc(badgeWords(a.count, sev));
  return `<span class="abadge ${sev}" role="img" aria-label="${words}" title="${words}">${a.count}</span>`;
}
// servers hidden from the fleet are left out, as from its status line
function renderAlertCount() {
  const hidden = hiddenIds();
  const all = fleetNodes.filter(n => !hidden.has(n.id)).map(n => n.alerts).filter(a => a && a.count > 0);
  const sev = ALERT_SEV.find(s => all.some(a => a.worst === s));
  const n = all.reduce((t, a) => t + a.count, 0);
  const el = $("#alerts-count");
  el.className = "abadge " + (sev || "info") + (n ? "" : " hidden");
  el.textContent = n ? String(n) : "";
  // the count's words, for a screen reader and on the button the keyboard reaches
  const words = n ? badgeWords(n, sev) : "";
  if (n) { el.setAttribute("role", "img"); el.setAttribute("aria-label", words); }
  else { el.removeAttribute("role"); el.removeAttribute("aria-label"); }
  $("#btn-alerts").title = words;
}
function renderFleetIfShown() { if (view === "fleet") renderFleet(); }

function route() {
  const m = /^#node=([a-z2-7]{12})$/.exec(location.hash);
  const wasView = view, wasNode = currentNode;
  if (m && fleetNodes.some(n => n.id === m[1])) { view = "node"; currentNode = m[1]; }
  else if (location.hash === "#fleet" || (!m && fleetNodes.length > 1)) { view = "fleet"; currentNode = null; }
  else { view = "node"; currentNode = null; }
  if (view !== wasView || currentNode !== wasNode) {
    // another node: its own sparklines, containers and network history
    lastData = null; dockerData = null; netData = null;
    hist = { cpu: [], mem: [], temp: [] }; trendFromServer = false;
  }
  $("#fleet").classList.toggle("hidden", view !== "fleet");
  $("#grid").classList.toggle("hidden", view === "fleet");
  renderTabs();
  applyLayout();   // a server may have its own panel set
  renderFleetIfShown();
}

function renderTabs() {
  const tabs = $("#tabs");
  tabs.classList.toggle("hidden", fleetNodes.length < 2);
  if (fleetNodes.length < 2) return;
  const shown = view === "fleet" ? "fleet" : (currentNode || localNode);
  tabs.innerHTML = `<button data-go="fleet" class="${shown === "fleet" ? "on" : ""}">${esc(tr("tabs.fleet"))}</button>`
    + fleetNodes.map(n => `<button data-go="${esc(n.id)}" class="${shown === n.id ? "on" : ""}">`
      + `<span class="lamp ${esc(n.status)}"></span>${esc(n.name)}${alertBadge(n.alerts)}</button>`).join("");
}

function fmtVal(v, unit) { return v == null ? "–" : Math.round(v) + unit; }

/* the fleet's order (spec 10.4): hidden nodes go, pinned ones lead, then the
   chosen sort; grouped by each node's first tag when asked */
function arrangeFleet(nodes, f) {
  const rank = { offline: 0, stale: 1, waiting: 2, online: 3 };
  const keys = { cpu: s => s.cpu, mem: s => s.mem, temp: s => s.temp, disk: s => s.disk && s.disk.pct };
  const byName = (a, b) => a.name.localeCompare(b.name);
  const key = keys[f.sort];
  const value = n => (n.summary && key(n.summary) != null ? key(n.summary) : null);
  const cmp = f.sort === "status" ? (a, b) => ((rank[a.status] ?? 9) - (rank[b.status] ?? 9)) || byName(a, b)
    : key ? (a, b) => {
      const x = value(a), y = value(b);
      if (x === null || y === null) return x === y ? byName(a, b) : x === null ? 1 : -1;
      return (y - x) || byName(a, b);
    } : byName;
  const list = v => (Array.isArray(v) ? v : []);   // a hand-edited config.json may hold anything
  const hidden = new Set(list(f.hidden)), pinned = new Set(list(f.pinned));
  const shown = nodes.filter(n => !hidden.has(n.id)).sort(cmp);
  const pins = shown.filter(n => pinned.has(n.id)), rest = shown.filter(n => !pinned.has(n.id));
  if (!f.group) return shown.length ? [{ title: "", nodes: [...pins, ...rest] }] : [];
  const groups = new Map();
  for (const n of rest) {
    const t = (n.tags && n.tags[0]) || "";
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(n);
  }
  const out = pins.length ? [{ title: tr("fleet.pinned"), nodes: pins }] : [];
  for (const t of [...groups.keys()].filter(Boolean).sort()) out.push({ title: t, nodes: groups.get(t) });
  if (groups.has("")) out.push({ title: tr("fleet.untagged"), nodes: groups.get("") });
  return out;
}
// the servers hidden from the fleet (also from its status and kiosk rotation)
function hiddenIds() {
  const h = cfg.fleet && cfg.fleet.hidden;
  return new Set(Array.isArray(h) ? h.filter(x => typeof x === "string") : []);
}
// which numbers a fleet card shows
function cardNumbers() {
  const want = (cfg.fleet && Array.isArray(cfg.fleet.card) ? cfg.fleet.card : []).filter(k => CARD_KEYS.includes(k));
  return want.length ? want.slice(0, 4) : ["cpu", "mem", "temp"];
}
// the numbers a fleet card can show; their labels are card.<key> in the dictionary
const CARD_KEYS = ["cpu", "mem", "temp", "disk", "containers", "iowait", "updates", "battery"];
function cardValue(k, s) {
  if (k === "cpu" || k === "mem" || k === "iowait" || k === "battery") return fmtVal(s[k], "%");
  if (k === "temp") return fmtTemp(s.temp, true);
  if (k === "disk") return s.disk ? s.disk.pct + "%" : "–";
  // pending updates, and ↻ when the system asks for a reboot
  if (k === "updates") return [typeof s.updates === "number" ? s.updates : "", s.reboot ? tr("fleet.rebootMark") : ""].filter(String).join(" ") || "–";
  return s.containers ? `${s.running}/${s.containers}` : "–";
}

function renderFleet() {
  let html = "";
  for (const g of arrangeFleet(fleetNodes, cfg.fleet || {})) {
    if (g.title) html += `<div class="fgroup">${esc(g.title)}</div>`;
    html += g.nodes.map(fleetCard).join("");
  }
  $("#fleet").innerHTML = html;
  fleetStatus();
}
function fleetCard(n) {
  const s = n.summary || {};
  const disk = s.disk;
  const dcls = disk ? HCLS[health(disk.pct, 78, 90)] : "";
  const ago = n.lastSeen ? tr("fleet.ago", { age: fmtDur((Date.now() - n.lastSeen) / 1000) }) : "";
  const foot = n.status === "online"
    ? (disk ? `${esc(tr("fleet.disk", { mount: disk.mount }))} <span class="${dcls}">${disk.pct}%</span>` : esc(s.host && s.host.distro || ""))
    : n.status === "waiting" ? esc(tr("fleet.waiting")) : `${esc(tr("fleet.state." + n.status))} · ${esc(ago)}`;
  const cont = s.containers ? esc(tr("svc.up", { running: s.running, total: s.containers })) : "";
  // a link to the server's view that the keyboard reaches (Enter or Space opens it)
  return `<div class="panel ncard ${esc(n.status)}" data-node="${esc(n.id)}" role="link" tabindex="0">`
    + `<div class="nhead" data-state="${esc(tr("fleet.state." + n.status))}"><span class="lamp ${esc(n.status)}"></span>${esc(n.name)}${alertBadge(n.alerts)}</div>`
    + `<div class="kv">${cardNumbers().map(k => `<span><small>${esc(tr("card." + k))}</small>${cardValue(k, s)}</span>`).join("")}</div>`
    + `<div class="sparkmini">${sparkSvg(s.trend || [])}</div>`
    + (disk ? meter(disk.pct, dcls) : "")
    + `<div class="foot"><span>${foot}</span><span>${cont}</span></div></div>`;
}
function fleetStatus() {
  const hidden = hiddenIds();
  const shown = fleetNodes.filter(n => !hidden.has(n.id));
  const online = shown.filter(n => n.status === "online").length;
  const dot = $("#statusdot");
  dot.classList.remove("down", "stale");
  if (online < shown.length) dot.classList.add(shown.some(n => n.status === "offline") ? "down" : "stale");
  $("#hostname").textContent = cfg.title || "servitals";
  const count = { n: shown.length, online };
  $("#hostmeta").textContent = shown.length === 1 ? tr("head.node", count) : tr("head.nodes", count);
  // the installable app opens from its copy when the hub cannot be reached: say so
  if (hubState !== "ok") {
    dot.classList.add("down");
    $("#hostmeta").textContent = hubText()
      + (hubState === "down" && shown.length ? " · " + tr("status.lastKnown") : "");
  }
  $("#lastupdate").textContent = tr("status.fleetAt", { time: fmtTime(new Date()) });
  offerReload();
}

async function tick() {
  if (view === "fleet") { await loadNodes(); renderFleet(); loadAlertsIfOpen(); return; }
  // the tabs' lamps and badges and the header's alert count: at most every 30 s here
  if (Date.now() - nodesAt > 30000) await loadNodes();
  loadAlertsIfOpen();
  const node = currentNode;
  try {
    let r;
    try { r = await fetch((node ? `/__ctl/node/${node}` : "data.json") + "?t=" + Date.now()); }
    catch (e) { hubState = "down"; throw e; }
    hubState = hubStateOf(r);
    const d = await r.json();
    if (node !== currentNode || view !== "node") return;   // the page moved on meanwhile: not this server's
    if (!r.ok) throw new Error(d.error || "no snapshot");
    lastData = d;
    renderMetrics(d);
    showHistory();
    setStatus(d.ts);
  } catch (e) {
    setStatus(lastData ? lastData.ts : 0, true);
  }
}

function setStatus(ts, hardFail) {
  const dot = $("#statusdot");
  const age = (Date.now() - (ts || 0)) / 1000;   // ts is in milliseconds
  // tolerate the agent's own heartbeat interval (it only samples on demand)
  const budget = ((lastData && lastData.interval) || cfg.refreshSec || 60) * 2 + 120;
  let label;
  dot.classList.remove("down", "stale");
  if (hardFail && hubState !== "ok") { dot.classList.add("down"); label = hubText(); }
  else if (hardFail && !ts) { dot.classList.add("down"); label = tr("status.agentDown"); }
  else if (age > budget) { dot.classList.add("stale"); label = tr("status.stale", { age: fmtDur(age) }); }
  else { label = tr("status.online"); }
  // nothing drawn yet (the app opened offline from its copy): the header says why, not "connecting…"
  if (hardFail && !lastData) $("#hostmeta").textContent = label;
  // no snapshot ever: no time to give (not 1970)
  $("#lastupdate").textContent = ts ? label + " · " + fmtTime(new Date(ts)) : label;
  offerReload();
}

function renderMetrics(d) {
  seedTrend(d);

  // header
  if (d.host) {
    $("#hostname").textContent = d.host.name || tr("head.host");
    $("#ps1").textContent = tr("prompt.user", { host: d.host.name || tr("head.host") });
    $("#hostmeta").textContent =
      [d.host.distro, tr("head.kernel", { version: d.host.kernel }), tr("head.uptime", { time: fmtDur(d.host.uptime) })]
        .filter(Boolean).join("  ·  ");
  }

  // memory
  if (d.mem) {
    const m = d.mem, pct = m.total ? ((Number(m.used) || 0) / m.total) * 100 : 0;
    const swapPct = m.swapTotal ? (m.swapUsed / m.swapTotal) * 100 : 0;
    pushHist("mem", pct);
    const hc = HCLS[health(pct, 75, 90)];
    $("#mem-used").textContent  = fmtBytes(m.used);
    $("#mem-used").closest(".big").className = "big " + hc;
    $("#mem-total").textContent = fmtBytes(m.total);
    $("#mem-bar").innerHTML     = meter(pct, hc);
    $("#mem-spark").innerHTML = sparkSvg(hist.mem);
    $("#mem-used2").textContent = fmtBytes(m.used);
    $("#mem-cache").textContent = fmtBytes(m.cache);
    $("#mem-avail").textContent = fmtBytes(m.available);
    const sw = $("#mem-swap");
    sw.textContent = m.swapTotal ? fmtBytes(m.swapUsed) + " / " + fmtBytes(m.swapTotal) : tr("mem.swapOff");
    sw.className = "v " + (swapPct >= 25 ? "hl-red" : swapPct > 1 ? "hl-amber" : "");
    $("#mem-note").textContent = tr("mem.inUse", { pct: Math.round(pct) });
  }

  // cpu
  if (d.cpu) {
    // usage and load are optional in a snapshot: a dash, and the panels below still draw
    const c = d.cpu, usage = Number.isFinite(c.usage) ? c.usage : null;
    const load = Array.isArray(c.load) && c.load.length && c.load.every(Number.isFinite) ? c.load : null;
    const ratio = c.cores > 0 && load ? load[0] / c.cores : null;
    if (usage !== null) pushHist("cpu", usage);
    $("#cpu-pct").textContent  = usage === null ? "–" : usage;
    $("#cpu-pct").closest(".big").className = "big " + HCLS[health(usage || 0, 70, 90)];
    $("#cpu-bar").innerHTML    = meter(usage || 0);
    $("#cpu-spark").innerHTML = sparkSvg(hist.cpu);
    const lh = HL[health(ratio || 0, 1, 2)];
    $("#cpu-load").innerHTML = `<span class="${lh}">${load ? load.map(x => x.toFixed(2)).join(" / ") : "–"}</span>`;
    $("#cpu-loadn").textContent = ratio === null ? "—" : ratio.toFixed(2) + " × " + c.cores;
    $("#cpu-note").textContent = tr("cpu.threads", { n: c.cores > 0 ? c.cores : "–" });
    // an agent from before 5a sends no iowait: the row stays hidden
    $("#cpu-wait-row").classList.toggle("hidden", typeof c.iowait !== "number");
    if (typeof c.iowait === "number") $("#cpu-wait").innerHTML = waitHtml(c);
    const per = c.per || [];
    $("#cpu-cores").innerHTML = per.map(v => {
      const cls = v >= 85 ? "max" : v >= 55 ? "hot" : "";
      return `<span class="cbar ${cls}" title="${v}%"><i data-h="${clamp(v, 2, 100)}"></i></span>`;
    }).join("");
    $("#cpu-cores-wrap").classList.toggle("hidden", !per.length);
  }

  // pressure: the kernel's own measure of waiting, shown in the cpu panel
  $("#cpu-psi-row").classList.toggle("hidden", !d.pressure);
  if (d.pressure) $("#cpu-psi").innerHTML = pressureHtml(d.pressure);

  // thermal
  if (d.temp) {
    const t = d.temp, pkg = t.package;
    if (pkg != null) pushHist("temp", pkg);
    const hc = HCLS[pkg == null ? "ok" : health(pkg, 70, 85)];
    $("#temp-pkg").textContent = pkg != null ? fmtTemp(pkg).replace("°", "") : "—";
    $("#temp-unit").textContent = tr("temp.package", { unit: tempUnit() });
    $("#temp-pkg").closest(".big").className = "big " + hc;
    const tp = pkg != null ? tempPct(pkg) : 0;
    $("#temp-bar").innerHTML = meter(tp, hc).replace(/<span class="pct">.*?<\/span>/,
      `<span class="pct">${pkg != null ? fmtTemp(pkg) : "--"}</span>`);
    $("#temp-spark").innerHTML = sparkSvg(hist.temp.map(tempPct));
    if (hist.temp.length) {
      const lo = Math.min(...hist.temp), hi = Math.max(...hist.temp);
      const av = hist.temp.reduce((a, b) => a + b, 0) / hist.temp.length;
      $("#temp-range").textContent = tr("temp.rangeValue", { lo: fmtTemp(lo), hi: fmtTemp(hi), avg: fmtTemp(av) });
    }
    const sensors = (t.sensors || []).map(s => ({ label: String(s.label || "–"), value: s.value }));
    const cores = sensors.filter(s => /core/i.test(s.label));
    $("#temp-cores").textContent = cores.length
      ? cores.map(s => s.label.replace(/^Core /, "c") + " " + fmtTemp(s.value)).join("  ")
      : sensors.map(s => s.label + " " + fmtTemp(s.value)).join("  ");
  }

  // storage
  if (d.disks) {
    $("#disks").innerHTML = d.disks.map(dk => {
      const meta = (cfg.disks && cfg.disks[dk.mount]) || {};
      const name = esc(meta.label || diskLabel(dk.mount));
      const kind = esc(dk.model
        ? dk.model + " · " + (dk.rotational ? tr("disk.hdd") : tr("disk.ssd"))
        : (dk.fstype || dk.source || ""));
      const warn = meta.warn ? ` <span class="dwarn">⚠ ${esc(meta.warn)}</span>` : "";
      if (dk.mounted === false) {
        return `<div class="disk"><div class="dtop">
          <span class="dname">${name} <span class="muted">${esc(dk.mount)}</span></span>
          <span class="v hl-amber">${esc(tr("disk.notMounted"))}</span></div>${warn ? `<div class="dmodel">${warn}</div>` : ""}</div>`;
      }
      const cls = HCLS[health(dk.pct, 78, 90)];
      const freePct = dk.size ? (dk.avail / dk.size) * 100 : 100;
      const freeCls = freePct < 5 ? "hl-red" : freePct < 10 ? "hl-amber" : "dfree";
      return `<div class="disk">
        <div class="dtop">
          <span class="dname">${name} <span class="muted">${esc(dk.mount)}</span></span>
          <span class="v">${fmtBytes(dk.used)} / ${fmtBytes(dk.size)}</span>
        </div>
        ${meter(dk.pct, cls)}
        <div class="dmodel">${kind} <span class="${freeCls}">· ${esc(tr("disk.free", { size: fmtBytes(dk.avail) }))}</span>${diskIo(dk, d.io)}${warn}</div>
      </div>`;
    }).join("");
  }

  // network
  if (d.net) {
    const n = d.net;
    $("#net-iface").textContent = n.iface || "";
    $("#net-rx-rate").textContent = fmtRate(n.rateRx);
    $("#net-tx-rate").textContent = fmtRate(n.rateTx);

    const trow = (label, o, withAvg) => `<tr>`
      + `<td>${esc(label)}</td>`
      + `<td class="rx">${fmtBytes(o.rx)}</td>`
      + `<td class="tx">${fmtBytes(o.tx)}</td>`
      + `<td>${fmtBytes(o.rx + o.tx)}</td>`
      + `<td class="rx">${withAvg ? fmtRate(o.avgRx) : "—"}</td>`
      + `<td class="tx">${withAvg ? fmtRate(o.avgTx) : "—"}</td>`
      + `</tr>`;
    // without vnStat only the live rate is known
    $("#net-tbody").innerHTML = [[tr("net.today"), n.today, true], [tr("net.month"), n.month, true], [tr("net.allTime"), n.total, false]]
      .filter(([, o]) => o).map(([label, o, avg]) => trow(label, o, avg)).join("");

    const now = new Date();
    const dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const frac = (now.getDate() - 1 + now.getHours() / 24) / dim;
    $("#net-est").textContent = !n.month ? tr("net.liveOnly")
      : frac > 0.02 ? tr("net.projected", { size: fmtBytes((n.month.rx + n.month.tx) / frac) }) : "";

    netData = n;
    renderNetBars();
  }
  const shown = panelSet(currentNode || localNode).panels;
  $("[data-panel=network]").classList.toggle("hidden",
    !d.net || shown.network === false);

  // processes: the busiest and the largest (an older agent sends none: the panel hides)
  if (d.processes) {
    $("#procs-cpu").innerHTML = procRows(d.processes.cpu, p => fmtShare(p.cpuPct));
    $("#procs-mem").innerHTML = procRows(d.processes.mem, p => fmtBytes(p.rss));
  }

  // system: updates, reboot, failed units (Debian and Ubuntu hosts, and any with systemd)
  if (d.ubuntu) {
    const sys = systemHtml(d.ubuntu);
    $("#sys-updates").innerHTML = sys.updates;
    $("#sys-reboot").innerHTML = sys.reboot;
    $("#sys-reboot").title = sys.rebootTitle;
    $("#sys-failed").innerHTML = sys.failed;
    $("#sys-units").innerHTML = sys.units;
  }

  // hardware: fans, voltages, the battery (most servers have some of these, many none)
  const hw = hardwareHtml(d);
  $("#hw-body").innerHTML = hw;

  // docker — stash and render (sort / expand handled separately)
  if (d.docker) { dockerData = d.docker; renderDocker(); } else dockerData = null;

  // a node without a group: hide its panel, never keep the previous node's
  for (const [panel, group] of [["mem", "mem"], ["cpu", "cpu"], ["temp", "temp"], ["storage", "disks"], ["docker", "docker"], ["procs", "processes"], ["system", "ubuntu"]]) {
    const el = $(`[data-panel=${panel}]`);
    if (el) el.classList.toggle("hidden", !d[group] || shown[panel] === false);
  }
  $("[data-panel=hw]").classList.toggle("hidden", !hw || shown.hw === false);
}

// a toggle button: lit, and pressed for a screen reader
function setPressed(el, on) { el.classList.toggle("on", on); el.setAttribute("aria-pressed", String(on)); }

/* ------------------------------------------------------------------ network bars */
let netData = null;
let netView = "30d";            // "30d" | "24h"
function renderNetBars() {
  const n = netData;
  if (!n) return;
  $$(".nvtoggle").forEach(s => setPressed(s, s.dataset.v === netView));
  // vnStat's fields, each optional: a bar without them is empty, not "undefined"
  const rows = ((netView === "24h" ? n.hours : n.days) || []).map(x => ({
    title: String(x.title ?? ""), label: String(x.label ?? ""), rx: Number(x.rx) || 0, tx: Number(x.tx) || 0 }));
  const peak = Math.max(...rows.map(x => x.rx + x.tx), 1);
  $("#net-bars").innerHTML = rows.map(x =>
    `<span class="d" data-t="${esc(x.title)}" data-rx="${x.rx}" data-tx="${x.tx}">`
    + `<span class="up" data-h="${((x.tx / peak) * 100).toFixed(2)}"></span>`
    + `<span class="dn" data-h="${((x.rx / peak) * 100).toFixed(2)}"></span></span>`).join("");
  if (!rows.length) { $("#net-days-range").textContent = ""; return; }
  const busy = rows.reduce((a, x) => (x.rx + x.tx) > (a.rx + a.tx) ? x : a);
  const sep = ' <span class="muted">|</span> ';
  $("#net-days-range").innerHTML =
    `${esc(tr("net.peak"))}${sep}${esc(busy.label)}${sep}`
    + `<span class="rx">&#8595;&nbsp;${fmtBytes(busy.rx)}</span> `
    + `<span class="tx">&#8593;&nbsp;${fmtBytes(busy.tx)}</span> `
    + `<span class="v">${fmtBytes(busy.rx + busy.tx)}</span>`;
}

/* ------------------------------------------------------------------ docker panel */
let dockerData = null;
let svcSort = "mem";
let svcExpanded = false;
let ctlAllowed = false;         // container start/stop/restart/logs available to this client
const SVC_LIMIT = 10;
const esc = s => String(s).replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));

function portainerLink(c) {
  const base = (cfg.portainerUrl || "").replace(/\/$/, "");
  if (!/^https?:\/\//i.test(base) || !c.id) return "";   // only real http(s) URLs
  const ep = +cfg.portainerEndpoint || 1;
  return `<a class="sb" href="${esc(base)}/#!/${ep}/docker/containers/${esc(c.id)}" target="_blank" rel="noopener">${esc(tr("svc.portainer"))}</a>`;
}
function ctlButtons(c) {
  if (!ctlAllowed || !isLocalView()) return "";
  const p = portainerLink(c);
  const run = c.state === "running";
  return `<div class="svc-ctl">`
    + (run
        ? `<button class="sb" data-a="restart">${esc(tr("svc.restart"))}</button>`
          + `<button class="sb stop" data-a="stop">${esc(tr("svc.stop"))}</button>`
        : `<button class="sb start" data-a="start">${esc(tr("svc.start"))}</button>`)
    + p
    + `<button class="sb" data-a="logs">${esc(tr("svc.logs"))}</button>`
    + `</div>`;
}
const CPUCLS = { ok: "cpu-ok", warn: "cpu-hot", crit: "cpu-max" };
// default disk name when config.json has no label: "/" is "system", else the last path part
function diskLabel(mount) {
  if (mount === "/") return tr("disk.system");
  const parts = String(mount).split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(mount);
}

function cpuClass(cpu) { return CPUCLS[health(cpu || 0, 50, 80)]; }

function renderDocker() {
  const list = dockerData;
  if (!list) return;
  const up = list.filter(c => c.state === "running");
  const totMem = up.reduce((s, c) => s + (c.mem || 0), 0);
  const totCpu = up.reduce((s, c) => s + (c.cpu || 0), 0);
  const haveStats = up.some(c => c.mem != null);
  const maxMem = Math.max(...up.map(c => c.mem || 0), 1);

  $("#docker-note").textContent = tr("svc.up", { running: up.length, total: list.length })
    + (haveStats ? ` · ${fmtBytes(totMem)} · ${tr("svc.cpu", { pct: totCpu.toFixed(0) })}` : "")
    + (!isLocalView() ? " · " + tr("svc.hubOnly") : ctlAllowed ? "" : " · " + tr("svc.lanOnly"));
  $$(".svsort").forEach(s => setPressed(s, s.dataset.s === svcSort));
  const ctl = ctlAllowed && isLocalView();
  $("#docker-list").classList.toggle("ctl", ctl);
  const openNames = new Set($$(".svc.open", $("#docker-list")).map(el => el.dataset.name));
  // the redraw replaces the rows: the button the keyboard is on gets the focus back
  const act = document.activeElement, actRow = act && act.closest ? act.closest("#docker-list .svc") : null;
  const keep = actRow ? { name: actRow.dataset.name, a: act.dataset.a } : null;

  const running = up.slice().sort((a, b) => svcSort === "cpu"
    ? (b.cpu || 0) - (a.cpu || 0) : (b.mem || 0) - (a.mem || 0));
  const others = list.filter(c => c.state !== "running");   // always shown
  const shown = svcExpanded ? running : running.slice(0, SVC_LIMIT);
  const hidden = running.length - shown.length;

  const row = c => {
    let cd = "idle";
    if (c.state === "running") cd = c.health === "unhealthy" ? "warn" : "up";
    else if (c.state === "exited" || c.state === "dead") cd = "down";
    const name = `<span class="sname"><span class="cd ${cd}"></span>${esc(c.name)}</span>`;
    const stats = (c.state === "running" && c.mem != null);
    const memRel = stats ? (c.mem / maxMem) * 100 : 0;      // vs the biggest container
    const memCls = HL[health(c.mem || 0, 5e8, 2e9)];
    const cpuHl  = HL[health(c.cpu || 0, 50, 80)];
    const open = openNames.has(c.name) ? " open" : "";
    const main = stats
      ? name
        + `<span class="scpubar${(c.cpu || 0) > 0.5 ? "" : " flat"}"><i data-w="${(c.cpu || 0) > 0.5 ? clamp(c.cpu, 1, 100) : 0}"></i></span>`
        + `<span class="scpu ${cpuHl}">${c.cpu == null ? "–" : c.cpu.toFixed(c.cpu < 10 ? 1 : 0) + "%"}</span>`
        + `<span class="smem ${memCls}" title="${esc(tr("svc.memTitle", { pct: memRel.toFixed(0) }))}">${fmtBytes(c.mem)}</span>`
      : name + `<span class="sstate">${esc(c.state)}</span>`;
    return `<div class="svc ${cpuClass(c.cpu)}${open}" data-name="${esc(c.name)}" `
      + `title="${esc(c.name)} — ${esc(c.status || "")}">`
      // with controls, the row is a button that shows them (a keyboard reaches it)
      + (ctl ? `<button type="button" class="svc-main" aria-expanded="${open ? "true" : "false"}">${main}</button>` : `<div class="svc-main">${main}</div>`)
      + ctlButtons(c)
      + `</div>`;
  };
  $("#docker-list").innerHTML = [...shown, ...others].map(row).join("");
  if (keep) {
    const r = $$("#docker-list .svc").find(el => el.dataset.name === keep.name);
    const b = r && $(keep.a ? `button[data-a="${keep.a}"]` : "button.svc-main", r);
    if (b) b.focus();
  }

  const more = $("#svc-more");
  if (!svcExpanded && hidden > 0) {
    more.textContent = tr("svc.more", { n: hidden }); more.classList.remove("hidden");
  } else if (svcExpanded && running.length > SVC_LIMIT) {
    more.textContent = tr("svc.less"); more.classList.remove("hidden");
  } else {
    more.classList.add("hidden");
  }
}

/* ------------------------------------------------------------------ dialogs
   keyboard-modal: the focus moves in when one opens, Tab stays inside the one on top, and the
   focus goes back to what opened it when it closes */
const DIALOGS = ["#confirm-overlay", "#logs-overlay", "#alerts-overlay", "#overlay"];   // the one on top first
const dlgOpener = {};
const isOpen = sel => $(sel).classList.contains("open");
// focus: what gets the focus (else the dialog itself, so a phone's keyboard stays down)
function openDialog(sel, focus) {
  const ov = $(sel);
  if (!ov.classList.contains("open")) dlgOpener[sel] = document.activeElement;
  ov.classList.add("open");
  if (focus || !ov.contains(document.activeElement)) (focus || $(".modal", ov)).focus();
}
function closeDialog(sel) {
  if (!isOpen(sel)) return;
  $(sel).classList.remove("open");
  const back = dlgOpener[sel];
  delete dlgOpener[sel];
  if (back && back.isConnected && typeof back.focus === "function") back.focus();
}
const FOCUSABLE = "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])";
// Tab in an open dialog: from its last control to its first, and back with Shift
function trapTab(e) {
  const sel = DIALOGS.find(isOpen);
  if (!sel) return;
  const modal = $(sel + " .modal"), at = document.activeElement;
  const els = $$(FOCUSABLE, modal).filter(el => !el.disabled && el.getClientRects().length);
  const first = els[0], last = els[els.length - 1];
  if (!first) { e.preventDefault(); modal.focus(); }
  else if (!modal.contains(at) || (e.shiftKey ? at === first || at === modal : at === last)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  }
}

/* container actions */
function toast(msg, isErr) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = isErr ? "show err" : "show";
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.className = "", 2600);
}
let confirmResolve = null;
function confirmDialog(msg, { title = tr("dlg.confirm"), note = "", yes = tr("dlg.confirm"), danger = false } = {}) {
  $("#confirm-title").textContent = title;
  $("#confirm-msg").innerHTML = esc(msg) + (note ? `<span class="cq">${esc(note)}</span>` : "");
  const y = $("#confirm-yes");
  y.textContent = yes;
  y.classList.toggle("danger", danger);
  openDialog("#confirm-overlay", y);
  return new Promise(res => { confirmResolve = res; });
}
// before a dialog with unsaved edits closes
const confirmDiscard = () => confirmDialog(tr("dlg.discardQ"), { title: tr("dlg.discardTitle"), yes: tr("dlg.discard"), danger: true });
function closeConfirm(v) {
  closeDialog("#confirm-overlay");
  const r = confirmResolve; confirmResolve = null;
  if (r) r(v);
}

async function containerAction(name, action, btn) {
  if (action === "stop" && !await confirmDialog(tr("svc.stopQ", { name }), {
    title: tr("svc.stopTitle"), yes: tr("svc.stopYes", { name }), danger: true, note: tr("svc.stopNote"),
  })) return;
  if (btn) { btn.disabled = true; }
  const verb = tr("svc.act." + action);   // the id is for the API; people read the word
  try {
    const { r, j } = await postJson(`/__ctl/container/${encodeURIComponent(name)}/${action}${nodeQuery()}`);
    if (!r.ok) { toast(j.error || tr("svc.failedCode", { action: verb, status: r.status }), true); return; }
    toast(tr("svc.done", { name, action: verb }));
    refreshNow();                       // pick up the new state
  } catch (e) {
    toast(tr("svc.failed", { action: verb }), true);
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function showLogs(name) {
  $("#logs-title").textContent = tr("logs.of", { name });
  $("#logs-body").textContent = tr("logs.loading");
  openDialog("#logs-overlay");
  try {
    const r = await fetch(`/__ctl/container/${encodeURIComponent(name)}/logs${nodeQuery()}`);
    const txt = await r.text();
    $("#logs-body").textContent = r.ok ? (txt || tr("logs.empty")) : tr("logs.error", { text: txt });
    const b = $("#logs-body"); b.scrollTop = b.scrollHeight;
  } catch (e) {
    $("#logs-body").textContent = tr("logs.failed");
  }
}

/* ------------------------------------------------------------------ render: clocks */
// an empty clocks or weather panel says what it is for, with the way to settings
const addInSettings = (none, section) => `<p class="empty muted">${esc(none)} `
  + `<button type="button" class="linkbtn addset" data-goto="${section}">${esc(tr("panel.addInSettings"))}</button></p>`;
function renderClocks() {
  const host = $("#clocks");
  host.innerHTML = (cfg.clocks || []).map((c, i) =>
    `<div class="clock" data-i="${i}"><div class="cl">${esc(c.label)}</div>
     <div class="ct">--:--:--</div><div class="cdte"></div></div>`).join("") || addInSettings(tr("clock.none"), "clocks");
  tickClocks();
}
// settings, opened at one section, its first field focused
function openSettingsAt(section) {
  openSettings().then(() => {
    const first = section === "clocks" ? $("#clk-label") : $("#wx-search");
    if (!isOpen("#overlay")) return;
    first.scrollIntoView({ block: "center" });
    first.focus();
  });
}
function tickClocks() {
  const now = new Date();
  $("#headclock").textContent = fmtTime(now);
  $("#headdate").textContent = now.toLocaleDateString(undefined,
    { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  $$("#clocks .clock").forEach(el => {
    const c = cfg.clocks[+el.dataset.i];
    if (!c) return;
    try {
      el.querySelector(".ct").textContent =
        fmtTime(now, c.tz);
      el.querySelector(".cdte").textContent =
        now.toLocaleDateString("en-GB", { timeZone: c.tz, weekday: "short", day: "numeric", month: "short" });
    } catch (e) { el.querySelector(".ct").textContent = tr("clock.badTz"); }
  });
}

/* ------------------------------------------------------------------ render: weather */
// weather codes: an icon each; their names are wx.<code> in the dictionary
const WMO = {
  0: "☀️", 1: "\u{1f324}️", 2: "⛅", 3: "☁️", 45: "\u{1f32b}️", 48: "\u{1f32b}️",
  51: "\u{1f326}️", 53: "\u{1f326}️", 55: "\u{1f327}️", 61: "\u{1f327}️", 63: "\u{1f327}️", 65: "\u{1f327}️",
  71: "\u{1f328}️", 73: "\u{1f328}️", 75: "❄️", 80: "\u{1f326}️", 81: "\u{1f327}️", 82: "⛈️",
  95: "⛈️", 96: "⛈️", 99: "⛈️"
};
// the last forecast drawn, for the places it was drawn for; wxSeq: only the newest ask paints
let wxCache = { at: 0, html: "", places: "" }, wxSeq = 0;

// a forecast day's short name; a date that does not parse is a dash
function forecastDay(iso) {
  const n = new Date(iso + "T12:00").getDay();
  return Number.isNaN(n) ? "–" : tr("day." + n);
}
async function renderWeather(force) {
  const host = $("#weather");
  const locs = cfg.weather || [];
  const seq = ++wxSeq, places = JSON.stringify(locs);
  if (!locs.length) { host.innerHTML = addInSettings(tr("wx.none"), "weather"); return; }
  if (!force && Date.now() - wxCache.at < 10 * 60 * 1000 && wxCache.html && wxCache.places === places) { host.innerHTML = wxCache.html; return; }
  try {
    const parts = await Promise.all(locs.map(async l => {
      const u = `https://api.open-meteo.com/v1/forecast?latitude=${l.latitude}&longitude=${l.longitude}`
        + `&current=temperature_2m,apparent_temperature,weather_code`
        + `&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=4`;
      const r = await (await fetch(u)).json();
      const code = r.current.weather_code;
      const w = code in WMO ? [WMO[code], tr("wx." + code)] : ["\u{1f321}️", ""];
      const d = r.daily;
      const fc = (d.time || []).slice(1, 4).map((iso, i) => {
        const n = i + 1, fw = WMO[d.weather_code[n]] || "";
        const day = forecastDay(iso);
        return `<span class="fc"><span class="fcd">${esc(day)}</span> ${fw}
          <span class="fct">${fmtTemp(d.temperature_2m_max[n])}<span class="fcl">${fmtTemp(d.temperature_2m_min[n])}</span></span></span>`;
      }).join("");
      return `<div class="wc">
        <div class="wnow">
          <span class="wicon">${w[0]}</span>
          <span>
            <span class="wname">${esc(l.name)}</span> <span class="wtemp">${fmtTemp(r.current.temperature_2m)}</span><br>
            <span class="wsub">${esc(w[1])} · ${esc(tr("wx.feels", { temp: fmtTemp(r.current.apparent_temperature) }))}
            · ${esc(tr("wx.hiLo", { hi: fmtTemp(d.temperature_2m_max[0]), lo: fmtTemp(d.temperature_2m_min[0]) }))}</span>
          </span>
        </div>
        <div class="wfc">${fc}</div>
      </div>`;
    }));
    if (seq !== wxSeq) return;
    wxCache = { at: Date.now(), html: parts.join(""), places };
    host.innerHTML = wxCache.html;
  } catch (e) {
    if (seq !== wxSeq) return;
    wxCache.at = 0;   // asked again next time, never drawn from the cache
    host.innerHTML = `<span class="muted">${esc(tr("wx.unavailable"))}</span>`;
  }
}

/* ------------------------------------------------------------------ loop
   The agent only samples on demand (it wakes on the /__ctl/refresh trigger),
   so the page drives the cadence: one refresh on load, then every refreshSec
   while the tab is visible. When it's hidden nothing polls, and the agent
   falls back to its own slow INTERVAL heartbeat. */
let loopTimer = null, clockTimer = null, wxTimer = null, cfgTimer = null;

function scheduleLoop() {
  clearInterval(loopTimer);
  loopTimer = setInterval(() => { if (!document.hidden) refreshNow(true); },
                          (cfg.refreshSec || 60) * 1000);
}
function startLoop() { scheduleLoop(); refreshNow(true); }

function startTimers() {
  stopTimers();                    // idempotent — never stack intervals
  scheduleLoop();
  clockTimer = setInterval(tickClocks, 1000);
  wxTimer    = setInterval(() => renderWeather(), 60 * 1000);
  cfgTimer = setInterval(recheckConfig, 5 * 60 * 1000);
}
function stopTimers() {
  [loopTimer, clockTimer, wxTimer, cfgTimer].forEach(clearInterval);
  loopTimer = clockTimer = wxTimer = cfgTimer = null;
}

let refreshing = false;
async function refreshNow(silent) {
  if (!silent) {
    alertsAt = 0;                                 // asked for by hand: the alerts view too
    const dot = $("#statusdot");
    dot.classList.remove("flash"); void dot.offsetWidth; dot.classList.add("flash");
  }
  if (refreshing) return;
  refreshing = true;
  await tick();                                   // show the current snapshot first
  if (view === "fleet") {
    try { await fetch("/__ctl/refresh?node=all", { method: "POST" }); } catch (e) {}
    await new Promise(r => setTimeout(r, 2500));  // agents answer a wake within about 2 s
    await tick();
    refreshing = false;
    return;
  }
  const before = lastData ? lastData.ts : 0;
  try { await fetch("/__ctl/refresh" + nodeQuery(), { method: "POST" }); } catch (e) {}
  // then poll until the agent publishes one newer than that (or give up ~7 s)
  for (let i = 0; i < 14; i++) {
    await new Promise(r => setTimeout(r, 500));
    await tick();
    if (lastData && lastData.ts > before) break;
  }
  refreshing = false;
}

// a screen waking (a kiosk's too) checks config.json at once, not 5 minutes later
function onVisibility() {
  if (document.hidden) stopTimers();
  else { startTimers(); recheckConfig(); tickClocks(); renderWeather(); refreshNow(true); }
}
document.addEventListener("visibilitychange", onVisibility);

/* ------------------------------------------------------------------ settings, loaded on first use (spec 10.5) */
let whoUser = "";
let panelFor = "all";   // "all" or a node id
// a load still under way when settings are closed (esc, [s]) opens nothing
let settingsSeq = 0;
// closing without saving puts back what was saved (an import, the panels shown), after asking
// when something was changed (settings.js: settingsChanged, restoreSettings)
async function closeSettings() {
  settingsSeq++;
  if (!isOpen("#overlay")) return;
  if (settingsChanged() && !await confirmDiscard()) return;
  restoreSettings();
  closeDialog("#overlay");
}
/* ------------------------------------------------------------------ files loaded on first use (spec 10.5)
   One promise per file; a failure forgets it, so the next use tries again. A file that ran
   is never added twice (its declarations would clash): only its setup runs again. */
const lazy = {};
// this build's id, checked by boot.js: files loaded later carry it too (see there)
const buildQuery = window.svBuildQuery || "";
function lazyScript(src, init) {
  lazy[src] = lazy[src] || new Promise((ok, fail) => {
    const setup = () => {
      if (typeof window[init] !== "function") throw new Error(src);
      window[init](); ok();
    };
    if (typeof window[init] === "function") return setup();
    const s = document.createElement("script");
    s.src = src + buildQuery;
    s.onload = () => { try { setup(); } catch (e) { fail(e); } };
    s.onerror = () => fail(new Error(src));
    document.head.appendChild(s);
  }).catch(e => { delete lazy[src]; throw e; });
  return lazy[src];
}

function showHistory() {
  const panel = $("[data-panel=hist]");
  if (view !== "node" || !panel || panel.classList.contains("hidden")) return;
  lazyScript("js/history.js", "initHistory").then(() => loadHistory(), () => {});
}

function openAlerts() {
  openDialog("#alerts-overlay");
  alertsAt = Date.now();   // loaded here: the next tick need not ask again
  return lazyScript("js/alerts.js", "initAlerts").then(() => loadAlerts(),
    () => { $("#alerts-body").textContent = tr("alerts.openFailed"); toast(tr("alerts.openFailed"), true); });
}
// edits not saved (rules, a new channel) are dropped only when the person says so
async function closeAlerts() {
  if (!isOpen("#alerts-overlay")) return;
  if (typeof alertsChanged === "function" && alertsChanged()) {
    if (!await confirmDiscard()) return;
    forgetAlertEdits();
  }
  closeDialog("#alerts-overlay");
}
/* the refresh ticks (up to 15 a refresh) ask an open alerts view again at most every 30 s:
   a redraw each tick would cost a fetch each and take the focus off its buttons */
let alertsAt = 0;
function loadAlertsIfOpen() {
  if (!$("#alerts-overlay").classList.contains("open") || typeof loadAlerts !== "function") return;
  if (Date.now() - alertsAt < 30000) return;
  alertsAt = Date.now();
  loadAlerts();
}

function openSettings() {
  const seq = ++settingsSeq;
  return lazyScript("js/settings.js", "initSettings").then(() => { if (seq === settingsSeq) showSettings(); },
    () => toast(tr("set.openFailed"), true));
}

/* ------------------------------------------------------------------ keys */
function onKey(e) {
  // in a field keys are typing; only Escape still closes what is open (not one ending an input method's composition)
  if (e.isComposing) return;
  if (e.key === "Tab") { trapTab(e); return; }
  if (["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName) && e.key !== "Escape") return;
  if ($("#confirm-overlay").classList.contains("open")) {
    if (e.key === "Escape") closeConfirm(false);
    // a focused cancel or close answers Enter itself: only the page or confirm confirms
    if (e.key === "Enter" && (e.target === document.body || e.target.id === "confirm-yes")) { e.preventDefault(); closeConfirm(true); }
    return;
  }
  if ($("#alerts-overlay").classList.contains("open")) {
    if (e.key === "a" || e.key === "Escape") closeAlerts();
    return;
  }
  if (e.key === "s") { e.preventDefault(); $("#overlay").classList.contains("open") ? closeSettings() : openSettings(); }
  if (e.key === "t") toggleTheme();
  if (e.key === "y") toggleStyle();
  if (e.key === "r") { e.preventDefault(); refreshNow(); }
  if (e.key === "f" && fleetNodes.length > 1) location.hash = "#fleet";
  if (e.key === "a") { e.preventDefault(); $("#alerts-overlay").classList.contains("open") ? closeAlerts() : openAlerts(); }
  if (e.key === "Escape") { closeSettings(); closeAlerts(); closeDialog("#logs-overlay"); }
}

/* ------------------------------------------------------------------ boot */
(async function () {
  applyStrings(document);
  await loadConfig();
  $("#ps1").textContent = tr("prompt.user", { host: cfg.title || tr("head.host") });
  $("#temp-unit").textContent = tr("temp.package", { unit: tempUnit() });   // before the first snapshot too
  applyConfig();
  tickClocks();
  await loadNodes();
  route();
  window.addEventListener("hashchange", () => { route(); refreshNow(true); });
  startKiosk();
  $("#tabs").onclick = e => {
    const b = e.target.closest("button[data-go]");
    if (b) location.hash = b.dataset.go === "fleet" ? "#fleet" : "#node=" + b.dataset.go;
  };
  $("#fleet").onclick = e => {
    const c = e.target.closest(".ncard[data-node]");
    if (c) location.hash = "#node=" + c.dataset.node;
  };
  $("#fleet").onkeydown = e => {
    const c = e.target.closest(".ncard[data-node]");
    if (c && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); location.hash = "#node=" + c.dataset.node; }
  };
  // each panel's hide button, after its title (the dictionary's words are in by now)
  for (const panel of $$("#grid > .panel[data-panel]")) {
    const name = tr("panel." + panel.dataset.panel), b = document.createElement("button");
    Object.assign(b, { type: "button", className: "phide", textContent: tr("panel.hide"), title: tr("panel.hideLabel", { panel: name }) });
    b.dataset.hide = panel.dataset.panel;
    b.setAttribute("aria-label", b.title);
    $("h2", panel).appendChild(b);
  }
  $("#grid").addEventListener("click", e => {
    const hide = e.target.closest("button[data-hide]"), go = e.target.closest("button[data-goto]");
    if (hide) hidePanel(hide.dataset.hide);
    if (go) openSettingsAt(go.dataset.goto);
  });
  $("#kiosk-exit").onclick = leaveKiosk;
  for (const ev of ["pointerdown", "pointermove", "keydown"]) document.addEventListener(ev, pokeKiosk, { passive: true });
  startTimers();
  refreshNow(true);       // a fresh sample for the first view, not a stale data.json

  $("#btn-settings").onclick = openSettings;
  $("#btn-alerts").onclick = openAlerts;
  $("#alerts-close").onclick = closeAlerts;
  $("#settings-close").onclick = closeSettings;
  $("#btn-theme").onclick = toggleTheme;
  $("#btn-style").onclick = toggleStyle;
  $("#btn-refresh").onclick = () => refreshNow();
  $("#btn-reload").onclick = () => location.reload();
  $("#svc-more").onclick = () => { svcExpanded = !svcExpanded; renderDocker(); };
  $$(".svsort").forEach(s => s.onclick = () => { svcSort = s.dataset.s; renderDocker(); });
  $("#overlay").onclick = e => { if (e.target === $("#overlay")) closeSettings(); };

  // container controls: is this client allowed?
  try {
    const w = await (await fetch("/__ctl/whoami")).json();
    ctlAllowed = !!w.controls;
    whoUser = w.user || "";
    applyVersion(w.version);
  } catch (e) { ctlAllowed = false; }
  if (dockerData) renderDocker();

  $("#docker-list").addEventListener("click", e => {
    const btn = e.target.closest("button.sb");
    if (btn) {
      const name = btn.closest(".svc")?.dataset.name;
      const a = btn.dataset.a;
      if (!name || !a) return;
      if (a === "logs") showLogs(name);
      else containerAction(name, a, btn);
      return;
    }
    // click the row (not a link) to reveal / hide its controls
    if (e.target.closest("a")) return;
    const main = e.target.closest("button.svc-main");
    if (main) {
      const row = main.parentElement, wasOpen = row.classList.contains("open");
      for (const el of $$(".svc", $("#docker-list"))) {   // one open at a time
        const open = el === row && !wasOpen;
        el.classList.toggle("open", open);
        const b = $("button.svc-main", el);
        if (b) b.setAttribute("aria-expanded", String(open));
      }
    }
  });
  $("#logs-close").onclick = () => closeDialog("#logs-overlay");
  $("#logs-overlay").onclick = e => { if (e.target === $("#logs-overlay")) closeDialog("#logs-overlay"); };
  $("#confirm-yes").onclick = () => closeConfirm(true);
  $("#confirm-no").onclick = () => closeConfirm(false);
  $("#confirm-x").onclick = () => closeConfirm(false);
  $("#confirm-overlay").onclick = e => { if (e.target === $("#confirm-overlay")) closeConfirm(false); };

  // network bar tooltip + 30d/24h toggle
  const tip = $("#nettip");
  $("#net-bars").addEventListener("mousemove", e => {
    const d = e.target.closest(".d");
    if (!d) { tip.classList.remove("show"); return; }
    const rx = +d.dataset.rx, tx = +d.dataset.tx;
    tip.innerHTML = `<div class="nd">${esc(d.dataset.t)}</div>`
      + `<span class="rx">↓ ${fmtBytes(rx)}</span>  <span class="tx">↑ ${fmtBytes(tx)}</span>`
      + `  <span class="muted">= ${fmtBytes(rx + tx)}</span>`;
    tip.classList.add("show");
    const r = tip.getBoundingClientRect();
    let x = e.clientX + 12, y = e.clientY - r.height - 10;
    if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 12;
    if (y < 8) y = e.clientY + 16;
    tip.style.left = x + "px"; tip.style.top = y + "px";
  });
  $("#net-bars").addEventListener("mouseleave", () => tip.classList.remove("show"));
  $$(".nvtoggle").forEach(s => s.onclick = () => { netView = s.dataset.v; renderNetBars(); });

  // the installable app (spec 10.3): browsers allow a service worker over HTTPS (and on this machine)
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("sw.js").catch(() => {});
  // logging out leaves no copy of the page behind
  $(".logout-form").addEventListener("submit", () => { if (window.caches) caches.keys().then(keys => keys.forEach(k => caches.delete(k))); });

  document.addEventListener("keydown", onKey);
})();
