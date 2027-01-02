// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
// a page from before an upgrade lacks what this file uses (app.js's helpers): load the new one
if (typeof postJson !== "function") location.reload();
/* the settings panel and the login form: loaded by openSettings() in app.js */
/* ------------------------------------------------------------------ settings UI */
const COMMON_TZ = ["UTC",
  "America/Chicago","America/Denver","America/Los_Angeles","America/Mexico_City","America/New_York",
  "America/Sao_Paulo","America/Toronto",
  "Africa/Cairo","Africa/Johannesburg","Africa/Lagos",
  "Asia/Bangkok","Asia/Dubai","Asia/Hong_Kong","Asia/Jakarta","Asia/Jerusalem","Asia/Karachi",
  "Asia/Kolkata","Asia/Muscat","Asia/Shanghai","Asia/Singapore","Asia/Tehran","Asia/Tokyo",
  "Australia/Sydney","Pacific/Auckland",
  "Europe/Berlin","Europe/Istanbul","Europe/London","Europe/Madrid","Europe/Moscow","Europe/Paris"];

// settings export: a .json file to download (cfg never holds the hub's _managed list: applyManaged)
function exportSettings() {
  const url = URL.createObjectURL(new Blob([JSON.stringify(cfg, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url; a.download = "servitals-settings.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);   // some browsers start the download after click returns
  toast(tr("set.exportNote"));
}

// a chosen file: too large is refused before it is read; nothing is saved until the person presses save
async function importFile(f) {
  if (f.size > 512 * 1024) return toast(tr("set.importBig"), true);
  const r = importSettings(await f.text().catch(() => ""), fleetNodes);
  if (!r.ok) return toast(r.error, true);
  cfg = deepMerge(structuredClone(DEFAULTS), r.cfg);
  applyManaged(); fixPanelOrder();
  showSettings();
  toast(r.skipped.length ? tr("set.importedSkipped", { keys: r.skipped.join(", ") }) : tr("set.imported"));
}

// settings import: an exported file back in, known settings only, each of the right kind;
// nodes: the servers the hub knows, for pinned and hidden written by name
function importSettings(text, nodes = []) {
  if (typeof text !== "string" || text.length > 512 * 1024) return { ok: false, error: tr("set.importBig") };
  let obj;
  try { obj = JSON.parse(text); } catch (e) { return { ok: false, error: tr("set.importNotJson") }; }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, error: tr("set.importNotSettings") };
  const kinds = { title: "string", favicon: "string", portainerUrl: "string", style: "string", mode: "string",
                  density: "string", refreshSec: "number", kioskSec: "number", kiosk: "boolean", portainerEndpoint: "number",
                  weather: "array", clocks: "array", panelOrder: "array",
                  panels: "object", panelSize: "object", nodePanels: "object", units: "object", fleet: "object", disks: "object" };
  const kindOf = v => Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
  const UNSAFE = ["__proto__", "constructor", "prototype"];
  // nested objects: own keys only, never the ones that reach Object.prototype
  const plain = o => Object.fromEntries(Object.entries(o).filter(([k]) => !UNSAFE.includes(k))
    .map(([k, v]) => [k, kindOf(v) === "object" ? plain(v) : v]));
  const words = v => (Array.isArray(v) ? v.filter(x => typeof x === "string") : undefined);
  // pinned and hidden hold ids; a name of exactly one known server becomes its id, anything else stays as written
  const idOf = x => {
    if (nodes.some(n => n.id === x)) return x;
    const named = nodes.filter(n => n.name === x);
    return named.length === 1 ? named[0].id : x;
  };
  // a list of places or clocks keeps only the entries the panels can draw
  const entries = (list, ok) => list.filter(x => kindOf(x) === "object" && ok(x)).map(plain);
  const clean = {
    weather: w => entries(w, x => typeof x.name === "string" && Number.isFinite(x.latitude) && Number.isFinite(x.longitude)),
    clocks: c => entries(c, x => typeof x.label === "string" && typeof x.tz === "string"),
    fleet: f => Object.fromEntries(Object.entries(f).map(([k, v]) =>
      [k, k === "pinned" || k === "hidden" ? words(v)?.map(idOf) : k === "card" ? words(v) : k === "sort" && typeof v === "string" ? v
        : k === "group" && typeof v === "boolean" ? v : undefined]).filter(([, v]) => v !== undefined)),
    nodePanels: n => plain(Object.fromEntries(Object.entries(n).filter(([, v]) => kindOf(v) === "object" && kindOf(v.panels) === "object"))),
  };
  const out = {}, skipped = [];
  for (const [k, v] of Object.entries(obj)) {
    if (!Object.prototype.hasOwnProperty.call(kinds, k)) { skipped.push(k); continue; }
    if (kindOf(v) !== kinds[k]) return { ok: false, error: tr("set.importKind", { key: k, kind: tr("set.kind." + kinds[k]) }) };
    out[k] = clean[k] ? clean[k](v) : kinds[k] === "object" ? plain(v) : v;
  }
  return { ok: true, cfg: out, skipped };
}

// what the servers section shows now, saved or not
function readServersForm() {
  const rows = $$("#cfg-servers .srv");
  return {
    sort: $("#cfg-f-sort").value, group: $("#cfg-f-group").checked,
    card: $$("#cfg-f-card input:checked").map(i => i.value),
    pinned: rows.filter(r => $(".srv-pin", r).checked).map(r => r.dataset.id),
    hidden: rows.filter(r => $(".srv-hide", r).checked).map(r => r.dataset.id),
    names: Object.fromEntries(rows.map(r => [r.dataset.id, { name: $(".srv-name", r).value, tags: $(".srv-tags", r).value }])),
  };
}
// a card shows 4 numbers at most: with 4 ticked the others cannot be, and say why
// (a conf.d file that manages them leaves them as markManaged() set them)
function capCards() {
  if (managedPaths().includes("fleet.card")) return;
  const boxes = $$("#cfg-f-card input");
  const full = boxes.filter(b => b.checked).length >= 4;
  for (const b of boxes) {
    const off = full && !b.checked;
    b.disabled = off;
    b.title = off ? tr("set.cardMax") : "";
  }
}
// settings → servers: fleet order and card numbers, and one row per server.
// keep: redraw for a changed server list without losing what the person has not saved yet
function renderServers({ keep = false } = {}) {
  const drawn = keep && $$("#cfg-servers .srv").length > 0;
  const f = drawn ? readServersForm() : { ...(cfg.fleet || {}), card: cardNumbers(), names: {} };
  const list = v => (Array.isArray(v) ? v : []);
  $("#cfg-f-sort").value = f.sort || "name";
  $("#cfg-f-group").checked = !!f.group;
  const cards = list(f.card);
  $("#cfg-f-card").innerHTML = CARD_KEYS.map(k => `<label class="check"><input type="checkbox" value="${k}"`
    + `${cards.includes(k) ? " checked" : ""}> <span>${esc(tr("set.card." + k))}</span></label>`).join("");
  capCards();
  const pinned = new Set(list(f.pinned)), hidden = new Set(list(f.hidden));
  const typed = (n, k, saved) => (f.names[n.id] ? f.names[n.id][k] : saved);
  const byFile = ` disabled title="${esc(tr("set.managedName"))}"`;
  $("#cfg-servers").innerHTML = fleetNodes.map(n => `<div class="srv" data-id="${esc(n.id)}" data-managed="${esc((n.managed || []).join(" "))}">`
    + `<input type="text" class="srv-name" value="${esc(typed(n, "name", n.name))}" maxlength="64" aria-label="${esc(tr("set.srvName", { name: n.name }))}"`
    + `${(n.managed || []).includes("name") ? byFile : ""}>`
    + `<input type="text" class="srv-tags" value="${esc(typed(n, "tags", (n.tags || []).join(", ")))}" placeholder="${esc(tr("set.srvTagsPh"))}" aria-label="${esc(tr("set.srvTags", { name: n.name }))}"`
    + `${(n.managed || []).includes("tags") ? byFile : ""}>`
    + `<label class="check"><input type="checkbox" class="srv-pin"${pinned.has(n.id) ? " checked" : ""}> <span>${esc(tr("set.srvPin"))}</span></label>`
    + `<label class="check"><input type="checkbox" class="srv-hide"${hidden.has(n.id) ? " checked" : ""}> <span>${esc(tr("set.srvHide"))}</span></label>`
    + (n.local ? `<span class="local">${esc(tr("set.srvThisHub"))}</span>` : `<button class="srv-revoke">${esc(tr("set.srvRevoke"))}</button>`)
    + `</div>`).join("");
  markManaged();
}
async function saveServer(row) {
  // a field a conf.d file manages is never sent (the hub would refuse the whole change)
  const managed = (row.dataset.managed || "").split(" ");
  const body = {};
  if (!managed.includes("name")) body.name = $(".srv-name", row).value;
  if (!managed.includes("tags")) body.tags = $(".srv-tags", row).value.split(/[\s,]+/).map(t => t.toLowerCase()).filter(Boolean);
  let r, j;
  try { ({ r, j } = await postJson(`/__ctl/node/${row.dataset.id}`, body)); } catch (e) { return toast(tr("set.srvNotSaved"), true); }
  if (!r.ok) return toast(j.error || tr("set.srvNotSaved"), true);
  toast(tr("set.srvSaved"));
  await loadNodes();
}
async function revokeServer(row) {
  const name = $(".srv-name", row).value;
  const ok = await confirmDialog(tr("set.revokeQ", { name }), { title: tr("set.revokeTitle"), yes: tr("set.srvRevoke"), danger: true,
    note: tr("set.revokeNote") });
  if (!ok) return;
  let r, j;
  try { ({ r, j } = await postJson(`/__ctl/node/${row.dataset.id}/revoke`)); } catch (e) { return toast(tr("set.revokeFailed"), true); }
  if (!r.ok) return toast(j.error || tr("set.revokeFailed"), true);
  toast(tr("set.revoked", { name }));
  await loadNodes();
  route();   // the page may have been showing that server
  renderServers({ keep: true });
  drawPanelCfg();
}

function showSettings() {
  $("#tzlist").innerHTML = COMMON_TZ.map(t => `<option value="${t}">`).join("");
  drawWeatherCfg();
  drawClockCfg();
  drawPanelCfg();
  $("#cfg-name").value = cfg.title || "";
  $("#fav-preview").src = cfg.favicon || $("#favicon").href;
  $("#fav-emoji").value = "";
  // a time out of range (a hand-edited config.json) shows as it would be saved, so it never blocks a save
  $("#cfg-refresh").value = clamp(Math.round(+cfg.refreshSec || 60), 5, 900);
  $("#acct-user").value = whoUser;
  // each list starts with the hub's default, chosen while this browser has no look of its own
  const look = (sel, key, hubWord, current, options) => {
    const c = lookChoice(key, hubWord);
    $(sel).innerHTML = c.first + options;
    $(sel).value = c.own ? current : "";
  };
  look("#cfg-style", "style", "style." + (STYLES.some(x => x.id === cfg.style) ? cfg.style : "classic"), currentStyle(),
    STYLE_GROUPS.map(g => `<optgroup label="${esc(tr("styles." + g))}">`
      + STYLES.filter(x => x.group === g).map(x => `<option value="${x.id}">${esc(tr("style." + x.id))}</option>`).join("")
      + "</optgroup>").join(""));
  look("#cfg-mode", "theme", "mode." + (MODES.includes(cfg.mode) ? cfg.mode : "system"), currentMode(),
    MODES.map(m => `<option value="${m}">${esc(tr("mode." + m))}</option>`).join(""));
  look("#cfg-density", "density", "density." + (DENSITIES.includes(cfg.density) ? cfg.density : "comfortable"), currentDensity(),
    DENSITIES.map(n => `<option value="${n}">${esc(tr("density." + n))}</option>`).join(""));
  for (const k of Object.keys(LOOK_NOW)) $("#cfg-def-" + k).checked = false;
  $("#cfg-kiosk").checked = !!cfg.kiosk;
  $("#cfg-kiosksec").value = clamp(Math.round(+cfg.kioskSec || 20), 5, 600);
  for (const [k, v] of Object.entries(units())) $("#cfg-u-" + k).value = v;
  renderServers();
  const opening = !isOpen("#overlay");
  loadNodes().then(() => {
    renderServers({ keep: true });
    // the servers drawn are no change of the person's: what was saved reads as the rows show it
    // (in their order, without a server that is gone)
    if (!settingsSaved || !$$("#cfg-servers .srv").length) return;
    const base = JSON.parse(settingsForm), saved = settingsSaved.fleet || {}, ids = fleetNodes.map(n => n.id);
    const rows = l => ids.filter(id => (Array.isArray(l) ? l : []).includes(id));
    base.fleet = { ...base.fleet, pinned: rows(saved.pinned), hidden: rows(saved.hidden) };
    settingsForm = JSON.stringify(base);
    drawDirty();
  });
  markManaged();
  $("#acct-msg").textContent = "";
  drawPush();
  // drawn again while open (an import): what to go back to stays what was saved
  if (opening) markSettingsSaved(); else drawDirty();
  openDialog("#overlay");
}

/* unsaved changes: settings remember cfg as it was saved (when they opened, or at a save) and the
   form as it then read; closing without saving puts cfg back (app.js: closeSettings) */
let settingsSaved = null, settingsForm = "";
function markSettingsSaved() {
  settingsSaved = structuredClone(cfg);
  settingsForm = JSON.stringify(formSettings());
  drawDirty();
}
function settingsChanged() { return !!settingsSaved && JSON.stringify(formSettings()) !== settingsForm; }
function restoreSettings() {
  if (!settingsSaved) return;
  const places = JSON.stringify(cfg.weather);
  cfg = settingsSaved;
  settingsSaved = null;
  applyConfig(JSON.stringify(cfg.weather) !== places);
}
// the save bar says when something is not saved yet; the edits of one event (a click, then its
// change) are compared once
let dirtyQueued = false;
function drawDirty() {
  if (dirtyQueued) return;
  dirtyQueued = true;
  queueMicrotask(() => {
    dirtyQueued = false;
    const on = settingsChanged();
    $("#cfg-dirty").classList.toggle("hidden", !on);
    $("#cfg-save").classList.toggle("primary", on);
  });
}

// the parts of a look, each with what this browser shows now; each can become everyone's default
const LOOK_NOW = { style: currentStyle, mode: currentMode, density: currentDensity };
// the "hub default" entry of a look's list (hubWord: the dictionary key of the hub's value),
// and whether this browser has a look of its own (key: its name in this browser's storage)
function lookChoice(key, hubWord) {
  return { first: `<option value="">${esc(tr("set.lookHub", { look: tr(hubWord) }))}</option>`, own: !!lsGet(key) };
}
// a look picked in this browser, or "" to follow the hub's default again
function setOwnLook(key, value) {
  if (value) lsSet(key, value); else lsDel(key);
  applyAppearanceDefaults();
}

/* ------------------------------------------------------------------ notifications on this device (spec 8.5)
   Web Push needs HTTPS and a service worker; on iPhone and iPad also the app on the home
   screen (iOS 16.4 or later). The hub's public key comes from GET /__ctl/push. */
const b64uBytes = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
// "https" (plain HTTP), "unsupported", or "ok"
function pushSupport() {
  if (!window.isSecureContext) return "https";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || typeof Notification === "undefined") return "unsupported";
  return "ok";
}
// a name for this device in the hub's list: the system and the browser (product names)
function deviceLabel() {
  const ua = navigator.userAgent || "";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  const br = /Firefox\//.test(ua) ? "Firefox" : /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  return [os, br].filter(Boolean).join(" ") || "browser";
}
// the worker's registration, or an error after 5 s (no worker: a private window, blocked storage)
async function pushSub() {
  const reg = await Promise.race([navigator.serviceWorker.ready,
    new Promise((ok, fail) => setTimeout(() => fail(new Error("no service worker")), 5000))]);
  return { reg, sub: await reg.pushManager.getSubscription() };
}
// a device's id in the hub's list: the first 12 hex of its endpoint's SHA-256
async function endpointId(endpoint) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}
async function removeDevice(id) {
  try {
    await postJson("/__ctl/push/unsubscribe", { endpoint: id });
  } catch (e) { toast(tr("push.failed"), true); }
  await drawPush();
}
async function drawPush() {
  const s = pushSupport();
  $("#push-guide").classList.toggle("hidden", s !== "https");
  $("#push-on").classList.add("hidden");
  $("#push-off").classList.add("hidden");
  if (s === "https") { $("#push-msg").textContent = tr("push.needHttps"); return; }
  if (s !== "ok") { $("#push-msg").textContent = tr("push.unsupported"); return; }
  if (Notification.permission === "denied") { $("#push-msg").textContent = tr("push.denied"); return; }
  let sub = null;
  try { sub = (await pushSub()).sub; } catch (e) { $("#push-msg").textContent = tr("push.unsupported"); return; }
  const info = await getJson("/__ctl/push");
  const devices = info && Array.isArray(info.devices) ? info.devices : [];
  // on only when the hub lists this browser's subscription too (keys renewed, a device gone:
  // off, so "enable" makes a new one)
  const mine = sub ? await endpointId(sub.endpoint) : "";
  const on = !!sub && devices.some(d => d.id === mine);
  $("#push-msg").textContent = on ? tr("push.onHere") : tr("push.offHere");
  $("#push-on").classList.toggle("hidden", on);
  $("#push-off").classList.toggle("hidden", !on);
  $("#push-devices").innerHTML = devices.map(d => `<div class="pushdev"><span>${esc(d.label || "?")} · ${esc(d.service)} · ${esc(alertWhen(d.created))}`
    + `${d.id === mine ? " " + esc(tr("push.thisDevice")) : ""}</span><button data-device="${esc(d.id)}">${esc(tr("push.remove"))}</button></div>`).join("");
}
async function enablePush() {
  try {
    if (await Notification.requestPermission() !== "granted") { $("#push-msg").textContent = tr("push.denied"); return; }
    // the hub's key first: without it the subscription this browser has stays
    const info = await getJson("/__ctl/push");
    if (!info || typeof info.publicKey !== "string") throw new Error("no key");
    const { reg, sub: old } = await pushSub();
    if (old) {   // made with keys the hub may no longer have: renew, and the hub forgets the old one
      await postJson("/__ctl/push/unsubscribe", { endpoint: old.endpoint }).catch(() => {});
      await old.unsubscribe();
    }
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uBytes(info.publicKey) });
    const { r } = await postJson("/__ctl/push/subscribe", { subscription: sub.toJSON(), label: deviceLabel() });
    if (!r.ok) throw new Error(String(r.status));
    toast(tr("push.enabled"));
  } catch (e) { toast(tr("push.failed"), true); }
  await drawPush();
}
async function disablePush() {
  try {
    const { sub } = await pushSub();
    if (sub) {
      await postJson("/__ctl/push/unsubscribe", { endpoint: sub.endpoint });
      await sub.unsubscribe();
    }
  } catch (e) { toast(tr("push.failed"), true); }
  await drawPush();
}

/* ------------------------------------------------------------------ login
   Name and password live in the hub (admin.json). Changing them needs the
   current password and logs out every other session. */
async function saveAccount() {
  const msg = $("#acct-msg");
  const user = $("#acct-user").value.trim();
  const password = $("#acct-new").value;
  // what is missing, before the hub would only say the password is wrong
  if (!password && (!user || user === whoUser)) { msg.textContent = tr("set.loginNothing"); return; }
  if (!$("#acct-current").value) { msg.textContent = tr("set.loginNeedCurrent"); $("#acct-current").focus(); return; }
  if (password !== $("#acct-new2").value) { msg.textContent = tr("set.loginDiffer"); return; }
  let r, d;
  try { ({ r, j: d } = await postJson("/__ctl/account", { current: $("#acct-current").value, user, password })); }
  // an ended session says so (postJson's words); otherwise the hub is out of reach
  catch (e) {
    const loggedOut = e.state === "login";
    msg.textContent = loggedOut ? e.message : tr("set.loginUnreachable");
    return;
  }
  if (!r.ok) { msg.textContent = d.error || tr("set.loginNotSaved"); return; }
  whoUser = d.user;
  ["#acct-current", "#acct-new", "#acct-new2"].forEach(sel => { $(sel).value = ""; });
  msg.textContent = tr("set.loginSaved", { user: d.user });
}

// every session ends, this one too (the hub raises the login generation)
async function logoutEverywhere() {
  const msg = $("#acct-msg");
  if (!await confirmDialog(tr("set.logoutAllQ"), { title: tr("set.logoutAll"), yes: tr("set.logoutAll"), danger: true, note: tr("set.logoutAllNote") })) return;
  let r, d;
  try { ({ r, j: d } = await postJson("/__ctl/logout-all", {})); }
  catch (e) {
    const loggedOut = e.state === "login";
    msg.textContent = loggedOut ? e.message : tr("set.loginUnreachable");
    return;
  }
  if (!r.ok) { msg.textContent = tr("set.logoutAllFailed", { error: d.error || r.status }); return; }
  if (window.caches) await caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k)))).catch(() => {});
  location.href = "/";
}

/* panels: order (drag, or the up and down buttons) is shared; which panels show
   and their sizes can be one server's own (spec 10.4) */
let dragPanel = null;
const editedSet = () => panelSet(panelFor === "all" ? null : panelFor);
// a server's own set starts as a copy of the shared one, on its first change
function ownSet() {
  if (panelFor === "all") return panelSet(null);
  cfg.nodePanels = cfg.nodePanels || {};
  if (!cfg.nodePanels[panelFor]) cfg.nodePanels[panelFor] = structuredClone(panelSet(null));
  return cfg.nodePanels[panelFor];
}
function drawPanelFor() {
  const sel = $("#cfg-p-for");
  sel.innerHTML = `<option value="all">${esc(tr("set.panelsAll"))}</option>` + fleetNodes.map(n =>
    `<option value="${esc(n.id)}">${esc(cfg.nodePanels && cfg.nodePanels[n.id] ? tr("set.panelsOwn", { name: n.name }) : n.name)}</option>`).join("");
  if (panelFor !== "all" && !fleetNodes.some(n => n.id === panelFor)) panelFor = "all";
  sel.value = panelFor;
  $("#cfg-p-reset").classList.toggle("hidden", !(panelFor !== "all" && cfg.nodePanels && cfg.nodePanels[panelFor]));
}
// the word beside a panel's show box
const visWord = on => on ? tr("set.panelShown") : tr("set.panelHidden");
function drawPanelCfg() {
  const host = $("#cfg-panels");
  const set = editedSet();
  const orderManaged = managedPaths().includes("panelOrder");
  drawPanelFor();
  host.innerHTML = cfg.panelOrder.map(p => {
    const name = tr("panel." + p);
    const on = set.panels[p] !== false;
    const sz = (set.panelSize && set.panelSize[p]) || "normal";
    const opt = s => `<option value="${s}" ${sz === s ? "selected" : ""}>${esc(tr("size." + s))}</option>`;
    return `<div class="pcf ${on ? "" : "off"}" draggable="${orderManaged ? "false" : "true"}" data-p="${p}">
      <span class="grip">⠿</span>
      <span class="pn">${esc(name)}</span>
      <button data-up aria-label="${esc(tr("set.panelUp", { panel: name }))}">&uarr;</button><button data-down aria-label="${esc(tr("set.panelDown", { panel: name }))}">&darr;</button>
      <select data-sz aria-label="${esc(tr("set.panelSize", { panel: name }))}">${opt("normal")}${opt("wide")}${opt("full")}</select>
      <label><input type="checkbox" data-vis ${on ? "checked" : ""} aria-label="${esc(tr("set.panelShowOn", { panel: name }))}"> <span data-vis-word>${esc(visWord(on))}</span></label>
    </div>`;
  }).join("");
  const reorder = (from, to) => {
    if (from < 0 || to < 0 || to >= cfg.panelOrder.length || from === to) return;
    cfg.panelOrder.splice(to, 0, cfg.panelOrder.splice(from, 1)[0]);
    drawPanelCfg();
  };
  const move = (p, by) => { const from = cfg.panelOrder.indexOf(p); if (from >= 0) reorder(from, from + by); };
  $$(".pcf", host).forEach(row => {
    row.ondragstart = e => {
      if (orderManaged) return;
      dragPanel = row.dataset.p; e.dataTransfer.effectAllowed = "move";
    };
    row.ondragover  = e => { e.preventDefault(); row.classList.add("drag-over"); };
    row.ondragleave = () => row.classList.remove("drag-over");
    row.ondrop = e => {
      e.preventDefault(); row.classList.remove("drag-over");
      if (orderManaged) return;
      reorder(cfg.panelOrder.indexOf(dragPanel), cfg.panelOrder.indexOf(row.dataset.p));
    };
    row.querySelector("[data-up]").onclick = () => move(row.dataset.p, -1);
    row.querySelector("[data-down]").onclick = () => move(row.dataset.p, 1);
    row.querySelector("[data-vis]").onchange = e => {
      ownSet().panels[row.dataset.p] = e.target.checked;
      row.classList.toggle("off", !e.target.checked);
      row.querySelector("[data-vis-word]").textContent = visWord(e.target.checked);
      drawPanelFor();
    };
    row.querySelector("[data-sz]").onchange = e => {
      const set = ownSet();
      (set.panelSize = set.panelSize || {})[row.dataset.p] = e.target.value;
      drawPanelFor();
    };
  });
  markManaged();
}

function drawWeatherCfg() {
  $("#cfg-weather").innerHTML = (cfg.weather || []).map((l, i) =>
    `<div class="item"><span class="txt">${esc(l.name)} <span class="muted">(${(+l.latitude).toFixed(2)}, ${(+l.longitude).toFixed(2)})</span></span>
     <button type="button" class="rm" data-wxrm="${i}" aria-label="${esc(tr("set.remove", { name: l.name }))}">x</button></div>`).join("") || `<span class="muted">${esc(tr("set.none"))}</span>`;
  $$("[data-wxrm]").forEach(b => b.onclick = () => { cfg.weather.splice(+b.dataset.wxrm, 1); drawWeatherCfg(); });
}
function drawClockCfg() {
  $("#cfg-clocks").innerHTML = (cfg.clocks || []).map((c, i) =>
    `<div class="item"><span class="txt">${esc(c.label)} <span class="muted">${esc(c.tz)}</span></span>
     <button type="button" class="rm" data-clkrm="${i}" aria-label="${esc(tr("set.remove", { name: c.label }))}">x</button></div>`).join("") || `<span class="muted">${esc(tr("set.none"))}</span>`;
  $$("[data-clkrm]").forEach(b => b.onclick = () => { cfg.clocks.splice(+b.dataset.clkrm, 1); drawClockCfg(); });
}

async function wxSearch() {
  const q = $("#wx-search").value.trim();
  if (!q) return;
  $("#wx-results").textContent = tr("set.wxSearching");
  try {
    const r = await (await fetch(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=6`)).json();
    const res = (r.results || [])
      .filter(x => Number.isFinite(x.latitude) && Number.isFinite(x.longitude))
      .map(x => ({
        name: x.name + (x.admin1 ? ", " + x.admin1 : "") + (x.country_code ? " (" + x.country_code + ")" : ""),
        country: x.country || "", latitude: +x.latitude, longitude: +x.longitude,
      }));
    $("#wx-results").innerHTML = res.length
      ? res.map((x, i) => `<button type="button" data-i="${i}">${esc(x.name)} <span class="muted">· ${esc(x.country)}</span></button>`).join("")
      : `<span class="muted">${esc(tr("set.wxNoMatch"))}</span>`;
    $$("#wx-results button[data-i]").forEach(el => el.onclick = () => {
      const { name, latitude, longitude } = res[+el.dataset.i];
      cfg.weather.push({ name, latitude, longitude });
      $("#wx-results").innerHTML = ""; $("#wx-search").value = "";
      drawWeatherCfg();
    });
  } catch (e) { $("#wx-results").textContent = tr("set.wxFailed"); }
}

// the settings the form holds now: cfg (the panels, places, clocks and icon change it as they are
// edited) with the fields read at save
function formSettings() {
  const c = structuredClone(cfg);
  c.title = $("#cfg-name").value.trim() || "servitals";
  c.refreshSec = clamp(+$("#cfg-refresh").value || 60, 5, 900);
  // this browser's look becomes everyone's default only when asked, each part on its own
  for (const [k, now] of Object.entries(LOOK_NOW)) {
    if ($("#cfg-def-" + k).checked) c[k] = now();
  }
  c.kiosk = $("#cfg-kiosk").checked;
  c.kioskSec = clamp(+$("#cfg-kiosksec").value || 20, 5, 600);
  c.units = Object.fromEntries(Object.keys(UNIT_CHOICES).map((k) => [k, $("#cfg-u-" + k).value]));
  const form = readServersForm(), drawn = $$("#cfg-servers .srv").length > 0, prev = cfg.fleet || {};
  c.fleet = {
    sort: form.sort, group: form.group, card: form.card.slice(0, 4),
    // without the server list (the hub did not answer) keep what was saved
    pinned: drawn ? form.pinned : prev.pinned || [],
    hidden: drawn ? form.hidden : prev.hidden || [],
  };
  return c;
}

async function saveSettings() {
  // a number out of its range is not quietly changed: the field says so, and nothing is saved
  for (const el of [$("#cfg-refresh"), $("#cfg-kiosksec")]) {
    if (el.checkValidity()) continue;
    el.focus();
    toast(tr("set.range", { field: el.closest(".field").querySelector("span").textContent, min: el.min, max: el.max }), true);
    return;
  }
  const was = !!cfg.kiosk, wasSec = cfg.kioskSec;
  cfg = formSettings();
  // whoever turns kiosk on for everyone keeps the controls in this browser
  if (cfg.kiosk && !was && lsGet("kiosk") === null) lsSet("kiosk", "0");
  settingsSaved = null;   // saved: closing has nothing to put back or ask about
  applyConfig();
  if (cfg.kiosk !== was || cfg.kioskSec !== wasSec) startKiosk();
  startLoop();
  closeSettings();
  // for everyone when the hub takes it, else in this browser
  await persistConfig();
}

// back to the hub's settings, after asking: this browser's own copy is gone at once, so there is
// nothing left to save and closing keeps the reset
async function resetSettings() {
  if (!await confirmDialog(tr("set.resetQ"), { title: tr("set.resetTitle"), yes: tr("set.reset"), danger: true, note: tr("set.resetNote") })) return;
  lsDel("cfg");
  cfg = structuredClone(DEFAULTS);
  applyManaged(); fixPanelOrder();
  applyConfig(); startKiosk(); startLoop();
  showSettings();
  markSettingsSaved();
  toast(tr("set.resetDone"));
}

// wiring for the settings controls, once, when this file has loaded
function initSettings() {
  $("#acct-save").onclick = saveAccount;
  $("#acct-everywhere").onclick = logoutEverywhere;
  $("#push-on").onclick = enablePush;
  $("#push-off").onclick = disablePush;
  $("#push-devices").onclick = e => { const b = e.target.closest("button[data-device]"); if (b) removeDevice(b.dataset.device); };
  $("#cfg-p-for").onchange = e => { panelFor = e.target.value; drawPanelCfg(); };
  $("#cfg-p-reset").onclick = () => { delete cfg.nodePanels[panelFor]; drawPanelCfg(); };
  $("#cfg-servers").addEventListener("change", e => {
    if (e.target.matches(".srv-name, .srv-tags")) saveServer(e.target.closest(".srv"));
  });
  $("#cfg-servers").addEventListener("click", e => {
    if (e.target.matches(".srv-revoke")) revokeServer(e.target.closest(".srv"));
  });
  $("#cfg-style").onchange = e => setOwnLook("style", e.target.value);
  $("#cfg-mode").onchange = e => setOwnLook("theme", e.target.value);
  $("#cfg-density").onchange = e => setOwnLook("density", e.target.value);
  $("#wx-add").onclick = wxSearch;
  $("#wx-search").onkeydown = e => { if (e.key === "Enter") wxSearch(); };
  $("#clk-add").onclick = () => {
    const label = $("#clk-label").value.trim(), tz = $("#clk-tz").value.trim();
    if (!label || !tz) return;
    try { new Date().toLocaleString("en-GB", { timeZone: tz }); } catch (e) { alert(tr("set.clockBadTz")); return; }
    cfg.clocks.push({ label, tz });
    $("#clk-label").value = ""; $("#clk-tz").value = "";
    drawClockCfg();
  };
  $("#cfg-save").onclick = saveSettings;
  $("#cfg-reset").onclick = resetSettings;
  $("#cfg-export").onclick = exportSettings;
  $("#cfg-f-card").onchange = capCards;
  // the save bar follows every edit (after the control's own handler has changed cfg)
  for (const ev of ["input", "change", "click", "drop"]) $("#overlay").addEventListener(ev, drawDirty);

  // import: fills the form; nothing is saved until the person presses save
  $("#cfg-import").onclick = () => $("#cfg-import-file").click();
  $("#cfg-import-file").onchange = e => {
    const f = e.target.files[0]; e.target.value = "";
    if (f) importFile(f);
  };

  // favicon / name widgets
  $("#fav-upload").onclick = () => $("#fav-file").click();
  $("#fav-file").onchange = e => {
    const f = e.target.files[0]; if (!f) return;
    if (f.size > 200 * 1024) { toast(tr("set.iconTooBig"), true); return; }
    const rd = new FileReader();
    rd.onload = () => { cfg.favicon = rd.result; $("#fav-preview").src = rd.result; drawDirty(); };
    rd.readAsDataURL(f);
  };
  $("#fav-emoji").oninput = e => {
    const em = e.target.value.trim();
    if (!em) return;
    const c = document.createElement("canvas"); c.width = c.height = 64;
    const x = c.getContext("2d");
    x.font = "52px serif"; x.textAlign = "center"; x.textBaseline = "middle";
    x.fillText(em, 32, 36);
    cfg.favicon = c.toDataURL("image/png");
    $("#fav-preview").src = cfg.favicon;
  };
  $("#fav-clear").onclick = () => {
    cfg.favicon = ""; $("#fav-emoji").value = "";
    $("#fav-preview").src = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
  };
}
