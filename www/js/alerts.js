// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
// a page from before an upgrade lacks what this file uses (app.js's helpers): load the new one
if (typeof postJson !== "function") location.reload();
/* the alerts view (spec 8, 10.1): what is firing, the mutes still running and the last
   events, from GET /__ctl/alerts; a rule or a node is muted (and unmuted) with POST
   /__ctl/alerts/mute. Its second tab edits the rules (spec 8.1): the defaults' thresholds,
   times and severities, rules of one's own, and per-server or per-tag overrides, from GET
   and POST /__ctl/alerts/rules. Its third tab sets where alerts go (spec 8.3, 8.4): the
   channels, quiet hours and the digest's time, from GET and POST /__ctl/alerts/channels,
   with a test per channel. Loaded by openAlerts() in app.js on first use. */
let alertsSeq = 0;
// each rule's name (a rule of one's own) and metric, from GET /__ctl/alerts: { id: { name?, metric } }
let alertRuleInfo = {};
const DEFAULT_METRIC = { disk_full: "disk.used", disk_critical: "disk.used", memory: "mem", cpu: "cpu", temperature: "temp",
  failed_units: "failed_units", security_updates: "security_updates" };

// a rule in words: the default rules from the dictionary (disk_full is alert.rule.diskFull),
// one's own by its name, any other by its id
function ruleLabel(id) {
  const k = String(id).replace(/_([a-z])/g, (m, c) => c.toUpperCase());
  if (STRINGS["alert.rule." + k]) return tr("alert.rule." + k);
  const info = alertRuleInfo[id];
  return info && info.name ? info.name : id;
}
// an alert's value in its metric's unit; true-or-false metrics show none
function alertValue(rule, v) {
  if (v == null || !Number.isFinite(Number(v))) return "";
  const m = (alertRuleInfo[rule] && alertRuleInfo[rule].metric) || DEFAULT_METRIC[rule];
  if (m === "disk.used" || m === "mem" || m === "cpu") return fmtShare(v);
  if (m === "temp") return fmtTemp(v, true);
  if (m === "failed_units" || m === "security_updates") return String(v);
  return "";
}
// the severities as select options, worst first
const SEV_OPTS = ALERT_SEV.map(s => [s, tr("alert.sev." + s)]);
const sevTag = sev => `<span class="asev ${esc(sev)}">${esc(tr("alert.sev." + (ALERT_SEV.includes(sev) ? sev : "info")))}</span>`;
const alertWhat = a => esc(a.name || ruleLabel(a.rule)) + (a.sub ? ` <span class="asub">${esc(a.sub)}</span>` : "");

// the whole view from one answer of GET /__ctl/alerts
function alertsHtml(d, names) {
  const firing = (Array.isArray(d.firing) ? d.firing : []).slice()
    .sort((a, b) => (ALERT_SEV.indexOf(a.severity) - ALERT_SEV.indexOf(b.severity)) || (b.firedAt || 0) - (a.firedAt || 0));
  // how long each has fired, by the hub's clock (its now; a browser's clock may be off)
  const now = Number.isFinite(d.now) ? d.now : Date.now();
  let h = `<section><label>${esc(tr("alerts.firing"))}</label>`;
  // why an alert is not told: muted, or held back while its server is offline
  const why = a => (["muted", "offline"].includes(a.quiet) ? a.quiet : a.muted ? "muted" : "");
  h += firing.length ? firing.map(a => `<div class="arow${why(a) ? " amuted" : ""}">${sevTag(a.severity)}`
    + `<span class="awhat">${alertWhat(a)} <b>${esc(alertValue(a.rule, a.value))}</b></span>`
    + `<span class="anode">${esc(a.nodeName || a.node)}</span>`
    + `<span class="asince">${esc(tr("alerts.for", { time: fmtDur(Math.max(0, now - (a.since || now)) / 1000) }))}</span>`
    + `<span class="aacts">${why(a) ? `<i>${esc(tr("alert.quiet." + why(a)))}</i>` : ""}`
    + `<button data-mute="rule" data-id="${esc(a.rule)}">${esc(tr("alerts.muteRule"))}</button>`
    + `<button data-mute="node" data-id="${esc(a.node)}">${esc(tr("alerts.muteNode"))}</button></span></div>`).join("")
    : `<div class="muted">${esc(tr("alerts.none"))}</div>`;
  h += "</section>";
  const m = d.mutes || {};
  const mutes = [...Object.entries(m.rules || {}).map(([id, until]) => ["rule", id, ruleLabel(id), until]),
                 ...Object.entries(m.nodes || {}).map(([id, until]) => ["node", id, names[id] || id, until])];
  if (mutes.length) {
    h += `<section><label>${esc(tr("alerts.mutes"))}</label>` + mutes.map(([kind, id, label, until]) => `<div class="arow amrow">`
      + `<span class="awhat">${esc(tr("alerts.mute." + kind, { name: label }))}</span>`
      + `<span class="asince">${esc(tr("alerts.until", { time: alertWhen(until) }))}</span>`
      + `<span class="aacts"><button data-unmute="${esc(kind)}" data-id="${esc(id)}">${esc(tr("alerts.unmute"))}</button></span></div>`).join("")
      + "</section>";
  }
  const recent = Array.isArray(d.recent) ? d.recent : [];
  h += `<section><label>${esc(tr("alerts.recent"))}</label>`;
  h += recent.length ? recent.map(e => `<div class="arow">${sevTag(e.severity)}`
    + `<span class="awhat">${esc(e.ended ? tr("alert.kind.ended") : tr("alert.kind." + (e.kind === "resolved" || e.kind === "repeat" ? e.kind : "firing")))}: ${alertWhat(e)} `
    + `<b>${esc(alertValue(e.rule, e.value))}</b></span>`
    + `<span class="anode">${esc(e.nodeName || e.node)}</span>`
    + `<span class="asince">${esc(alertWhen(e.at))}</span>`
    + `<span class="aacts">${e.quiet ? `<i>${esc(tr("alert.quiet." + (["muted", "offline"].includes(e.quiet) ? e.quiet : "untold")))}</i>` : ""}</span></div>`).join("")
    : `<div class="muted">${esc(tr("alerts.noneYet"))}</div>`;
  return h + "</section>";
}

// fetch and draw; a late answer never draws over a newer one
async function loadAlerts() {
  const seq = ++alertsSeq;
  let d = null, state = "down";
  try {
    const r = await fetch("/__ctl/alerts?t=" + Date.now());
    state = hubStateOf(r);   // the session ended or the hub refused: say so, not "could not load"
    d = r.ok && state === "ok" ? await r.json() : null;
  } catch (e) { d = null; }
  if (seq !== alertsSeq) return;
  const why = state === "login" ? tr("status.loggedOut") : state === "refused" ? tr("status.refused") : tr("alerts.failed");
  if (!d) { $("#alerts-body").innerHTML = `<div class="muted">${esc(why)}</div>`; return; }
  const names = Object.fromEntries(fleetNodes.map(n => [n.id, n.name]));
  alertRuleInfo = d.rules && typeof d.rules === "object" ? d.rules : {};
  $("#alerts-body").innerHTML = alertsHtml(d, names);
}

// mute a rule or a node for ms (the hub counts it from its own clock), or unmute it (0),
// then show the new state
let muting = false;   // one mute at a time: a click during a redraw sends nothing more
async function muteAlert(kind, id, ms) {
  if (muting) return;
  muting = true;
  try {
    const { r } = await postJson("/__ctl/alerts/mute", ms > 0 ? { [kind]: id, for: ms } : { [kind]: id, until: 0 });
    if (!r.ok) throw new Error(String(r.status));
    toast(ms > 0 ? tr("alerts.muted") : tr("alerts.unmuted"));
  } catch (e) { toast(tr("alerts.muteFailed"), true); }
  muting = false;
  await loadAlerts();
  await loadNodes();
  renderFleetIfShown();
}

/* ------------------------------------------------------------------ the rule editor */
// rows: one per rule, the defaults first: { id, own, name, metric, op, threshold, for, clear,
// severity, on, scope ("", "node:<id>", "tag:<tag>"), sub, overrides: [{ who, threshold, off }] }
// seq: each load's number; an answer for an older one is dropped
// saving: a save on its way; a tab switch meanwhile keeps the rows being saved
// rev: the revision loaded, sent back with a save; conflict: a save refused because another
// tab or browser saved since (409), shown until the current version is loaded
const rulesState = { defaults: [], metrics: [], rows: [], dirty: false, seq: 0, saving: false, rev: "", conflict: false };
const YESNO = ["reboot_required", "container.down"];   // true or false: no threshold to set
const USUAL = { "disk.used": 90, mem: 90, cpu: 95, temp: 85 };   // a new metric's threshold (counts and yes-no: 1)
const metricLabel = m => tr("alert.metric." + String(m).replace(/[._]([a-z])/g, (x, c) => c.toUpperCase()));
const metricUnit = m => (/^(disk\.used|mem|cpu)$/.test(m) ? "%" : m === "temp" ? tempUnit() : "");
// a temperature rule is kept in °C and shown (and typed) in the page's unit
const inF = m => m === "temp" && units().temp === "f";
const shown = (m, v) => (v === null || v === undefined || !inF(m) ? v : Math.round((v * 9 / 5 + 32) * 10) / 10);
const typed = (m, v) => (v === null || Number.isNaN(v) || !inF(m) ? v : Math.round((v - 32) * 50 / 9) / 10);
const OP_SIGN = { ">=": "≥", "<=": "≤", "==": "=" };
// what a metric's threshold can be (as the hub checks it), in the page's unit: min and max for its boxes
const RANGE = { "disk.used": [0, 100], mem: [0, 100], cpu: [0, 100], temp: [-50, 150], failed_units: [0], security_updates: [0] };
function rangeAttrs(m) {
  const r = RANGE[m];
  return r ? ` min="${shown(m, r[0])}"` + (r.length > 1 ? ` max="${shown(m, r[1])}"` : "") : "";
}

// the saved file and the defaults, as rows
function rulesRows(saved, defaults) {
  const list = saved && Array.isArray(saved.rules) ? saved.rules : [];
  const who = o => (o.node ? "node:" + o.node : "tag:" + o.tag);
  const ovs = r => (Array.isArray(r.overrides) ? r.overrides : []).map(o => ({ who: who(o), threshold: o.off ? null : o.threshold, off: !!o.off }));
  const rows = defaults.map(d => {
    const c = list.find(r => r.id === d.id) || {};
    return { id: d.id, own: false, metric: d.metric, op: d.op, threshold: c.threshold ?? d.threshold, for: c.for ?? d.for,
             clear: c.clear !== undefined ? c.clear : d.clear, severity: c.severity || d.severity, on: !c.off, overrides: ovs(c) };
  });
  for (const r of list) {
    if (defaults.some(d => d.id === r.id)) continue;
    const s = r.scope || {};
    rows.push({ id: r.id, own: true, name: r.name, metric: r.metric, op: r.op, threshold: r.threshold, for: r.for, clear: r.clear,
                severity: r.severity, on: !r.off, scope: s.node ? "node:" + s.node : s.tag ? "tag:" + s.tag : "", sub: r.sub || "", overrides: ovs(r) });
  }
  return rows;
}

// rows back to the file: a default rule keeps only what differs from its default
function rulesFile(rows, defaults) {
  const who = w => (w.startsWith("node:") ? { node: w.slice(5) } : { tag: w.slice(4) });
  const ovs = r => r.overrides.map(o => (o.off ? { ...who(o.who), off: true } : { ...who(o.who), threshold: o.threshold }));
  const rules = [];
  for (const r of rows) {
    const d = defaults.find(x => x.id === r.id);
    if (d && !r.own) {
      const c = { id: r.id };
      if (r.id !== "offline") {
        if (r.threshold !== d.threshold) c.threshold = r.threshold;
        if (r.for !== d.for) c.for = r.for;
        if (r.clear !== d.clear) c.clear = r.clear;
      }
      if (r.severity !== d.severity) c.severity = r.severity;
      if (!r.on) c.off = true;
      if (r.overrides.length) c.overrides = ovs(r);
      if (Object.keys(c).length > 1) rules.push(c);
      continue;
    }
    const c = { id: r.id, name: r.name, metric: r.metric, op: r.op, threshold: r.threshold, for: r.for, clear: r.clear, severity: r.severity };
    c.scope = r.scope ? who(r.scope) : {};
    if (r.sub) c.sub = r.sub;
    if (!r.on) c.off = true;
    if (r.overrides.length) c.overrides = ovs(r);
    rules.push(c);
  }
  return { rules };
}

// the servers and tags a scope or an override can name
function rulesTargets() {
  const tags = [...new Set(fleetNodes.flatMap(n => (Array.isArray(n.tags) ? n.tags : [])))].sort();
  return [...fleetNodes.map(n => ["node:" + n.id, tr("rules.server", { name: n.name })]), ...tags.map(t => ["tag:" + t, tr("rules.tag", { tag: t })])];
}
const opts = (list, cur) => list.map(([v, l]) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(l)}</option>`).join("");
const numVal = v => (v === null || v === undefined || Number.isNaN(v) ? "" : esc(String(v)));

// a save refused as made from a stale copy: say so, with the way to the current version
const conflictHtml = st => (st.conflict
  ? `<p class="warn">${esc(tr("edit.conflict"))} <button data-act="revert">${esc(tr("edit.reload"))}</button></p>` : "");
// what a save sends: the file and, if the hub gave one, the revision it was loaded at
const withRev = (file, st) => (st.rev ? { ...file, rev: st.rev } : file);
// a save's answer: the new revision kept, a 409 marked as a conflict
function savedRev(st, r, j) {
  if (r.status === 409) throw Object.assign(new Error(tr("edit.conflict")), { conflict: true });
  if (!r.ok) throw Object.assign(new Error(j.error || String(r.status)), { refused: j });
  if (typeof j.rev === "string") st.rev = j.rev;
}
// why a save was refused: the dictionary's words when the hub gave a code it knows, with the
// rule or channel (named by label) and the channel's field; the hub's own words otherwise
function refusedText(e, label = at => at) {
  const j = e.refused || {};
  if (typeof j.code !== "string" || !STRINGS["save.err." + j.code]) return e.message;
  const f = typeof j.field === "string" ? j.field : "";
  const what = tr("save.err." + j.code, { field: STRINGS["ch.field." + f] ? tr("ch.field." + f) : f });
  if (typeof j.at !== "string") return what;
  const n = /^(rule|channel) (\d+)$/.exec(j.at);
  return tr("save.at", { at: n ? tr("save.item." + n[1], { n: n[2] }) : label(j.at), what });
}
// a failed save: the edits stay, still to save; a conflict is drawn until a reload. Why it failed
// stays beside the form (not only in the toast), with the box the hub named marked
function saveFailed(st, e, failed, draw) {
  st.dirty = true;
  if (e.conflict) st.conflict = true;
  else { const j = e.refused || {}; st.error = { text: failed, at: typeof j.at === "string" ? j.at : "", field: typeof j.field === "string" ? j.field : j.code || "", fresh: true }; }
  draw();
  toast(e.conflict ? e.message : failed, true);
}
const errorHtml = st => (st.error ? `<p class="warn" role="alert">${esc(st.error.text)}</p>` : "");
// the row a refusal names: "rule 2" or "channel 2" by place, else by its name (or a default rule's id)
function errorRow(st, name) {
  const at = st.error && st.error.at;
  if (!at) return -1;
  const n = /^(rule|channel) (\d+)$/.exec(at);
  if (n) return Number(n[2]) - 1;
  // two rows of that name: which one is not known, so none is marked
  const named = st.rows.flatMap((r, i) => (name(r) === at ? [i] : []));
  return named.length === 1 ? named[0] : -1;
}
// after a draw: the box the hub named, in the row it named, is marked until the next save (and gets
// the focus on the draw that tells the refusal)
function markError(st, host, name) {
  if (!st.error) return;
  const row = $$(".rule", host)[errorRow(st, name)], f = st.error && st.error.field;
  const el = row && f && (row.querySelector(`[data-f="${f}"], [data-k="${f}"]`));
  if (!el) return;
  el.classList.add("bad");
  el.setAttribute("aria-invalid", "true");
  if (st.error.fresh) el.focus();
  st.error.fresh = false;
}
// unsaved rule or channel edits (app.js asks before closing the view on them)
function alertsChanged() { return rulesState.dirty || chState.dirty; }
// closed without saving: the forms load what the hub keeps again (a save reads the form, so it
// must not hold the dropped edits)
function forgetAlertEdits() {
  const rules = rulesState.dirty, channels = chState.dirty;
  for (const st of [rulesState, chState]) Object.assign(st, { dirty: false, error: null });
  if (rules) loadRules(true);
  if (channels) loadChannels(true);
}

function rulesHtml(rows) {
  const targets = rulesTargets();
  const known = w => targets.some(([v]) => v === w) ? targets : [...targets, [w, w.replace(/^(node|tag):/, "")]];
  let h = conflictHtml(rulesState) + errorHtml(rulesState) + (rulesState.ignored ? `<p class="warn">${esc(tr("rules.ignored", { error: rulesState.ignored }))}</p>` : "")
    + `<p class="hint">${esc(tr("rules.intro"))}</p>`;
  h += rows.map((r, i) => {
    const yesno = YESNO.includes(r.metric), offline = r.metric === "offline";
    let row = `<div class="rule${r.on ? "" : " roff"}" data-i="${i}"><div class="rline">`
      + `<input type="checkbox" data-f="on" aria-label="${esc(tr("rules.on"))}"${r.on ? " checked" : ""}>`;
    row += r.own
      ? `<input type="text" class="rname" data-f="name" maxlength="60" value="${esc(r.name || "")}" aria-label="${esc(tr("rules.name"))}">`
        + `<select data-f="metric" aria-label="${esc(tr("rules.metric"))}">${opts(rulesState.metrics.map(m => [m, metricLabel(m)]), r.metric)}</select>`
        + (yesno ? "" : `<select data-f="op" aria-label="${esc(tr("rules.op"))}">${opts(Object.entries(OP_SIGN), r.op)}</select>`)
      : `<span class="rname">${esc(ruleLabel(r.id))}</span>` + (yesno || offline ? "" : `<span class="rop">${esc(OP_SIGN[r.op] || r.op)}</span>`);
    if (!yesno && !offline) {
      row += `<input type="number" step="any"${rangeAttrs(r.metric)} class="rnum" data-f="threshold" value="${numVal(shown(r.metric, r.threshold))}" aria-label="${esc(tr("rules.threshold"))}">`
        + `<span class="unit">${esc(metricUnit(r.metric))}</span>`;
    }
    if (!offline) {
      row += `<label>${esc(tr("rules.for"))} <input type="number" min="0" step="1" class="rnum" data-f="for" value="${numVal(r.for)}"> ${esc(tr("rules.min"))}</label>`;
      // blank: it clears at the threshold itself, shown greyed as the placeholder
      if (!yesno && r.op !== "==") row += `<label title="${esc(tr("rules.clearBlank"))}">${esc(tr("rules.clear"))} <input type="number" step="any"${rangeAttrs(r.metric)} class="rnum" data-f="clear" value="${numVal(shown(r.metric, r.clear))}" placeholder="${numVal(shown(r.metric, r.threshold))}"></label>`;
    }
    row += `<select data-f="severity" aria-label="${esc(tr("rules.severity"))}">${opts(SEV_OPTS, r.severity)}</select>`;
    if (r.own) {
      row += `<select data-f="scope" aria-label="${esc(tr("rules.scope"))}">${opts([["", tr("rules.all")], ...(r.scope ? known(r.scope) : targets)], r.scope || "")}</select>`;
      if (/^(disk\.used|container\.down)$/.test(r.metric)) {
        row += `<input type="text" class="rsub" data-f="sub" value="${esc(r.sub || "")}" placeholder="${esc(tr("rules.subAll"))}" aria-label="${esc(tr("rules.sub"))}">`;
      }
      row += `<button data-act="remove">${esc(tr("rules.remove"))}</button>`;
    }
    row += "</div>";
    row += r.overrides.map((o, j) => `<div class="rov" data-o="${j}"><span>${esc(tr("rules.overrideFor"))}</span>`
      + `<select data-of="who" aria-label="${esc(tr("rules.overrideWho"))}">${opts(known(o.who), o.who)}</select>`
      + (offline || yesno ? "" : `<input type="number" step="any"${rangeAttrs(r.metric)} class="rnum" data-of="threshold" value="${numVal(shown(r.metric, o.threshold))}"${o.off ? " disabled" : ""} aria-label="${esc(tr("rules.threshold"))}">`)
      + `<label><input type="checkbox" data-of="off"${o.off || offline || yesno ? " checked" : ""}${offline || yesno ? " disabled" : ""}> ${esc(tr("rules.off"))}</label>`
      + `<button data-act="rmov">${esc(tr("rules.remove"))}</button></div>`).join("");
    if (targets.length) row += `<div class="rov"><button data-act="addov">${esc(tr("rules.addOverride"))}</button></div>`;
    return row + "</div>";
  }).join("");
  h += `<div class="rbtns"><button data-act="add">${esc(tr("rules.add"))}</button><span class="grow"></span>`
    + `<button data-act="revert">${esc(tr("rules.revert"))}</button><button data-act="save" class="primary">${esc(tr("rules.save"))}</button></div>`;
  return h;
}

// what the form says now, into the rows
function readRules() {
  const num = v => (String(v).trim() === "" ? null : Number(v));
  for (const el of $$("#rules-body .rule")) {
    const r = rulesState.rows[Number(el.dataset.i)];
    if (!r) continue;
    for (const f of el.querySelectorAll(":scope > .rline [data-f]")) {
      const k = f.dataset.f;
      r[k] = k === "on" ? f.checked : k === "for" ? num(f.value) : ["threshold", "clear"].includes(k) ? typed(r.metric, num(f.value)) : f.value;
    }
    for (const o of el.querySelectorAll(".rov[data-o]")) {
      const ov = r.overrides[Number(o.dataset.o)];
      if (!ov) continue;
      ov.who = o.querySelector("[data-of=who]").value;
      const off = o.querySelector("[data-of=off]");
      ov.off = r.metric === "offline" || YESNO.includes(r.metric) || (off ? off.checked : false);
      const th = o.querySelector("[data-of=threshold]");
      ov.threshold = ov.off || !th ? null : typed(r.metric, num(th.value));
    }
    if (YESNO.includes(r.metric)) { r.threshold = 1; r.op = ">="; r.clear = null; }
    if (r.own && !/^(disk\.used|container\.down)$/.test(r.metric)) r.sub = "";
    if (r.op === "==") r.clear = null;
  }
}
const ruleName = r => (r.own ? String(r.name || "").trim() : r.id);
function drawRules() {
  $("#rules-body").innerHTML = rulesHtml(rulesState.rows);
  markError(rulesState, $("#rules-body"), ruleName);
}

// a load never draws over a newer one, nor over edits made while it was on its way
async function loadRules(force) {
  if ((rulesState.dirty || rulesState.saving) && !force) { drawRules(); return; }
  const seq = ++rulesState.seq;
  const d = await getJson("/__ctl/alerts/rules?t=" + Date.now());
  if (seq !== rulesState.seq || rulesState.dirty) return;
  if (!d || !Array.isArray(d.defaults)) { $("#rules-body").innerHTML = `<div class="muted">${esc(tr("rules.loadFailed"))}</div>`; return; }
  rulesState.defaults = d.defaults;
  rulesState.metrics = Array.isArray(d.metrics) ? d.metrics : [];
  rulesState.rows = rulesRows(d.saved, d.defaults);
  rulesState.ignored = typeof d.ignored === "string" ? d.ignored : "";
  rulesState.rev = typeof d.rev === "string" ? d.rev : "";
  rulesState.dirty = rulesState.conflict = false;
  rulesState.error = null;
  drawRules();
}

// saves go one after another: a second one waits, then sends the revision the first answered
function inTurn(st, save) {
  const run = st.queue ? st.queue.then(save) : save();
  const q = st.queue = run.catch(() => {}).then(() => { if (st.queue === q) st.queue = null; });
  return run;
}
const saveRules = () => inTurn(rulesState, saveRulesNow);
const saveChannels = () => inTurn(chState, saveChannelsNow);

async function saveRulesNow() {
  readRules();
  rulesState.dirty = false;   // set again by any change made while it saves
  rulesState.saving = true;
  rulesState.error = null;
  try {
    const { r, j } = await postJson("/__ctl/alerts/rules", withRev(rulesFile(rulesState.rows, rulesState.defaults), rulesState))
      .finally(() => { rulesState.saving = false; });
    savedRev(rulesState, r, j);
    toast(tr("rules.saved"));
    // edits made while it saved stay; the next save sends them
    if (!rulesState.dirty) await loadRules(true);
    loadAlerts();
  } catch (e) { saveFailed(rulesState, e, tr("rules.saveFailed", { error: refusedText(e, ruleLabel) }), drawRules); }
}

// a click on the editor's buttons: change the rows, then draw them again
function rulesAction(act, i, j) {
  readRules();
  const rows = rulesState.rows;
  if (act === "add") {
    const m = rulesState.metrics[0] || "disk.used";
    rows.push({ id: "c_" + Date.now().toString(36), own: true, name: tr("rules.newName"), metric: m, op: ">=", threshold: 90, for: 5,
                clear: null, severity: "warning", on: true, scope: "", sub: "", overrides: [] });
  }
  if (act === "remove") rows.splice(i, 1);
  if (act === "addov") {
    const only = rows[i].metric === "offline" || YESNO.includes(rows[i].metric);   // these can only be turned off
    rows[i].overrides.push({ who: rulesTargets()[0][0], threshold: only ? null : rows[i].threshold, off: only });
  }
  if (act === "rmov") rows[i].overrides.splice(j, 1);
  if (act === "revert") { rulesState.dirty = false; loadRules(true); return; }
  rulesState.dirty = true;
  drawRules();
}

/* ------------------------------------------------------------------ the channels */
// rows: { id, type, name, min, on, digest, config: { key: value } }; secrets come as ********
const chState = { types: {}, status: {}, rows: [], quiet: null, digestAt: "07:00", dirty: false, seq: 0, saving: false, rev: "", conflict: false };

function chRows(v) {
  return (Array.isArray(v.channels) ? v.channels : []).map(c => ({ id: c.id, type: c.type, name: c.name, min: c.min, on: c.on !== false,
    digest: c.digest !== false, config: { ...(c.config || {}) } }));
}
// rows back to what the hub keeps: empty fields left out
function chFile(rows, quiet, digestAt) {
  return { channels: rows.map(r => ({ id: r.id, type: r.type, name: r.name, min: r.min, on: r.on, ...(r.digest ? {} : { digest: false }),
    config: Object.fromEntries(Object.entries(r.config).filter(([, v]) => v !== "" && v != null)) })), quiet, digestAt };
}
// a channel's last send, in words
function chStatus(s) {
  if (s && s.lastError && (!s.lastOk || s.at > s.lastOk)) return tr("ch.lastError", { error: s.lastError, time: alertWhen(s.at) });
  return s && s.lastOk ? tr("ch.lastOk", { time: alertWhen(s.lastOk) }) : tr("ch.never");
}

function chHtml() {
  const q = chState.quiet;
  let h = conflictHtml(chState) + (chState.ignored ? `<p class="warn">${esc(tr("ch.ignored", { error: chState.ignored }))}</p>` : "")
    + errorHtml(chState) + `<p class="hint">${esc(tr("ch.intro"))}</p>`
    + (chState.rows.length ? "" : `<p class="warn">${esc(tr("ch.none"))}</p>`) + `<div class="rline cglobal">`
    + `<label><input type="checkbox" data-q="on"${q ? " checked" : ""}> ${esc(tr("ch.quiet"))}</label>`
    + `<label>${esc(tr("ch.quietFrom"))} <input type="time" data-q="from" value="${esc((q || chState.lastQuiet || {}).from || "23:00")}"${q ? "" : " disabled"}></label>`
    + `<label>${esc(tr("ch.quietTo"))} <input type="time" data-q="to" value="${esc((q || chState.lastQuiet || {}).to || "07:00")}"${q ? "" : " disabled"}></label>`
    + `<label>${esc(tr("ch.digestAt"))} <input type="time" data-q="digestAt" value="${esc(chState.digestAt)}"></label></div>`;
  h += chState.rows.map((r, i) => {
    const fields = chState.types[r.type] || [];
    return `<div class="chan rule${r.on ? "" : " roff"}" data-i="${i}"><div class="rline">`
      + `<input type="checkbox" data-f="on" aria-label="${esc(tr("rules.on"))}"${r.on ? " checked" : ""}>`
      + `<input type="text" class="rname" data-f="name" maxlength="60" value="${esc(r.name)}" aria-label="${esc(tr("ch.name"))}">`
      + `<span class="ctype">${esc(r.type)}</span>`
      + `<label>${esc(tr("ch.min"))} <select data-f="min">${opts(SEV_OPTS, r.min)}</select></label>`
      + `<label><input type="checkbox" data-f="digest"${r.digest ? " checked" : ""}> ${esc(tr("ch.digest"))}</label>`
      + `<span class="grow"></span><button data-act="test">${esc(tr("ch.test"))}</button><button data-act="remove">${esc(tr("rules.remove"))}</button></div>`
      + `<div class="rov cfields">` + fields.map(f => `<label>${esc(tr("ch.field." + f.key))}${f.optional ? " " + esc(tr("ch.optional")) : ""} `
        + (f.choices
          ? `<select class="cval" data-k="${esc(f.key)}">${opts(f.choices.map(c => [c, c]), r.config[f.key] || f.choices[0])}</select>`
          : f.secret && r.config[f.key] === "********"
          // a saved secret: an empty box (the page never holds it) that a password manager will not fill
          // (an optional one can be cleared)
          ? `<input type="password" class="cval" data-k="${esc(f.key)}" autocomplete="new-password" data-saved="1" value="" placeholder="${esc(tr("ch.saved"))}">`
            + (f.optional ? `</label><label class="cclear"><input type="checkbox" data-clear="${esc(f.key)}"> ${esc(tr("ch.clear"))}` : "")
          : `<input type="${f.secret ? "password" : "text"}" class="cval" data-k="${esc(f.key)}" autocomplete="${f.secret ? "new-password" : "off"}" value="${esc(r.config[f.key] || "")}">`)
        + `</label>`).join("")
      + `</div><div class="rov cstat">${esc(chStatus(chState.status[r.id]))}</div></div>`;
  }).join("");
  h += `<div class="rbtns"><select data-f="newtype" aria-label="${esc(tr("ch.type"))}">${opts(Object.keys(chState.types).map(t => [t, t]), "ntfy")}</select>`
    + `<button data-act="add">${esc(tr("ch.add"))}</button><span class="grow"></span>`
    + `<button data-act="revert">${esc(tr("rules.revert"))}</button><button data-act="save" class="primary">${esc(tr("rules.save"))}</button></div>`;
  return h;
}
function drawChannels() {
  $("#channels-body").innerHTML = chHtml();
  markError(chState, $("#channels-body"), r => String(r.name || "").trim());
}

// what the form says now, into the rows and the quiet hours
function readChannels() {
  for (const el of $$("#channels-body .chan")) {
    const r = chState.rows[Number(el.dataset.i)];
    if (!r) continue;
    for (const f of el.querySelectorAll("[data-f]")) r[f.dataset.f] = f.type === "checkbox" ? f.checked : f.value;
    // a saved secret left empty stays as it is
    for (const f of el.querySelectorAll("[data-k]")) r.config[f.dataset.k] = f.value === "" && f.dataset.saved ? "********" : f.value;
    // a saved optional secret ticked to clear: empty, so the hub drops it
    for (const c of el.querySelectorAll("[data-clear]")) if (c.checked) r.config[c.dataset.clear] = "";
  }
  const qv = k => { const el = $$("#channels-body [data-q=" + k + "]")[0]; return el ? (el.type === "checkbox" ? el.checked : el.value) : null; };
  if (qv("on") !== null) {
    // the times stay in the form while quiet hours are off, so turning them on again keeps them
    chState.lastQuiet = { from: qv("from"), to: qv("to") };
    chState.quiet = qv("on") ? chState.lastQuiet : null;
    chState.digestAt = qv("digestAt") || "07:00";
  }
}

// like loadRules: never over a newer load, nor over edits made meanwhile
async function loadChannels(force) {
  if ((chState.dirty || chState.saving) && !force) { drawChannels(); return; }
  const seq = ++chState.seq;
  const d = await getJson("/__ctl/alerts/channels?t=" + Date.now());
  if (seq !== chState.seq || chState.dirty) return;
  if (!d || !Array.isArray(d.channels)) { $("#channels-body").innerHTML = `<div class="muted">${esc(tr("ch.loadFailed"))}</div>`; return; }
  Object.assign(chState, { types: d.types || {}, status: d.status || {}, rows: chRows(d), quiet: d.quiet || null, digestAt: d.digestAt || "07:00", dirty: false,
    ignored: typeof d.ignored === "string" ? d.ignored : "", rev: typeof d.rev === "string" ? d.rev : "", conflict: false, error: null });
  drawChannels();
}

async function saveChannelsNow() {
  readChannels();
  chState.dirty = false;   // set again by any change made while it saves
  chState.saving = true;
  chState.error = null;
  try {
    const { r, j } = await postJson("/__ctl/alerts/channels", withRev(chFile(chState.rows, chState.quiet, chState.digestAt), chState))
      .finally(() => { chState.saving = false; });
    savedRev(chState, r, j);
    toast(tr("ch.savedAll"));
    // edits made while it saved stay; the next save sends them
    if (chState.dirty) await refreshStatus(); else await loadChannels(true);
  } catch (e) { saveFailed(chState, e, tr("ch.saveFailed", { error: refusedText(e) }), drawChannels); }
}
// the channels' last sends, drawn without touching what is being edited
async function refreshStatus() {
  const d = await getJson("/__ctl/alerts/channels?t=" + Date.now());
  if (d && d.status) chState.status = d.status;   // else the old status stays
  if (chState.dirty) drawChannels(); else loadChannels(true);
}

// a test goes out with what is saved: changes first
async function testChannel(i) {
  readChannels();
  const r = chState.rows[i];
  if (!r) return;
  if (chState.dirty) { toast(tr("ch.saveFirst"), true); return; }
  let j = null;
  try {
    const res = await postJson("/__ctl/alerts/channels/test", { id: r.id });
    j = res.r.ok ? res.j : null;
  } catch (e) { j = null; }
  if (j && j.ok) toast(tr("ch.testOk"));
  else toast(tr("ch.testFailed", { error: j && j.error ? j.error : "–" }), true);
  await refreshStatus();
}

function chAction(act, i) {
  readChannels();
  if (act === "test") { testChannel(i); return; }
  if (act === "save") { saveChannels(); return; }
  if (act === "revert") { chState.dirty = false; loadChannels(true); return; }
  if (act === "add") {
    const el = $$("#channels-body [data-f=newtype]")[0];
    const type = el && chState.types[el.value] ? el.value : Object.keys(chState.types)[0];
    if (!type) return;
    // spec 8.3: email for critical, the rest for warning and up
    chState.rows.push({ id: "ch_" + Date.now().toString(36), type, name: type, min: type === "email" ? "critical" : "warning", on: true, digest: true,
      config: type === "email" ? { port: "587", security: "starttls" } : {} });
  }
  if (act === "remove") chState.rows.splice(i, 1);
  chState.dirty = true;
  drawChannels();
}

function showTab(which) {
  for (const [t, body] of [["list", "#alerts-list"], ["rules", "#rules-body"], ["channels", "#channels-body"]]) {
    $("#alerts-tab-" + t).classList.toggle("on", which === t);
    $(body).classList.toggle("hidden", which !== t);
  }
  if (which === "rules") loadRules();
  if (which === "channels") loadChannels();
}

// wiring, once, when this file has loaded
function initAlerts() {
  $("#alerts-tab-list").onclick = () => showTab("list");
  $("#alerts-tab-rules").onclick = () => showTab("rules");
  $("#alerts-tab-channels").onclick = () => showTab("channels");
  $("#channels-body").onclick = e => {
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    const row = b.closest(".chan");
    chAction(b.dataset.act, row ? Number(row.dataset.i) : -1);
  };
  // every change is read at once; quiet hours on or off draws the form again
  $("#channels-body").onchange = e => {
    if (e.target.matches("[data-f=newtype]")) return;
    chState.dirty = true;
    readChannels();
    if (e.target.matches("[data-q=on], [data-f=on]")) drawChannels();
  };
  $("#rules-body").onclick = e => {
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    const row = b.closest(".rule"), ov = b.closest(".rov[data-o]");
    if (b.dataset.act === "save") { saveRules(); return; }
    rulesAction(b.dataset.act, row ? Number(row.dataset.i) : -1, ov ? Number(ov.dataset.o) : -1);
  };
  // every change is read at once (a tab change keeps it); one that alters the form's shape
  // draws it again, and a new metric starts from its usual threshold
  $("#rules-body").onchange = e => {
    rulesState.dirty = true;
    readRules();
    if (e.target.matches("[data-f=metric]")) {
      const el = e.target.closest(".rule"), r = el && rulesState.rows[Number(el.dataset.i)];
      if (r) Object.assign(r, { op: ">=", threshold: USUAL[r.metric] ?? 1, clear: null, sub: "" });
    }
    if (e.target.matches("[data-f=metric], [data-f=op], [data-f=on], [data-of=off]")) drawRules();
  };
  $("#alerts-body").onclick = e => {
    const b = e.target.closest("button[data-mute], button[data-unmute]");
    if (!b) return;
    b.disabled = true;
    if (b.dataset.mute) muteAlert(b.dataset.mute, b.dataset.id, Number($("#alerts-for").value));
    else muteAlert(b.dataset.unmute, b.dataset.id, 0);
  };
}
