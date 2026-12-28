// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

// the page's markup, stylesheet, boot script and scripts, in load order
const { PAGE: HTML, BOOT, JS, CSS } = require("./helpers/page");

const { tr } = require("../hub/lib/i18n");

// pull one top-level function out of the page's script and run it here (with the dictionary)
function pageFunction(name) {
  const m = new RegExp(`^function ${name}\\([^)]*\\) \\{[\\s\\S]*?^\\}`, "m").exec(HTML);
  assert.ok(m, `function ${name} not found in the page`);
  return new Function("tr", `${m[0]}; return ${name};`)(tr);
}

test("disks without a configured label get a readable default", () => {
  const diskLabel = pageFunction("diskLabel");
  assert.strictEqual(diskLabel("/"), "system");
  assert.strictEqual(diskLabel("/srv"), "srv");
  assert.strictEqual(diskLabel("/mnt/elements"), "elements");
  assert.strictEqual(diskLabel("/mnt/router-usb/"), "router-usb");
});

test("a configured label still wins", () => {
  assert.match(HTML, /meta\.label \|\| diskLabel\(dk\.mount\)/);
});

test("the settings panel has the login section wired up", () => {
  for (const id of ["acct-user", "acct-new", "acct-new2", "acct-current", "acct-save", "acct-msg"]) {
    assert.ok(HTML.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(HTML, /\$\("#acct-save"\)\.onclick = saveAccount;/);
  assert.match(HTML, /postJson\("\/__ctl\/account"/);
});

test("the fleet grid and node tabs are wired up", () => {
  for (const id of ["tabs", "fleet"]) assert.ok(HTML.includes(`id="${id}"`), `missing #${id}`);
  assert.match(HTML, /fetch\("\/__ctl\/nodes\?t="/);
  assert.match(HTML, /`\/__ctl\/node\/\$\{node\}`/);
  assert.match(HTML, /"\/__ctl\/refresh\?node=all"/);
  assert.match(HTML, /window\.addEventListener\("hashchange"/);
  // container buttons only for the hub's own host
  assert.match(HTML, /if \(!ctlAllowed \|\| !isLocalView\(\)\) return "";/);
  assert.match(HTML, /\/logs\$\{nodeQuery\(\)\}/);
  // node names, statuses and mounts come from remote machines: always escaped
  for (const expr of ["esc(n.name)", "esc(n.status)", "esc(tr(\"fleet.disk\", { mount: disk.mount }))", "esc(n.id)"]) {
    assert.ok(HTML.includes("${" + expr + "}"), `renderFleet must use \${${expr}}`);
  }
});

test("snapshot times are milliseconds", () => {
  assert.match(HTML, /const age = \(Date\.now\(\) - \(ts \|\| 0\)\) \/ 1000;/);
  assert.match(HTML, /fmtTime\(new Date\(ts\)\)/);
});

test("fleet numbers show a dash when unknown", () => {
  const fmtVal = pageFunction("fmtVal");
  assert.strictEqual(fmtVal(null, "%"), "–");
  assert.strictEqual(fmtVal(12.6, "%"), "13%");
  assert.strictEqual(fmtVal(0, "°C"), "0°C");
});

test("vnStat bar titles from remote nodes are escaped, also in the tooltip", () => {
  assert.doesNotMatch(HTML, /data-t="\$\{x\.title\}"/);
  assert.match(HTML, /data-t="\$\{esc\(x\.title\)\}"/);
  assert.doesNotMatch(HTML, /\$\{d\.dataset\.t\}/);
  assert.match(HTML, /\$\{esc\(d\.dataset\.t\)\}/);
});

test("a panel whose group the node does not send is hidden, never left from the previous node", () => {
  assert.match(HTML, /for \(const \[panel, group\] of \[\["mem", "mem"\], \["cpu", "cpu"\], \["temp", "temp"\], \["storage", "disks"\], \["docker", "docker"\], \["procs", "processes"\], \["system", "ubuntu"\]\]\)/);
  assert.match(HTML, /\.classList\.toggle\("hidden", !d\[group\] \|\| shown\[panel\] === false\)/);
});

test("without vnStat the network panel shows the live rate and says how to get history", () => {
  assert.match(HTML, /install vnstat for today, month and 30-day history/);
});

test("the node tabs sit at the top, above the header", () => {
  const tabs = HTML.indexOf('<nav class="tabs hidden" id="tabs"');
  const head = HTML.indexOf('<div class="head">');
  assert.ok(tabs > 0 && head > 0 && tabs < head, "tabs before the header bar");
});

test("style, mode, density and kiosk are applied before the first paint", () => {
  const head = BOOT;   // runs in <head>, before the stylesheet and the scripts
  assert.match(head, /localStorage\.getItem\("servitals\." \+ k\)/);
  assert.match(head, /\/\^\[a-z0-9-\]\{1,32\}\$\/\.test\(style\)/, "only a plain style name reaches the link");
  assert.match(head, /d\.setAttribute\("data-kiosk", ""\)/);
  assert.doesNotMatch(HTML.slice(0, 200), /data-theme="dark"/, "no forced dark mode: the default is the system's");
});

test("8bit lives in its own file, not in the first page load", () => {
  assert.doesNotMatch(HTML, /data-style="8bit"\]/);
  assert.doesNotMatch(HTML, /press-start-2p-400\.woff2/);
});

test("the settings panel sets style, mode, density and kiosk", () => {
  for (const id of ["cfg-style", "cfg-mode", "cfg-density", "cfg-kiosk", "cfg-kiosksec"]) {
    assert.ok(HTML.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(HTML, /if \(\$\("#cfg-def-" \+ k\)\.checked\) c\[k\] = now\(\);/);
  assert.match(HTML, /applyStyle\(lsGet\("style"\) \|\| cfg\.style \|\| "classic"\)/);
  assert.match(HTML, /\.modal input\[type=password\]/, "password fields look like the other fields");
});

// runs the early <head> script against a fake document, as a browser would
function early({ search = "", stored = {}, build = null } = {}) {
  const src = BOOT;
  const attrs = {}; const written = [];
  const document = {
    documentElement: { setAttribute: (k, v) => { attrs[k] = v; } },
    write: (s) => written.push(s),
    querySelector: (q) => (q === 'meta[name="servitals-build"]' && build !== null ? { content: build } : null),
  };
  const localStorage = { getItem: (k) => (k in stored ? stored[k] : null), setItem: (k, v) => { stored[k] = String(v); } };
  new Function("document", "localStorage", "location", src)(document, localStorage, { search });
  return { attrs, written, stored };
}

test("the early script applies a stored look and refuses odd style names", () => {
  const r = early({ stored: { "servitals.style": "nord", "servitals.theme": "light", "servitals.density": "large" } });
  assert.deepStrictEqual(r.attrs, { "data-theme": "light", "data-density": "large", "data-style": "nord" });
  assert.deepStrictEqual(r.written, ['<link rel="stylesheet" id="style-css" href="styles/nord.css">']);
  for (const bad of ['x"><script>alert(1)</script>', "../../etc", "Nord"]) {
    assert.deepStrictEqual(early({ stored: { "servitals.style": bad } }).written, [], bad);
  }
  assert.deepStrictEqual(early({ stored: { "servitals.theme": "system", "servitals.density": "huge" } }).attrs, {});
});

test("the hub's default look from the last visit paints at once; this browser's own choice wins", () => {
  const hub = { "servitals.hub.style": "phosphor", "servitals.hub.mode": "dark", "servitals.hub.density": "compact" };
  const r = early({ stored: { ...hub } });
  assert.deepStrictEqual(r.attrs, { "data-theme": "dark", "data-density": "compact", "data-style": "phosphor" });
  const own = early({ stored: { ...hub, "servitals.style": "nord", "servitals.theme": "light" } });
  assert.strictEqual(own.attrs["data-style"], "nord");
  assert.strictEqual(own.attrs["data-theme"], "light");
  assert.match(HTML, /lsSet\("hub\." \+ k, cfg\[k\] \|\| ""\)/, "the page remembers the hub's defaults");
});

test("?kiosk turns kiosk on and is remembered; ?kiosk=0 turns it off, even when the hub turns it on for everyone", () => {
  const on = early({ search: "?kiosk" });
  assert.strictEqual(on.attrs["data-kiosk"], "");
  assert.strictEqual(on.stored["servitals.kiosk"], "1");
  assert.strictEqual(early({ search: "?a=1&kiosk=1" }).attrs["data-kiosk"], "");
  assert.strictEqual(early({ stored: { "servitals.kiosk": "1" } }).attrs["data-kiosk"], "", "back after the session ran out");
  const off = early({ search: "?kiosk=0", stored: { "servitals.kiosk": "1" } });
  assert.strictEqual(off.attrs["data-kiosk"], undefined);
  assert.strictEqual(off.stored["servitals.kiosk"], "0");
  assert.strictEqual(early({ stored: { "servitals.hub.kiosk": "1" } }).attrs["data-kiosk"], "");
  assert.strictEqual(early({ stored: { "servitals.hub.kiosk": "1", "servitals.kiosk": "0" } }).attrs["data-kiosk"], undefined);
  assert.strictEqual(early({ search: "?kioskx" }).attrs["data-kiosk"], undefined);
  for (const v of ["false", "no", "off", "FALSE"]) {
    assert.strictEqual(early({ search: "?kiosk=" + v, stored: { "servitals.hub.kiosk": "1" } }).attrs["data-kiosk"], undefined, v);
  }
});

test("the hub's kiosk setting is on only when it is true, not a word that reads as false", () => {
  const el = { attrs: {}, toggleAttribute(n, on) { if (on) this.attrs[n] = ""; else delete this.attrs[n]; } };
  const run = (kiosk) => {
    pageFn("applyAppearanceDefaults", { lsGet: () => null, lsSet() {}, applyStyle() {}, applyMode() {}, applyDensity() {},
      cfg: { kiosk }, document: { documentElement: el } })();
    return "data-kiosk" in el.attrs;
  };
  assert.deepStrictEqual([true, "false", "0", 0, false].map(run), [true, false, false, false, false]);
});

// one page function's source, braces matched
function pageSrc(name) {
  let i = HTML.indexOf(`function ${name}(`);
  assert.ok(i >= 0, `function ${name} not found in the page`);
  if (HTML.slice(i - 6, i) === "async ") i -= 6;   // keep "async" for async page functions
  let depth = 0, j = HTML.indexOf("{", i);
  for (let k = j; k < HTML.length; k++) {
    if (HTML[k] === "{") depth++;
    if (HTML[k] === "}" && --depth === 0) { j = k + 1; break; }
  }
  return HTML.slice(i, j);
}
// runs one page function from the source with the stubs it needs
function pageFn(name, stubs) {
  const src = pageSrc(name);
  stubs = { tr, ...stubs };
  return new Function(...Object.keys(stubs), `"use strict"; ${src}; return ${name};`)(...Object.values(stubs));
}

test("the hub turning kiosk off (or on) takes effect on the same load", () => {
  const run = (cfg, own) => {
    const attrs = { "data-kiosk": "" };   // painted from the remembered hub.kiosk
    const documentElement = {
      setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; },
      toggleAttribute: (k, on) => { if (on) attrs[k] = ""; else delete attrs[k]; return on; },
    };
    const store = own === undefined ? {} : { kiosk: own };
    pageFn("applyAppearanceDefaults", {
      cfg, document: { documentElement }, lsGet: (k) => (k in store ? store[k] : null), lsSet: () => {},
      applyStyle: () => {}, applyMode: () => {}, applyDensity: () => {},
    })();
    return "data-kiosk" in attrs;
  };
  assert.strictEqual(run({ kiosk: false }), false, "hub turned kiosk off");
  assert.strictEqual(run({ kiosk: true }), true);
  assert.strictEqual(run({ kiosk: true }, "0"), false, "this screen opted out");
  assert.strictEqual(run({ kiosk: false }, "1"), true, "this screen asked for kiosk");
});

test("turning kiosk on for everyone does not lock the admin's own browser", () => {
  assert.match(HTML, /:root\[data-kiosk\] \.overlay\.open \{ cursor: auto; \}/, "a pointer inside open dialogs");
  assert.match(HTML, /a screen opts out at<\/span> <code>\/\?kiosk=0<\/code>/, "the way out is in the settings panel");
  assert.match(HTML, /if \(cfg\.kiosk && !was && lsGet\("kiosk"\) === null\) lsSet\("kiosk", "0"\);/);
});

test("saving settings changes everyone's look only when asked to", () => {
  assert.ok(HTML.includes('id="cfg-def-style"'));
  assert.match(pageSrc("showSettings"), /for \(const k of Object\.keys\(LOOK_NOW\)\) \$\("#cfg-def-" \+ k\)\.checked = false;/);
});

test("native controls (checkboxes, dropdown lists) follow the page's light or dark mode", () => {
  const block = (sel) => HTML.slice(HTML.indexOf(sel + " {"), HTML.indexOf("}", HTML.indexOf(sel + " {")));
  assert.match(block(":root"), /color-scheme: light;/);
  assert.match(block(':root[data-theme="dark"]'), /color-scheme: dark;/);
  assert.match(block(':root:not([data-theme="light"])'), /color-scheme: dark;/, "system dark");
});

test("units: temperature, sizes, network rates and the clock follow the settings", () => {
  const u = (over) => () => Object.assign({ temp: "c", size: "binary", rate: "bytes", clock: "auto" }, over);
  const fmtTemp = (over) => pageFn("fmtTemp", { units: u(over), tempUnit: pageFn("tempUnit", { units: u(over) }) });
  assert.strictEqual(fmtTemp()(48.4), "48°");
  assert.strictEqual(fmtTemp()(48.4, true), "48°C");
  assert.strictEqual(fmtTemp({ temp: "f" })(48.4, true), "119°F");
  assert.strictEqual(fmtTemp({ temp: "f" })(-40), "-40°");
  assert.strictEqual(fmtTemp()(null), "–");

  const fmtBytes = (over) => pageFn("fmtBytes", { units: u(over), scaled: pageFunction("scaled") });
  assert.strictEqual(fmtBytes()(1024 ** 3 * 4.7), "4.7G");
  assert.strictEqual(fmtBytes({ size: "decimal" })(1e12), "1.0T", "a 1 TB drive reads 1.0T");
  assert.strictEqual(fmtBytes()(1e12), "931G");

  const fmtRate = (over) => pageFn("fmtRate", { units: u(over), scaled: pageFunction("scaled") });
  assert.strictEqual(fmtRate()(1536), "1.5 KB/s");
  assert.strictEqual(fmtRate({ size: "decimal" })(1500), "1.5 KB/s");
  assert.strictEqual(fmtRate({ rate: "bits" })(1.25e6), "10 Mbit/s", "bits are always powers of 1000");
  assert.strictEqual(fmtRate({ rate: "bits" })(0), "0 bit/s");

  const seen = [];
  const Date_ = class { toLocaleTimeString(loc, o) { seen.push(o); return "t"; } };
  const fmtTime = (over) => pageFn("fmtTime", { units: u(over) });
  fmtTime()(new Date_()); fmtTime({ clock: "24h" })(new Date_()); fmtTime({ clock: "12h" })(new Date_(), "Asia/Kolkata");
  assert.deepStrictEqual(seen, [{ timeZone: undefined, hour12: undefined }, { timeZone: undefined, hour12: false },
                                { timeZone: "Asia/Kolkata", hour12: true }]);

  const UNIT_CHOICES = new Function(`${/const UNIT_CHOICES = [^\n]+/.exec(HTML)[0]}; return UNIT_CHOICES;`)();
  const units = pageFn("units", { cfg: { units: { temp: "k", clock: "12h" } }, UNIT_CHOICES });
  assert.deepStrictEqual(units(), { temp: "c", size: "binary", rate: "bytes", clock: "12h" }, "unknown values fall back");
});

test("every temperature and time on the page goes through the unit helpers", () => {
  const script = JS.replace(/function (tempUnit|fmtTemp)\([\s\S]*?\n}\n/g, "");
  assert.doesNotMatch(script, /\+ "°"|\}°|°C"/, "no hand-made degree signs");
  assert.doesNotMatch(script.replace(/function fmtTime[\s\S]*?\n}\n/, ""), /toLocaleTimeString\(/, "times through fmtTime");
  for (const id of ["cfg-u-temp", "cfg-u-size", "cfg-u-rate", "cfg-u-clock"]) assert.ok(HTML.includes(`id="${id}"`), id);
});

test("the fleet: hidden nodes go, pinned ones lead, then the chosen order, optionally grouped by first tag", () => {
  const arrange = pageFn("arrangeFleet", {});
  const n = (id, name, over = {}) => ({ id, name, status: "online", tags: [], summary: { cpu: 10, mem: 10, temp: 40, disk: { pct: 50 } }, ...over });
  const nodes = [
    n("a", "alpha", { tags: ["home"], summary: { cpu: 5, mem: 80, temp: null, disk: { pct: 91 } } }),
    n("b", "bravo", { status: "offline", summary: null }),
    n("c", "charlie", { tags: ["lab", "home"], summary: { cpu: 70, mem: 20, temp: 60, disk: null } }),
    n("d", "delta", { tags: ["home"], status: "stale" }),
  ];
  const ids = (groups) => groups.map((g) => [g.title, g.nodes.map((x) => x.id).join("")]);
  assert.deepStrictEqual(ids(arrange(nodes, {})), [["", "abcd"]], "by name by default");
  assert.deepStrictEqual(ids(arrange(nodes, { sort: "cpu" })), [["", "cdab"]], "busiest first, unknown last");
  assert.deepStrictEqual(ids(arrange(nodes, { sort: "disk" })), [["", "adbc"]]);
  assert.deepStrictEqual(ids(arrange(nodes, { sort: "status" })), [["", "bdac"]], "trouble first");
  assert.deepStrictEqual(ids(arrange(nodes, { hidden: ["b"], pinned: ["d"] })), [["", "dac"]]);
  assert.deepStrictEqual(ids(arrange(nodes, { group: true })), [["home", "ad"], ["lab", "c"], ["untagged", "b"]]);
  assert.deepStrictEqual(ids(arrange(nodes, { group: true, pinned: ["c"] })), [["pinned", "c"], ["home", "ad"], ["untagged", "b"]]);
  assert.deepStrictEqual(ids(arrange([], {})), []);
  assert.deepStrictEqual(ids(arrange(nodes, { pinned: ["gone", "a"], hidden: ["gone"] })), [["", "abcd"]], "ids of revoked servers match nothing");
});

test("names and tags from servers are escaped in the servers section and the fleet's group titles", () => {
  const fn = (name) => HTML.slice(HTML.indexOf(`function ${name}(`), HTML.indexOf("\n}\n", HTML.indexOf(`function ${name}(`)));
  assert.match(fn("renderServers"), /value="\$\{esc\(typed\(n, "name", n\.name\)\)\}"/);
  assert.match(fn("renderServers"), /value="\$\{esc\(typed\(n, "tags", \(n\.tags \|\| \[\]\)\.join\(", "\)\)\)\}"/);
  assert.match(fn("renderFleet"), /<div class="fgroup">\$\{esc\(g\.title\)\}<\/div>/);
  assert.doesNotMatch(fn("renderServers") + fn("renderFleet"), /\$\{(n\.name|g\.title|n\.tags)/, "nothing unescaped");
});

test("the cpu panel shows iowait and steal, and pressure, coloured when high; the rows hide when an agent sends neither", () => {
  const HL = { ok: "", warn: "hl-amber", crit: "hl-red" };
  const health = pageFunction("health");
  const fmtShare = pageFunction("fmtShare");
  assert.deepStrictEqual([fmtShare(34), fmtShare(0), fmtShare(0.43), fmtShare(14.85), fmtShare(null), fmtShare(NaN)],
    ["34%", "0%", "0.4%", "15%", "–", "–"]);
  const waitHtml = pageFn("waitHtml", { HL, health, fmtShare });
  assert.strictEqual(waitHtml({ iowait: 34, steal: 0 }), '<span class="hl-red">34%</span> / <span class="">0%</span>');
  assert.strictEqual(waitHtml({ iowait: 12 }), '<span class="hl-amber">12%</span> / <span class="">0%</span>', "no steal: 0");
  const pressureHtml = pageFn("pressureHtml", { HL, health, fmtShare });
  assert.strictEqual(pressureHtml({ cpu: { some: 0.43, full: null }, mem: { some: 0, full: 0 }, io: { some: 14.85, full: 13.29 } }),
    '<span class="">0.4%</span> / <span class="">0%</span> / <span class="hl-amber">15%</span>');
  assert.strictEqual(pressureHtml({ cpu: null, mem: null, io: { some: 41 } }), '– / – / <span class="hl-red">41%</span>');
  for (const id of ["cpu-wait-row", "cpu-wait", "cpu-psi-row", "cpu-psi"]) assert.ok(HTML.includes(`id="${id}"`), id);
  assert.match(HTML, /\$\("#cpu-wait-row"\)\.classList\.toggle\("hidden", typeof c\.iowait !== "number"\);/);
  assert.match(HTML, /\$\("#cpu-psi-row"\)\.classList\.toggle\("hidden", !d\.pressure\);/);
});

test("each disk shows its device's read and write rates, once the hub can compare two samples", () => {
  const esc = (x) => String(x).replace(/[&<>"']/g, (m) => "&#" + m.charCodeAt(0) + ";");
  const diskIo = pageFn("diskIo", { esc, fmtRate: (v) => v + " B/s" });
  const io = [{ device: "sdb1", readRate: 4000, writeRate: 0 }, { device: "sda2", readRate: null, writeRate: null }];
  assert.strictEqual(diskIo({ device: "sdb1" }, io), '&nbsp;· <span class="dio">read 4000 B/s · write 0 B/s</span>');
  assert.strictEqual(diskIo({ device: "sda2" }, io), "", "no rate yet");
  assert.strictEqual(diskIo({ mount: "/mnt/nas" }, io), "", "a network share has no device");
  assert.strictEqual(diskIo({ device: "sdb1" }, undefined), "", "an older agent sends no io");
  // the network setting may say bits per second; a disk's throughput is always in bytes
  const UNIT_CHOICES = { temp: ["c", "f"], size: ["binary", "decimal"], rate: ["bytes", "bits"], clock: ["auto", "24h", "12h"] };
  const units = pageFn("units", { cfg: { units: { rate: "bits" } }, UNIT_CHOICES });
  const fmtRate = pageFn("fmtRate", { units, scaled: pageFunction("scaled") });
  assert.strictEqual(fmtRate(4e6), "32 Mbit/s", "the network keeps its setting");
  const real = pageFn("diskIo", { esc, fmtRate });
  assert.strictEqual(real({ device: "sdb1" }, [{ device: "sdb1", readRate: 4194304, writeRate: 0 }]),
    '&nbsp;· <span class="dio">read 4.0 MB/s · write 0 B/s</span>');
  assert.match(HTML, /<span class="\$\{freeCls\}">· \$\{esc\(tr\("disk\.free", \{ size: fmtBytes\(dk\.avail\) \}\)\)\}<\/span>\$\{diskIo\(dk, d\.io\)\}\$\{warn\}/);
});

test("the processes panel lists the busiest and the largest, names escaped, the whole name and the pid in the title", () => {
  const esc = (x) => String(x).replace(/[&<>"']/g, (m) => "&#" + m.charCodeAt(0) + ";");
  const procRows = pageFn("procRows", { esc });
  const rows = procRows([{ pid: 812, name: "<rsync>", cpuPct: 38.5, rss: 5 }], (p) => p.cpuPct + "%");
  assert.strictEqual(rows, '<div class="row" title="&#60;rsync&#62; · pid 812"><span class="k pname">&#60;rsync&#62;</span><span class="v">38.5%</span></div>');
  assert.strictEqual(procRows([], (p) => p), '<span class="muted">none yet</span>', "the first tick has no cpu figures");
  assert.strictEqual(procRows(undefined, (p) => p), '<span class="muted">none yet</span>');
  for (const id of ["procs-cpu", "procs-mem"]) assert.ok(HTML.includes(`id="${id}"`), id);
  assert.match(HTML, /data-panel="procs"/);
  assert.match(HTML, /procRows\(d\.processes\.cpu, p => fmtShare\(p\.cpuPct\)\)/);
  assert.match(HTML, /procRows\(d\.processes\.mem, p => fmtBytes\(p\.rss\)\)/);
});

test("the system panel: updates and security updates, a reboot and its packages, failed units by name", () => {
  const esc = (x) => String(x).replace(/[&<>"']/g, (m) => "&#" + m.charCodeAt(0) + ";");
  const systemHtml = pageFn("systemHtml", { esc });
  assert.deepStrictEqual(systemHtml({ updates: 12, security: 5, rebootRequired: true, rebootPkgs: ["linux-base"],
    failedUnits: ["a<b>.service", "c.service"] }), {
    updates: '12 · <span class="hl-amber">5 security</span>',
    reboot: '<span class="hl-amber">required</span>', rebootTitle: "linux-base",
    failed: '<span class="hl-red">2</span>', units: "a&#60;b&#62;.service, c.service",
  });
  assert.deepStrictEqual(systemHtml({ updates: 0, security: 0, rebootRequired: false, rebootPkgs: [], failedUnits: [] }),
    { updates: "up to date", reboot: "not needed", rebootTitle: "", failed: "none", units: "" });
  assert.deepStrictEqual(systemHtml({ rebootRequired: false, rebootPkgs: [] }),
    { updates: "–", reboot: "not needed", rebootTitle: "", failed: "–", units: "" }, "unknown counts and a container agent: a dash");
  assert.deepStrictEqual(systemHtml({ failedUnits: [] }),
    { updates: "–", reboot: "–", rebootTitle: "", failed: "none", units: "" }, "a host that never writes the reboot flag: a dash");
  for (const id of ["sys-updates", "sys-reboot", "sys-failed", "sys-units"]) assert.ok(HTML.includes(`id="${id}"`), id);
  assert.match(HTML, /data-panel="system"/);
});

test("the hardware panel: the battery, fans (a named one stopped is red) and voltages; names escaped", () => {
  const esc = (x) => String(x).replace(/[&<>"']/g, (m) => "&#" + m.charCodeAt(0) + ";");
  const { STRINGS } = require("../hub/lib/i18n");
  const hardwareHtml = pageFn("hardwareHtml", { esc, STRINGS });
  const html = hardwareHtml({ battery: { capacity: 15, status: "Discharging" },
    fans: [{ label: "CPU <fan>", rpm: 1200 }, { label: "Pump", rpm: 0 }], voltages: [{ label: "Vcore", value: 1.216 }] });
  assert.strictEqual(html,
    '<div class="row"><span class="k">battery</span><span class="v"><span class="hl-red">15%</span> · discharging</span></div>'
    + '<div class="plbl">fans</div>'
    + '<div class="row"><span class="k">CPU &#60;fan&#62;</span><span class="v">1200 rpm</span></div>'
    + '<div class="row"><span class="k">Pump</span><span class="v"><span class="hl-red">0 rpm</span></span></div>'
    + '<div class="plbl">voltages</div>'
    + '<div class="row"><span class="k">Vcore</span><span class="v">1.22 V</span></div>');
  assert.match(hardwareHtml({ battery: { capacity: 30, status: "Charging" } }), /<span class="">30%<\/span> · charging/, "charging: never red");
  assert.match(hardwareHtml({ battery: { capacity: 80, status: "<Odd>" } }), /80%<\/span> · &#60;Odd&#62;/, "a status the dictionary lacks: as sent, escaped");
  assert.strictEqual(hardwareHtml({}), "");
  // what a third-party agent may send, which the hub accepts: nothing to show, so no panel
  for (const d of [{ fans: [] }, { voltages: [] }, { battery: {} }]) assert.strictEqual(hardwareHtml(d), "", JSON.stringify(d));
  assert.match(hardwareHtml({ battery: { status: "Full" } }), /<span class="">–<\/span> · full/, "no capacity: a dash, never undefined%");
  assert.match(HTML, /data-panel="hw"/);
  assert.match(HTML, /\$\("\[data-panel=hw\]"\)\.classList\.toggle\("hidden", !hw \|\| shown\.hw === false\);/, "hidden when there is nothing to show");
});

test("history: each series reads in its unit, and has a name in words", () => {
  const kindOf = pageFunction("kindOf");
  assert.deepStrictEqual(["cpu", "mem", "swap", "iowait", "psi.io", "disk./srv.used", "ctr.web.cpu", "temp", "net.rx", "io.sda1.read",
    "ctr.web.mem", "load1"].map(kindOf), ["pct", "pct", "pct", "share", "share", "pct", "pct", "temp", "net", "io", "bytes", "num"]);
  const { STRINGS } = require("../hub/lib/i18n");
  const seriesLabel = pageFn("seriesLabel", { STRINGS });
  assert.deepStrictEqual(["cpu", "net.rx", "disk./srv.used", "io.sda1.write", "ctr.web.mem", "weird"].map(seriesLabel),
    ["cpu", "network in", "disk /srv", "sda1 write", "web memory", "weird"]);
});

test("history chart: the average line and the low-high band per run of data; a gap is shaded; no data says so", () => {
  const esc = (x) => String(x).replace(/[&<>"']/g, (m) => "&#" + m.charCodeAt(0) + ";");
  const historyChart = pageFn("historyChart", { esc, fmtKind: (k, v) => (v == null ? "–" : v + "%"),
    fmtTime: () => "12:00", fmtTimeOrDay: () => "12:00" });
  const pts = [[0, 10, 5, 20], [60, 20, 10, 30], [120, null, null, null], [180, null, null, null], [240, 40, 30, 50]];
  const svg = historyChart(pts, "pct", "1h");
  assert.strictEqual((svg.match(/<polyline class="hline"/g) || []).length, 2, "two runs of data: two lines");
  assert.strictEqual((svg.match(/<polygon class="hband"/g) || []).length, 2);
  assert.strictEqual((svg.match(/<rect class="hgap"/g) || []).length, 1, "the gap between them is shaded");
  assert.match(svg, /<span>100%<\/span><span>0%<\/span>/, "a share reads on 0 to 100");
  assert.match(svg, /points="0\.0,180\.0 250\.0,160\.0"/, "the line: x across the range, y from the average");
  assert.strictEqual(historyChart([[0, null, null, null]], "pct", "1h"), '<div class="muted">no history yet</div>');
  assert.doesNotMatch(svg, /style=/, "the strict CSP: no style attributes");
});

test("the history panel is in the node view and loads its script when shown", () => {
  for (const id of ["hist-series", "hist-chart", "hist-note"]) assert.ok(HTML.includes(`id="${id}"`), id);
  assert.match(HTML, /data-panel="hist"/);
  assert.match(HTML, /class="hrange" data-r="24h"/);
  assert.match(JS, /lazyScript\("js\/history\.js", "initHistory"\)/);
  assert.match(fs.readFileSync(path.join(__dirname, "..", "www", "sw.js"), "utf8"), /"\/js\/history\.js"/, "kept for the offline copy");
});

test("fleet cards show the numbers chosen in settings", () => {
  const CARD_KEYS = ["cpu", "mem", "temp", "disk", "containers", "iowait", "updates", "battery"];
  assert.match(HTML, new RegExp(`const CARD_KEYS = ${JSON.stringify(CARD_KEYS).replace(/[[\]]/g, "\\$&").replace(/,/g, ", ")};`));
  const cardNumbers = pageFn("cardNumbers", { CARD_KEYS, cfg: { fleet: { card: ["disk", "containers", "bogus"] } } });
  assert.deepStrictEqual(cardNumbers(), ["disk", "containers"]);
  assert.deepStrictEqual(pageFn("cardNumbers", { CARD_KEYS, cfg: {} })(), ["cpu", "mem", "temp"]);
  const cardValue = pageFn("cardValue", { fmtVal: pageFunction("fmtVal"), fmtTemp: () => "" });
  assert.deepStrictEqual([cardValue("iowait", { iowait: 31 }), cardValue("iowait", { iowait: null })], ["31%", "–"]);
  assert.deepStrictEqual([cardValue("updates", { updates: 12, reboot: true }), cardValue("updates", { updates: 0, reboot: false }),
    cardValue("updates", { updates: null, reboot: true }), cardValue("updates", {})], ["12 ↻", "0", "↻", "–"]);
  assert.deepStrictEqual([cardValue("battery", { battery: 87 }), cardValue("battery", { battery: null })], ["87%", "–"]);
  for (const id of ["cfg-f-sort", "cfg-f-group", "cfg-servers"]) assert.ok(HTML.includes(`id="${id}"`), id);
  assert.match(HTML, /for \(const g of arrangeFleet\(fleetNodes, cfg\.fleet \|\| \{\}\)\)/, "renderFleet uses it");
});

test("a server can have its own panel set and sizes; every other server uses the shared one", () => {
  const cfg = { panels: { mem: true, cpu: true, docker: true }, panelSize: { mem: "normal", docker: "full" },
                nodePanels: { nasnasnasnas: { panels: { mem: true, cpu: true, docker: false }, panelSize: { mem: "wide", docker: "full" } } } };
  const panelSet = pageFn("panelSet", { cfg });
  assert.deepStrictEqual(panelSet("nasnasnasnas"), cfg.nodePanels.nasnasnasnas);
  assert.deepStrictEqual(panelSet("othernode234"), { panels: cfg.panels, panelSize: cfg.panelSize });
  assert.deepStrictEqual(panelSet(null), { panels: cfg.panels, panelSize: cfg.panelSize });
  assert.match(HTML, /const set = panelSet\(currentNode \|\| localNode\);/, "the layout uses the shown server's set");
  assert.doesNotMatch(HTML.slice(HTML.indexOf("function applyLayout")), /cfg\.panels\[(p|panel)\] === false|cfg\.panels\.network === false/);
  assert.ok(HTML.includes('id="cfg-p-for"'));
  assert.match(HTML, /data-up/, "order also with buttons, not only drag (touch screens)");
});

test("settings import takes an exported file, keeps only known settings and refuses anything else", () => {
  const importSettings = pageFn("importSettings", {});
  const ok = importSettings(JSON.stringify({ title: "home", units: { temp: "f" }, fleet: { sort: "cpu" }, nodes: "x", __proto__x: 1 }));
  assert.deepStrictEqual(ok, { ok: true, cfg: { title: "home", units: { temp: "f" }, fleet: { sort: "cpu" } }, skipped: ["nodes", "__proto__x"] });
  for (const bad of ["", "nope", "[1,2]", "null", "42", JSON.stringify({ title: 5 }), JSON.stringify({ units: [] })]) {
    const r = importSettings(bad);
    assert.strictEqual(r.ok, false, bad);
    assert.match(r.error, /./);
  }
  assert.strictEqual(importSettings("x".repeat(600 * 1024)).ok, false, "too big");
  assert.ok(HTML.includes('id="cfg-import"'));
});

test("the panel order always lists every panel once, also after an import", () => {
  const cfg = { panelOrder: ["cpu", "cpu", "bogus", "mem"] };
  pageFn("fixPanelOrder", { cfg, DEFAULTS: { panels: { mem: 1, cpu: 1, temp: 1 } } })();
  assert.deepStrictEqual(cfg.panelOrder, ["cpu", "mem", "temp"]);
  assert.match(pageSrc("importFile"), /cfg = deepMerge\(structuredClone\(DEFAULTS\), r\.cfg\);\n  applyManaged\(\); fixPanelOrder\(\);/);
});

test("review: an imported file cannot reach Object.prototype, and nested junk is dropped", () => {
  const deepMerge = pageFn("deepMerge", {});
  deepMerge({}, JSON.parse('{"panels":{"__proto__":{"polluted":"yes"}},"constructor":{"prototype":{"p2":1}}}'));
  assert.strictEqual(({}).polluted, undefined);
  assert.strictEqual(({}).p2, undefined);
  const importSettings = pageFn("importSettings", {});
  const r = importSettings('{"fleet":{"hidden":5,"pinned":["a",3],"card":["cpu"],"sort":"cpu"},"panels":{"__proto__":{"x":1},"mem":true},'
    + '"nodePanels":{"abcdefghijkm":{},"bcdefghijkmn":{"panels":{"mem":false},"panelSize":{"mem":"wide"}}},"portainerEndpoint":2}');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.cfg.fleet, { pinned: ["a"], card: ["cpu"], sort: "cpu" }, "hidden: 5 goes, a number in pinned goes");
  assert.deepStrictEqual(Object.keys(r.cfg.panels), ["mem"]);
  assert.deepStrictEqual(Object.keys(r.cfg.nodePanels), ["bcdefghijkmn"], "a panel set without panels goes");
  assert.strictEqual(r.cfg.portainerEndpoint, 2, "export, then import, keeps every setting");
});

test("review: odd nested settings in config.json fall back instead of breaking the page", () => {
  const arrange = pageFn("arrangeFleet", {});
  const n = [{ id: "a", name: "a", status: "online", tags: [], summary: null }];
  assert.strictEqual(arrange(n, { hidden: 5, pinned: {} })[0].nodes.length, 1);
  const cfg = { panels: { mem: true }, panelSize: {}, nodePanels: { aaaaaaaaaaaa: {}, bbbbbbbbbbbb: { panels: null } } };
  const panelSet = pageFn("panelSet", { cfg });
  assert.strictEqual(panelSet("aaaaaaaaaaaa").panels, cfg.panels);
  assert.strictEqual(panelSet("bbbbbbbbbbbb").panels, cfg.panels);
  assert.deepStrictEqual([...pageFn("hiddenIds", { cfg: { fleet: { hidden: "x" } } })()], []);
});

test("review: hidden servers leave the status dot, the node count and kiosk rotation", () => {
  assert.deepStrictEqual([...pageFn("hiddenIds", { cfg: { fleet: { hidden: ["a", 3] } } })()], ["a"]);
  const fn = (name) => HTML.slice(HTML.indexOf(`function ${name}(`), HTML.indexOf("\n}\n", HTML.indexOf(`function ${name}(`)));
  assert.match(fn("fleetStatus"), /const shown = fleetNodes\.filter\(n => !hidden\.has\(n\.id\)\);/);
  assert.match(fn("startKiosk"), /!hiddenIds\(\)\.has\(n\.id\)/);
});

test("review: revoking the shown server moves the page on; settings rows keep what was not saved yet", () => {
  const fn = (name) => HTML.slice(HTML.indexOf(`function ${name}(`), HTML.indexOf("\n}\n", HTML.indexOf(`function ${name}(`)));
  assert.match(fn("revokeServer"), /route\(\);/);
  assert.match(fn("revokeServer"), /drawPanelCfg\(\);/);
  // what the rows show now, read back from the form
  const row = (id, pin, hide, name, tags) => ({ dataset: { id }, q: { ".srv-pin": { checked: pin }, ".srv-hide": { checked: hide },
    ".srv-name": { value: name }, ".srv-tags": { value: tags } } });
  const form = { "#cfg-f-sort": { value: "cpu" }, "#cfg-f-group": { checked: true } };
  const $ = (sel, root) => (root ? root.q[sel] : form[sel]);
  const $$ = (sel) => sel === "#cfg-servers .srv" ? [row("aaaaaaaaaaaa", true, false, "nas2", "x"), row("bbbbbbbbbbbb", false, true, "b", "")]
    : sel === "#cfg-f-card input:checked" ? [{ value: "disk" }] : [];
  const state = pageFn("readServersForm", { $, $$ })();
  assert.deepStrictEqual(state, { sort: "cpu", group: true, card: ["disk"], pinned: ["aaaaaaaaaaaa"], hidden: ["bbbbbbbbbbbb"],
    names: { aaaaaaaaaaaa: { name: "nas2", tags: "x" }, bbbbbbbbbbbb: { name: "b", tags: "" } } });
  assert.match(fn("showSettings"), /loadNodes\(\)\.then\(\(\) => \{[^}]*renderServers\(\{ keep: true \}\);/);
});

test("review: a cancelled import changes nothing; zone clocks stay 24 hour unless asked", () => {
  const fn = (name) => HTML.slice(HTML.indexOf(`function ${name}(`), HTML.indexOf("\n}\n", HTML.indexOf(`function ${name}(`)));
  // what settings go back to when closed unsaved is taken when they open, not when an import redraws them
  assert.match(pageSrc("closeSettings"), /restoreSettings\(\);/);
  assert.match(pageSrc("restoreSettings"), /cfg = settingsSaved;/);
  assert.match(pageSrc("showSettings"), /if \(opening\) markSettingsSaved\(\); else drawDirty\(\);/);
  assert.doesNotMatch(JS, /beforeImport/);
  const seen = [];
  const D = class { toLocaleTimeString(loc, o) { seen.push([loc, o.hour12]); return ""; } };
  const u = (clock) => () => ({ clock });
  pageFn("fmtTime", { units: u("auto") })(new D(), "Asia/Kolkata");
  pageFn("fmtTime", { units: u("auto") })(new D());
  pageFn("fmtTime", { units: u("12h") })(new D(), "Asia/Kolkata");
  assert.deepStrictEqual(seen, [["en-GB", undefined], [undefined, undefined], [undefined, true]]);
});

test("conf.d values win over a copy saved in this browser, and their fields are marked managed", () => {
  const DEFAULTS = { title: "file", units: { temp: "f", clock: "12h" }, panels: { mem: false }, _managed: ["title", "units.temp", "panels.mem", 5] };
  const cfg = { title: "browser", units: { temp: "c", clock: "24h" }, panels: { mem: true, cpu: true } };
  pageFn("applyManaged", { cfg, DEFAULTS, managedPaths: pageFn("managedPaths", { DEFAULTS }) })();
  assert.deepStrictEqual(cfg, { title: "file", units: { temp: "f", clock: "24h" }, panels: { mem: false, cpu: true } });
  DEFAULTS.units.temp = "c";
  assert.strictEqual(cfg.units.temp, "f", "a copy, not the same object");
  const sel = pageFn("managedSelector", {});
  assert.strictEqual(sel("title"), "#cfg-name");
  assert.strictEqual(sel("units.temp"), "#cfg-u-temp");
  assert.strictEqual(sel("fleet.card"), "#cfg-f-card input");
  assert.strictEqual(sel("panels.mem"), '#cfg-panels [data-p="mem"] [data-vis]');
  assert.strictEqual(sel("panelSize.docker"), '#cfg-panels [data-p="docker"] [data-sz]');
  assert.strictEqual(sel("style"), "#cfg-def-style");
  assert.strictEqual(sel("nonsense"), null);
  assert.match(HTML, /cfg = saved \? deepMerge\(structuredClone\(DEFAULTS\), saved\) : structuredClone\(DEFAULTS\);\n  applyManaged\(\);/);
  const fn = (name) => HTML.slice(HTML.indexOf(`function ${name}(`), HTML.indexOf("\n}\n", HTML.indexOf(`function ${name}(`)));
  assert.match(fn("renderServers"), /const byFile = ` disabled title=/);
  assert.match(fn("renderServers"), /\(n\.managed \|\| \[\]\)\.includes\("tags"\) \? byFile/, "file-managed tags cannot be edited");
  assert.match(fn("showSettings"), /markManaged\(\);/);
});

test("conf.d review: a file with a few panels keeps the built-in panel list and sizes (fresh hub)", async () => {
  const src = HTML.slice(HTML.indexOf("async function loadConfig("), HTML.indexOf("\n}\n", HTML.indexOf("async function loadConfig(")) + 2);
  const helpers = ["deepMerge", "fixPanelOrder", "managedPaths", "applyManaged"].map((n) =>
    HTML.slice(HTML.indexOf(`function ${n}(`), HTML.indexOf("\n}\n", HTML.indexOf(`function ${n}(`)) + 2)).join("\n");
  const fromHub = { panels: { weather: false }, panelSize: { docker: "full" }, _managed: ["panelSize.docker", "panels.weather"] };
  const run = new Function("fetch", "lsGet", `let DEFAULTS = {}, cfg = {}; ${helpers}\n${src}\nreturn loadConfig().then(() => ({ DEFAULTS, cfg }));`);
  const { cfg } = await run(async () => ({ ok: true, json: async () => structuredClone(fromHub) }), () => null);
  assert.deepStrictEqual(cfg.panelOrder, ["mem", "cpu", "temp", "hist", "storage", "network", "docker", "procs", "system", "hw", "clocks", "weather"]);
  assert.strictEqual(cfg.panels.weather, false);
  assert.strictEqual(cfg.panels.mem, 1, "built-in panels stay");
  assert.deepStrictEqual([cfg.panelSize.storage, cfg.panelSize.docker], ["wide", "full"]);
});

test("conf.d review: the page never sends a managed field, never drags a managed order, and managed panels are the shared set", async () => {
  const sent = [];
  const row = { dataset: { id: "abcdefghijkm", managed: "tags" }, q: { ".srv-name": { value: "nas2" }, ".srv-tags": { value: "storage" } } };
  const saveServer = pageFn("saveServer", {
    $: (sel, root) => root.q[sel], toast: () => {}, loadNodes: async () => {},
    postJson: appLib({ fetch: async (url, o) => { sent.push(JSON.parse(o.body)); return { ok: true, json: async () => ({}) }; } }).postJson,
  });
  await saveServer(row);
  assert.deepStrictEqual(sent, [{ name: "nas2" }]);
  const fn = (name) => HTML.slice(HTML.indexOf(`function ${name}(`), HTML.indexOf("\n}\n", HTML.indexOf(`function ${name}(`)));
  assert.match(fn("renderServers"), /data-managed="\$\{esc\(\(n\.managed \|\| \[\]\)\.join\(" "\)\)\}"/);
  assert.match(fn("drawPanelCfg"), /draggable="\$\{orderManaged \? "false" : "true"\}"/);
  assert.match(fn("drawPanelCfg"), /if \(orderManaged\) return;/);
  const disabled = [];
  const markManaged = pageFn("markManaged", { panelFor: "abcdefghijkm", managedPaths: () => ["panels.mem", "title"],
    managedSelector: (p) => p, $$: (sel) => { if (sel !== "#overlay .managed") disabled.push(sel); return []; } });
  markManaged();
  assert.deepStrictEqual(disabled, ["title"], "a server's own panel set is not what files set");
});


test("strict CSP (spec 10.5): no inline script, no event-handler attributes, no style attributes", () => {
  const { MARKUP } = require("./helpers/page");
  for (const tag of MARKUP.match(/<script\b[^>]*>/g)) assert.match(tag, /\ssrc="[^"]+"/, `inline script: ${tag}`);
  assert.doesNotMatch(MARKUP, /<style\b/, "no inline stylesheet");
  assert.doesNotMatch(MARKUP, /\son[a-z]+="/, "no event-handler attributes");
  assert.doesNotMatch(MARKUP, /\sstyle="/, "no style attributes in the markup");
  assert.doesNotMatch(JS, /\sstyle="|\sstyle=\\"/, "none in generated markup either: sizes go through data-w / data-h");
  assert.doesNotMatch(JS + BOOT, /\beval\(|new Function\(|setTimeout\("/, "no string evaluation");
  // the settings panel and the login form load when opened, not with the page
  assert.doesNotMatch(MARKUP, /js\/settings\.js/);
  assert.match(JS, /lazyScript\("js\/settings\.js", "initSettings"\)/);
});

test("review: a settings.js that does not load or run tells the person to reload, and is not appended twice", async () => {
  const appended = [];
  const toasts = [];
  const window = {};
  const document = { createElement: () => ({}), head: { appendChild: (s) => appended.push(s) } };
  const lazyScript = pageFn("lazyScript", { lazy: {}, buildQuery: "", window, document });
  // settings.js "loaded" but defines nothing: the hub sent its login page instead (session over)
  const openSettings = pageFn("openSettings", { settingsSeq: 0, lazyScript, toast: (m) => toasts.push(m), showSettings: () => { throw new Error("never"); } });
  const first = openSettings();
  appended[0].onload();
  await first;
  assert.match(toasts[0], /reload the page/);
  // asked for again; it runs, but its setup fails: from then on only the setup runs again
  const second = openSettings();
  window.initSettings = () => { throw new Error("half-run"); };
  appended[1].onload();
  await second;
  await openSettings();
  assert.strictEqual(appended.length, 2, "a half-run settings.js is never appended again (its declarations would clash)");
  assert.strictEqual(toasts.length, 3);
});

test("review: boot.js runs in <head> before the stylesheet, synchronously; app.js is deferred", () => {
  const { MARKUP } = require("./helpers/page");
  const head = MARKUP.slice(0, MARKUP.indexOf("</head>"));
  const boot = head.indexOf('<script src="boot.js"></script>');
  assert.ok(boot > 0, "boot.js in <head>, with no defer or async");
  assert.ok(boot < head.indexOf('<link rel="stylesheet" href="app.css">'), "before the stylesheet: the look is set before the first paint");
  assert.match(head, /<script src="js\/app\.js" defer><\/script>/);
});

test("history chart: a busy container above 100 % stays on the chart, a lone point shows, a missed heartbeat minute is not a gap", () => {
  const esc = (x) => String(x);
  const historyChart = pageFn("historyChart", { esc, fmtKind: (k, v) => (v == null ? "–" : v + "%"), fmtTimeOrDay: () => "" });
  assert.match(historyChart([[0, 250, 200, 300], [60, 100, 90, 110]], "pct", "1h"), /<span>300%<\/span><span>0%<\/span>/, "scale reaches the highest");
  const lone = historyChart([[0, null, null, null], [60, 50, 50, 50], [120, null, null, null]], "pct", "1h");
  assert.match(lone, /<polyline class="hline" vector-effect="non-scaling-stroke" points="250\.0,100\.0 750\.0,100\.0"\/>/, "a lone point: a short segment");
  const jitter = [[0, 10, 10, 10], [60, 20, 20, 20], [120, null, null, null], [180, 30, 30, 30], [240, 40, 40, 40]];
  const bridged = historyChart(jitter, "pct", "1h", 1);
  assert.strictEqual((bridged.match(/<polyline/g) || []).length, 1, "one missed minute: one line");
  assert.doesNotMatch(bridged, /hgap/);
  assert.strictEqual((historyChart(jitter, "pct", "1h", 0).match(/<polyline/g) || []).length, 2, "no bridge: two runs");
  const outage = [[0, 10, 10, 10], [60, null, null, null], [120, null, null, null], [180, 30, 30, 30]];
  assert.match(historyChart(outage, "pct", "1h", 1), /hgap/, "longer than a heartbeat: a gap");
});

// history.js run with stubbed DOM and fetch: answers arrive when the test says so
function historyHarness(fetchImpl, store = {}) {
  const els = {};
  const el = (sel) => (els[sel] = els[sel] || { innerHTML: "", textContent: "", value: "", classList: { toggle() {} } });
  const src = fs.readFileSync(path.join(__dirname, "..", "www", "js", "history.js"), "utf8");
  const env = { lsGet: (k) => store[k] ?? null, lsSet: (k, v) => { store[k] = v; }, $: el, $$: () => [], fetch: fetchImpl,
    esc: (x) => String(x), tr: (k, v) => k + (v ? ":" + JSON.stringify(v) : ""), STRINGS: {}, fmtShare: (v) => v + "%", fmtTemp: String, fmtRate: String, fmtBytes: String,
    fmtTime: () => "", currentNode: "nodeaaaaaaaa", localNode: "nodeaaaaaaaa", lastData: { interval: 60 } };
  Object.assign(env, appLib(env));
  const api = new Function(...Object.keys(env), `${src}; return { loadHistory, histState };`)(...Object.values(env));
  return { ...api, els };
}
const later = () => { let done; const p = new Promise((r) => { done = r; }); return { p, done }; };
const answer = (body) => ({ ok: true, json: async () => body });

test("history: a late answer never draws over a newer one", async () => {
  const pending = [];
  const tick = () => new Promise((r) => setImmediate(r));
  const h = historyHarness((url) => { const l = later(); pending.push({ url, l }); return l.p; }, { "hist.range": "7d" });
  const first = h.loadHistory(true);
  pending[0].l.done(answer({ series: ["cpu"] }));          // the list
  await tick();
  assert.match(pending[1].url, /range=7d/);
  h.histState.range = "24h";                                 // the user picks 24h while 7d is on its way
  const second = h.loadHistory(true);
  await tick();
  pending[2].l.done(answer({ series: ["cpu"] }));          // the second load's list (asked every time)
  await tick();
  const newer = pending.find((x) => /range=24h/.test(x.url));
  newer.l.done(answer({ step: 60, points: [[0, 2, 2, 2]] }));
  await second;
  pending[1].l.done(answer({ step: 600, points: [[0, 9, 9, 9]] }));   // the stale 7d answer, last
  await first;
  assert.match(h.els["#hist-note"].textContent, /"avg":"2%"/);
  assert.doesNotMatch(h.els["#hist-note"].textContent + h.els["#hist-chart"].innerHTML, /9%/, "the stale answer is never drawn");
});

test("history: a series list that failed is asked again; a container past 24 h shows its 24 h", async () => {
  const urls = [];
  let listOk = false;
  const h = historyHarness(async (url) => {
    urls.push(url);
    if (/series=list/.test(url)) return listOk ? answer({ series: ["cpu", "ctr.web.cpu"] }) : { ok: false, json: async () => ({}) };
    return answer({ step: 60, points: [[0, 1, 1, 1]] });
  }, { "hist.range": "7d", "hist.series": "ctr.web.cpu" });
  await h.loadHistory(true);
  assert.strictEqual((h.els["#hist-series"] || { innerHTML: "" }).innerHTML, "", "no list: an empty picker");
  listOk = true;
  await h.loadHistory(false);                               // the next tick: the list again
  assert.match(h.els["#hist-series"].innerHTML, /ctr\.web\.cpu/);
  assert.match(urls.at(-1), /series=ctr\.web\.cpu&range=24h/, "containers keep 24 h");
  assert.match(h.els["#hist-note"].textContent, /hist\.ctr24/);
  const bad = historyHarness(async () => answer({ series: [] }), { "hist.range": "2h" });
  assert.strictEqual(bad.histState.range, "24h", "a stored range it does not know: 24h");
});

// alerts (spec 8, 10.1): badges on the header, tabs and cards, and the alerts view
const escA = (x) => String(x).replace(/[&<>"']/g, (m) => "&#" + m.charCodeAt(0) + ";");
test("alert badge: a count coloured by the worst severity, words for a screen reader, nothing when none", () => {
  const alertBadge = pageFn("alertBadge", { badgeWords: pageFn("badgeWords", {}), esc: escA, ALERT_SEV: appLib({}).ALERT_SEV });
  assert.strictEqual(alertBadge(null), "");
  assert.strictEqual(alertBadge({ count: 0, worst: "critical" }), "");
  assert.strictEqual(alertBadge({ count: 3, worst: "critical" }), '<span class="abadge critical" role="img" aria-label="alerts: 3, worst critical" title="alerts: 3, worst critical">3</span>');
  assert.match(alertBadge({ count: 1, worst: "<odd>" }), /^<span class="abadge info" role="img" aria-label="alerts: 1, worst info" title="alerts: 1, worst info">1<\/span>$/, "a severity the page does not know: info");
});

test("the header adds up every node's badge and takes the worst colour", () => {
  const el = fakeEl();
  const run = (fleetNodes) => { pageFn("renderAlertCount", { badgeWords: pageFn("badgeWords", {}), $: (s) => (s === "#btn-alerts" ? fakeEl() : el), fleetNodes, hiddenIds: () => new Set(), ALERT_SEV: appLib({}).ALERT_SEV })(); return [el.className, el.textContent]; };
  assert.deepStrictEqual(run([{ alerts: { count: 2, worst: "info" } }, { alerts: { count: 1, worst: "warning" } }, { alerts: null }]),
    ["abadge warning", "3"]);
  assert.deepStrictEqual(run([{ alerts: null }, {}]), ["abadge info hidden", ""], "none: hidden");
});

test("the tabs and the fleet cards carry each node's alert badge", () => {
  assert.match(JS, /\$\{esc\(n\.name\)\}\$\{alertBadge\(n\.alerts\)\}<\/button>/);
  assert.match(JS, /\$\{esc\(n\.name\)\}\$\{alertBadge\(n\.alerts\)\}<\/div>/);
});

test("alerts view: firing worst first with mute buttons, running mutes with unmute, recent events with why they were quiet", () => {
  const { STRINGS } = require("../hub/lib/i18n");
  const env = { esc: escA, STRINGS, fmtShare: (v) => v + "%", fmtTemp: (v) => v + "°C", fmtDur: () => "5m",
    fmtTime: () => "12:00", Date };
  Object.assign(env, appLib(env));
  const scope = new Function(...Object.keys(env), "tr", `${fs.readFileSync(path.join(__dirname, "..", "www", "js", "alerts.js"), "utf8")};
    return { alertsHtml, ruleLabel, alertValue };`)(...Object.values(env), tr);
  assert.deepStrictEqual(["disk_full", "security_updates", "my_rule"].map(scope.ruleLabel), ["disk full", "security updates", "my_rule"]);
  assert.deepStrictEqual([["disk_full", 92], ["temperature", 86], ["failed_units", 2], ["reboot_required", 1], ["cpu", null]]
    .map(([r, v]) => scope.alertValue(r, v)), ["92%", "86°C", "2", "", ""]);
  const now = Date.now();
  const html = scope.alertsHtml({
    firing: [
      { rule: "reboot_required", severity: "info", node: "nodeaaaaaaaa", nodeName: "nas", value: 1, since: now, firedAt: now, muted: true },
      { rule: "disk_critical", severity: "critical", node: "nodeaaaaaaaa", nodeName: "nas", sub: "/srv<x>", value: 96, since: now, firedAt: now },
    ],
    mutes: { rules: { cpu: now + 3600000 }, nodes: { nodebbbbbbbb: now + 3600000 } },
    recent: [{ kind: "resolved", rule: "memory", severity: "warning", node: "nodeaaaaaaaa", nodeName: "nas", value: 80, at: now, quiet: "muted" },
             { kind: "firing", rule: "offline", severity: "critical", node: "nodebbbbbbbb", nodeName: "pi", at: now }],
  }, { nodebbbbbbbb: "pi" });
  const rows = html.split('<div class="arow');
  assert.match(rows[1], /critical<\/span><span class="awhat">disk critical <span class="asub">\/srv&#60;x&#62;<\/span> <b>96%<\/b>/, "critical first, escaped");
  assert.match(rows[1], /<button data-mute="rule" data-id="disk_critical">mute rule<\/button><button data-mute="node" data-id="nodeaaaaaaaa">mute server<\/button>/);
  assert.match(rows[2], /^ amuted">.*reboot required.*<i>muted<\/i>/, "a muted alert is listed and marked");
  assert.match(rows[3], /rule: cpu<\/span><span class="asince">until (\w+ \d+ )?12:00<\/span>.*data-unmute="rule" data-id="cpu">unmute/);
  assert.match(rows[4], /server: pi<\/span>.*data-unmute="node" data-id="nodebbbbbbbb"/);
  assert.match(rows[5], /resolved: memory <b>80%<\/b><\/span><span class="anode">nas<\/span><span class="asince">12:00<\/span><span class="aacts"><i>muted<\/i>/);
  assert.match(rows[6], /fired: offline <b><\/b>.*<span class="anode">pi<\/span>/);
  assert.doesNotMatch(html, /style=/, "the strict CSP: no style attributes");
  const empty = scope.alertsHtml({ firing: [], recent: [], mutes: { rules: {}, nodes: {} } }, {});
  assert.match(empty, /nothing is firing/);
  assert.match(empty, /no alerts yet/);
  assert.doesNotMatch(empty, /unmute/, "no mutes: no mute list");
});

// alerts.js run with stubbed DOM and fetch
function alertsHarness(fetchImpl) {
  const els = {}, toasts = [], calls = { loadNodes: 0, renderFleetIfShown: 0 };
  const el = (sel) => (els[sel] = els[sel] || { innerHTML: "", value: "86400000" });
  const env = { $: el, fetch: fetchImpl, esc: (x) => String(x), tr: (k) => k, STRINGS: {}, fmtShare: String, fmtTemp: String,
    fmtDur: String, fmtTime: () => "", fleetNodes: [], toast: (m, err) => toasts.push([m, !!err]), hubStateOf: () => "ok",
    loadNodes: async () => { calls.loadNodes++; }, renderFleetIfShown: () => { calls.renderFleetIfShown++; } };
  Object.assign(env, appLib(env));
  const src = fs.readFileSync(path.join(__dirname, "..", "www", "js", "alerts.js"), "utf8");
  const api = new Function(...Object.keys(env), `${src}; return { loadAlerts, muteAlert, initAlerts };`)(...Object.values(env));
  return { ...api, els, toasts, calls };
}

test("alerts view: a late answer never draws over a newer one; a failed load says so", async () => {
  const pending = [];
  const h = alertsHarness(() => { const l = later(); pending.push(l); return l.p; });
  const first = h.loadAlerts(), second = h.loadAlerts();
  pending[1].done(answer({ firing: [], recent: [], mutes: {} }));
  await second;
  pending[0].done(answer({ firing: [{ rule: "cpu", severity: "warning", node: "x", since: 0 }], recent: [], mutes: {} }));
  await first;
  assert.match(h.els["#alerts-body"].innerHTML, /alerts\.none/, "the newer answer stays");
  const bad = alertsHarness(async () => ({ ok: false, json: async () => ({}) }));
  await bad.loadAlerts();
  assert.match(bad.els["#alerts-body"].innerHTML, /alerts\.failed/);
});

test("alerts view: mute sends the rule or node and the chosen time, unmute sends now; the badges follow", async () => {
  const sent = [];
  const h = alertsHarness(async (url, opt) => {
    if (opt && opt.method === "POST") { sent.push([url, JSON.parse(opt.body)]); return { ok: true, json: async () => ({ ok: true }) }; }
    return answer({ firing: [], recent: [], mutes: {} });
  });
  // the hub counts the time from its own clock, and an unmute is until 0: a browser whose clock is off changes nothing
  await h.muteAlert("rule", "disk_full", 86400000);
  await h.muteAlert("node", "nodeaaaaaaaa", 0);
  assert.deepStrictEqual(sent, [["/__ctl/alerts/mute", { rule: "disk_full", for: 86400000 }], ["/__ctl/alerts/mute", { node: "nodeaaaaaaaa", until: 0 }]]);
  assert.deepStrictEqual(h.toasts, [["alerts.muted", false], ["alerts.unmuted", false]]);
  assert.deepStrictEqual(h.calls, { loadNodes: 2, renderFleetIfShown: 2 });
  const no = alertsHarness(async (url, opt) => (opt ? { ok: false, status: 400 } : answer({})));
  await no.muteAlert("rule", "cpu", 3600000);
  assert.deepStrictEqual(no.toasts, [["alerts.muteFailed", true]]);
  // the buttons: a click mutes for the time chosen above the list
  h.initAlerts();
  const btn = { dataset: { mute: "node", id: "nodebbbbbbbb" }, disabled: false };
  h.els["#alerts-for"] = { value: "3600000" };
  h.els["#alerts-body"].onclick({ target: { closest: () => btn } });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(btn.disabled, true, "one click, one request");
  assert.deepStrictEqual(sent[2][1], { node: "nodebbbbbbbb", for: 3600000 });
});

test("the alerts view is a dialog loaded on first use: [a], its button, esc; kept for the offline copy", () => {
  for (const id of ["alerts-overlay", "alerts-body", "alerts-for", "btn-alerts", "alerts-count", "alerts-close"]) assert.ok(HTML.includes(`id="${id}"`), id);
  assert.match(JS, /lazyScript\("js\/alerts\.js", "initAlerts"\)/);
  assert.match(JS, /if \(e\.key === "a"\)/);
  assert.match(JS, /if \(e\.key === "Escape"\) \{ closeSettings\(\); closeAlerts\(\);/);
  assert.match(fs.readFileSync(path.join(__dirname, "..", "www", "sw.js"), "utf8"), /"\/js\/alerts\.js"/);
});

test("alerts view: an alert held back by its offline server says so; a mute row has its own columns", () => {
  const { STRINGS } = require("../hub/lib/i18n");
  const env = { esc: escA, STRINGS, fmtShare: (v) => v + "%", fmtTemp: String, fmtDur: () => "5m", fmtTime: () => "12:00", Date };
  Object.assign(env, appLib(env));
  const { alertsHtml } = new Function(...Object.keys(env), "tr", `${fs.readFileSync(path.join(__dirname, "..", "www", "js", "alerts.js"), "utf8")};
    return { alertsHtml };`)(...Object.values(env), tr);
  const now = Date.now();
  const html = alertsHtml({ firing: [{ rule: "reboot_required", severity: "info", node: "n", nodeName: "nas", since: now, quiet: "offline" }],
    mutes: { rules: { cpu: now + 1 }, nodes: {} }, recent: [] }, {});
  assert.match(html, /<div class="arow amuted">.*<i>server offline<\/i>/, "held back: dimmed and named");
  assert.match(html, /<div class="arow amrow"><span class="awhat">rule: cpu/);
  assert.match(require("./helpers/page").CSS, /\.arow\.amrow \{ grid-template-columns: minmax\(0, 1fr\) max-content 200px; \}/);
});

test("alerts view: 'for <time>' counts from the hub's clock (its now), never below 0, whatever the browser's clock says", () => {
  const { STRINGS } = require("../hub/lib/i18n");
  const durs = [];
  const env = { esc: escA, STRINGS, fmtShare: String, fmtTemp: String, fmtDur: (s) => { durs.push(s); return "d"; }, fmtTime: () => "12:00", Date };
  Object.assign(env, appLib(env));
  const { alertsHtml } = new Function(...Object.keys(env), "tr", `${fs.readFileSync(path.join(__dirname, "..", "www", "js", "alerts.js"), "utf8")};
    return { alertsHtml };`)(...Object.values(env), tr);
  const hubNow = Date.now() - 86400000;   // the browser runs a day ahead
  alertsHtml({ now: hubNow, firing: [{ rule: "cpu", severity: "warning", node: "n", since: hubNow - 300000 },
    { rule: "memory", severity: "warning", node: "n", since: hubNow + 60000 }], recent: [], mutes: {} }, {});
  assert.deepStrictEqual(durs, [300, 0]);
});

test("keys typed into the alerts dialog's choice stay there; behind an open dialog only [a] and esc act", () => {
  assert.match(JS, /if \(\["INPUT", "TEXTAREA", "SELECT"\]\.includes\(e\.target\.tagName\) && e\.key !== "Escape"\) return;/);
  assert.match(JS, /if \(\$\("#alerts-overlay"\)\.classList\.contains\("open"\)\) \{\n\s+if \(e\.key === "a" \|\| e\.key === "Escape"\) closeAlerts\(\);\n\s+return;\n\s+\}/);
});

// the rule editor (spec 8.1), in alerts.js
function rulesScope(extra = {}) {
  const { STRINGS } = require("../hub/lib/i18n");
  const { defaultsForPage } = require("../hub/lib/alertrules");
  const env = { esc: escA, STRINGS, fmtShare: String, fmtTemp: String, fmtDur: String, fmtTime: () => "", Date,
    units: () => ({ temp: "c" }), tempUnit: () => "°C", fleetNodes: [], $: () => ({}), $$: () => [], toast() {}, fetch: async () => answer({}),
    loadNodes: async () => {}, renderFleetIfShown() {}, hubStateOf: () => "ok" };
  Object.assign(env, appLib(env), extra);
  const src = fs.readFileSync(path.join(__dirname, "..", "www", "js", "alerts.js"), "utf8");
  const api = new Function(...Object.keys(env), "tr", `${src}; return { rulesRows, rulesFile, rulesHtml, readRules, saveRules, rulesAction, rulesState, shown, typed, initAlerts,
    chState, chRows, chFile, chHtml, readChannels, testChannel, saveChannels, chAction, loadRules, loadChannels, alertsChanged, forgetAlertEdits, errorRow, saveFailed,
    alertsHtmlWith: (info, d) => { alertRuleInfo = info; return alertsHtml(d, {}); } };`)(...Object.values(env), tr);
  api.rulesState.defaults = JSON.parse(JSON.stringify(defaultsForPage()));
  api.rulesState.metrics = require("../hub/lib/alertrules").METRICS;
  return api;
}

test("rule editor: the saved file and the defaults become rows, and rows become the smallest file again", () => {
  const s = rulesScope();
  const D = s.rulesState.defaults;
  assert.deepStrictEqual(s.rulesFile(s.rulesRows({ rules: [] }, D), D), { rules: [] }, "nothing changed: nothing kept");
  const saved = { rules: [   // in the defaults' order, as the editor writes it
    { id: "offline", overrides: [{ node: "nodeaaaaaaaa", off: true }] },
    { id: "disk_full", threshold: 85, clear: 80 },
    { id: "cpu", off: true, overrides: [{ tag: "lab", threshold: 99 }] },
    { id: "c_b", name: "backup", metric: "disk.used", op: ">=", threshold: 70, for: 0, clear: null, severity: "warning", scope: { node: "nodeaaaaaaaa" }, sub: "/b" },
  ] };
  const rows = s.rulesRows(saved, D);
  assert.deepStrictEqual(rows.find((r) => r.id === "cpu"), { id: "cpu", own: false, metric: "cpu", op: ">=", threshold: 95, for: 15, clear: null,
    severity: "warning", on: false, overrides: [{ who: "tag:lab", threshold: 99, off: false }] });
  assert.strictEqual(rows[rows.length - 1].scope, "node:nodeaaaaaaaa");
  assert.deepStrictEqual(s.rulesFile(rows, D), saved, "round trip");
  rows.find((r) => r.id === "memory").clear = 85;
  rows.find((r) => r.id === "disk_full").clear = null;
  const f = s.rulesFile(rows, D).rules;
  assert.deepStrictEqual(f.find((r) => r.id === "memory"), { id: "memory", clear: 85 });
  assert.deepStrictEqual(f.find((r) => r.id === "disk_full"), { id: "disk_full", threshold: 85, clear: null }, "no hysteresis: null, not the default");
});

test("rule editor: the form escapes every name, leaves out what a rule cannot set, and shows temperatures in °F when asked", () => {
  const s = rulesScope({ fleetNodes: [{ id: "nodeaaaaaaaa", name: "<nas>", tags: ["l&b"] }] });
  const D = s.rulesState.defaults;
  const rows = s.rulesRows({ rules: [
    { id: "offline", overrides: [{ node: "nodeaaaaaaaa", off: true }] },
    { id: "c_x", name: "<img src=x>", metric: "temp", op: ">=", threshold: 70, for: 0, clear: null, severity: "info", scope: { tag: "gone" } },
  ] }, D);
  const html = s.rulesHtml(rows);
  assert.doesNotMatch(html, /<img|<nas>|style=/);
  assert.match(html, /value="&#60;img src=x&#62;"/);
  assert.match(html, /<option value="node:nodeaaaaaaaa" selected>server &#60;nas&#62;<\/option>/, "the override names its server");
  assert.match(html, /<option value="tag:gone" selected>gone<\/option>/, "a tag no server has any more is kept");
  const off = html.split('<div class="rule')[1];
  assert.doesNotMatch(off, /data-f="threshold"|data-f="for"|data-f="clear"/, "offline: its time follows the heartbeat");
  assert.match(off, /data-of="off" checked disabled/);
  const reboot = html.split('<div class="rule').find((x) => x.includes(">reboot required<"));
  assert.doesNotMatch(reboot, /data-f="threshold"|data-f="clear"/, "true or false: no threshold");
  assert.match(reboot, /data-f="for"/);
  const f = rulesScope({ units: () => ({ temp: "f" }), tempUnit: () => "°F" });
  assert.match(f.rulesHtml(f.rulesRows({ rules: [] }, f.rulesState.defaults)), /data-f="threshold" value="185"[^>]*><span class="unit">°F</, "85 °C reads 185 °F");
  assert.deepStrictEqual([f.typed("temp", 185), f.typed("temp", 98.6), f.typed("cpu", 50), f.shown("temp", 85.3)], [85, 37, 50, 185.5]);
});

// a fake form: what the editor reads back
function fakeRule(i, fields, overrides = []) {
  const f = (attr, k, v) => ({ dataset: { [attr]: k }, value: v, checked: v === true });
  const line = Object.entries(fields).map(([k, v]) => f("f", k, v));
  const ovs = overrides.map((o, j) => ({ dataset: { o: String(j) }, querySelector: (sel) => {
    const k = /data-of=(\w+)/.exec(sel)[1];
    return o[k] === undefined ? null : f("of", k, o[k]);
  } }));
  return { dataset: { i: String(i) }, querySelectorAll: (sel) => (sel.includes("[data-f]") ? line : sel.includes(".rov") ? ovs : []) };
}

test("rule editor: the form is read back into the rules, temperatures from °F, a true-or-false rule kept at 1", () => {
  let form = [];
  const s = rulesScope({ $$: () => form, units: () => ({ temp: "f" }), tempUnit: () => "°F" });
  s.rulesState.rows = s.rulesRows({ rules: [] }, s.rulesState.defaults);
  const t = s.rulesState.rows.findIndex((r) => r.id === "temperature");
  const rb = s.rulesState.rows.findIndex((r) => r.id === "reboot_required");
  form = [fakeRule(t, { on: true, threshold: "176", for: "3", clear: "", severity: "critical" }, [{ who: "tag:lab", threshold: "194", off: false }]),
          fakeRule(rb, { on: false, for: "0", severity: "info" })];
  s.rulesState.rows[t].overrides.push({ who: "", threshold: null, off: false });
  s.readRules();
  assert.deepStrictEqual(s.rulesState.rows[t], { id: "temperature", own: false, metric: "temp", op: ">=", threshold: 80, for: 3, clear: null,
    severity: "critical", on: true, overrides: [{ who: "tag:lab", threshold: 90, off: false }] });
  assert.deepStrictEqual([s.rulesState.rows[rb].on, s.rulesState.rows[rb].threshold], [false, 1]);
});

test("rule editor: save sends the file and shows what the hub refused; add, remove and overrides change the rows", async () => {
  const sent = [], toasts = [];
  let reply = { ok: false, status: 400, json: async () => ({ error: "rules[0]: severity: one of critical, warning, info" }) };
  const s = rulesScope({ fetch: async (url, opt) => { if (opt) { sent.push(JSON.parse(opt.body)); return reply; } return answer({}); },
    toast: (m, err) => toasts.push([m, !!err]), fleetNodes: [{ id: "nodeaaaaaaaa", name: "nas", tags: [] }], $: () => ({ innerHTML: "" }) });
  s.rulesState.rows = s.rulesRows({ rules: [] }, s.rulesState.defaults);
  s.rulesAction("add");
  const own = s.rulesState.rows[s.rulesState.rows.length - 1];
  assert.match(own.id, /^c_[a-z0-9]{1,16}$/);
  assert.deepStrictEqual([own.own, own.name, own.metric, own.scope], [true, "new rule", "disk.used", ""]);
  s.rulesAction("addov", 1);
  assert.deepStrictEqual(s.rulesState.rows[1].overrides, [{ who: "node:nodeaaaaaaaa", threshold: 90, off: false }]);
  s.rulesAction("addov", 0);
  assert.deepStrictEqual(s.rulesState.rows[0].overrides, [{ who: "node:nodeaaaaaaaa", threshold: null, off: true }], "offline: only off");
  s.rulesAction("rmov", 1, 0);
  assert.deepStrictEqual(s.rulesState.rows[1].overrides, []);
  assert.strictEqual(s.rulesState.dirty, true);
  await s.saveRules();
  assert.strictEqual(sent.length, 1);
  assert.deepStrictEqual(sent[0].rules.map((r) => r.id), ["offline", own.id]);
  assert.deepStrictEqual(toasts, [["not saved: rules[0]: severity: one of critical, warning, info", true]]);
  assert.strictEqual(s.rulesState.dirty, true, "what was typed stays");
  // a refusal with a code the dictionary knows is shown in its words, the rule by its label
  reply = { ok: false, status: 400, json: async () => ({ error: "disk_full: clear: at most the threshold", code: "clear", at: "disk_full" }) };
  await s.saveRules();
  assert.deepStrictEqual(toasts.at(-1), ["not saved: disk full: clears at: on the near side of the threshold", true]);
  reply = { ok: false, status: 400, json: async () => ({ error: "rule 2: name: 1 to 60 characters", code: "name", at: "rule 2" }) };
  await s.saveRules();
  assert.deepStrictEqual(toasts.at(-1), ["not saved: rule 2: name: 1 to 60 characters", true]);
  reply = { ok: false, status: 400, json: async () => ({ error: "the hub's own words", code: "unknown-code" }) };
  await s.saveRules();
  assert.deepStrictEqual(toasts.at(-1), ["not saved: the hub's own words", true], "a code it does not know: the hub's words");
  s.rulesAction("remove", s.rulesState.rows.length - 1);
  assert.ok(!s.rulesState.rows.some((r) => r.own));
});

test("the alerts view has a rules tab", () => {
  for (const id of ["alerts-tab-list", "alerts-tab-rules", "alerts-list", "rules-body"]) assert.ok(HTML.includes(`id="${id}"`), id);
  assert.match(JS, /\$\("#alerts-tab-rules"\)\.onclick = \(\) => showTab\("rules"\);/);
});

test("alerts view: a rule of one's own shows by its name and its metric's unit; an alert ended by a rule change says so", () => {
  const s = rulesScope({ fmtShare: (v) => v + "%" });
  const html = s.alertsHtmlWith({ c_b: { name: "backup <disk>", metric: "disk.used" }, cpu: { metric: "cpu" } }, {
    firing: [{ rule: "c_b", name: "backup <disk>", severity: "warning", node: "n", nodeName: "nas", value: 71, since: 0, sub: "/b" }],
    mutes: { rules: { c_b: Date.now() + 1 }, nodes: {} },
    recent: [{ kind: "resolved", rule: "c_gone", name: "old rule", severity: "info", node: "n", nodeName: "nas", at: 0, ended: "rule" }] });
  assert.match(html, /<span class="awhat">backup &#60;disk&#62; <span class="asub">\/b<\/span> <b>71%<\/b>/);
  assert.match(html, /rule: backup &#60;disk&#62;/, "the mutes list names it too");
  assert.match(html, /no longer watched: old rule/);
});

test("rule editor: what is typed survives a tab change; a metric change resets what no longer fits; true-or-false overrides only turn off", () => {
  const els = {};
  let form = [];
  const s = rulesScope({ $: (sel) => (els[sel] = els[sel] || { innerHTML: "", classList: { toggle() {} } }), $$: () => form,
    fleetNodes: [{ id: "nodeaaaaaaaa", name: "nas", tags: [] }] });
  s.rulesState.rows = s.rulesRows({ rules: [{ id: "c_b", name: "b", metric: "disk.used", op: "<=", threshold: 20, for: 0, clear: 30,
    severity: "info", sub: "/b", scope: {} }] }, s.rulesState.defaults);
  const own = s.rulesState.rows.length - 1;
  s.initAlerts();
  const cpu = s.rulesState.rows.findIndex((r) => r.id === "cpu");
  form = [fakeRule(cpu, { on: true, threshold: "80", for: "15", clear: "", severity: "warning" })];
  els["#rules-body"].onchange({ target: { matches: () => false, closest: () => null } });
  assert.strictEqual(s.rulesState.rows[cpu].threshold, 80, "read as it is typed, not only on a redraw");
  form = [fakeRule(own, { on: true, name: "b", metric: "mem", op: "<=", threshold: "20", for: "0", clear: "30", severity: "info", scope: "" })];
  els["#rules-body"].onchange({ target: { matches: (q) => q.includes("[data-f=metric]") && true, dataset: { f: "metric" }, closest: () => ({ dataset: { i: String(own) } }) } });
  assert.deepStrictEqual(["metric", "op", "threshold", "clear", "sub"].map((k) => s.rulesState.rows[own][k]), ["mem", ">=", 90, null, ""],
    "a new metric: its usual threshold, no clear value, no disk");
  const rb = s.rulesState.rows.findIndex((r) => r.id === "reboot_required");
  s.rulesAction("addov", rb);
  assert.deepStrictEqual(s.rulesState.rows[rb].overrides, [{ who: "node:nodeaaaaaaaa", threshold: null, off: true }]);
  assert.match(s.rulesHtml(s.rulesState.rows).split('<div class="rule')[rb + 1], /data-of="off" checked disabled/);
  assert.doesNotMatch(s.rulesHtml(s.rulesState.rows).split('<div class="rule')[rb + 1], /data-of="threshold"/);
});

// the channels tab (spec 8.3, 8.4)
const CH_VIEW = {
  channels: [{ id: "ch_n", type: "ntfy", name: "phone <1>", min: "warning", on: true, config: { topic: "sv", token: "********" } },
             { id: "ch_w", type: "webhook", name: "pager", min: "critical", on: false, digest: false, config: { url: "********" } }],
  quiet: { from: "23:00", to: "07:00" }, digestAt: "07:00",
  status: { ch_n: { lastOk: 5, lastError: "HTTP_500", at: 9 }, ch_w: { lastOk: 9 } },
  types: { ntfy: [{ key: "server", secret: false, optional: true }, { key: "topic", secret: false, optional: false }, { key: "token", secret: true, optional: true }],
           webhook: [{ key: "url", secret: true, optional: false }, { key: "secret", secret: true, optional: true }] },
};

test("channels: rows and back; secrets stay masked, empty fields go; the form escapes names and hides secrets", () => {
  const s = rulesScope({ alertWhen: () => "12:00" });
  const rows = s.chRows(CH_VIEW);
  assert.deepStrictEqual(rows[1], { id: "ch_w", type: "webhook", name: "pager", min: "critical", on: false, digest: false, config: { url: "********" } });
  rows[0].config.server = "";
  assert.deepStrictEqual(s.chFile(rows, CH_VIEW.quiet, "07:30"), { channels: [
    { id: "ch_n", type: "ntfy", name: "phone <1>", min: "warning", on: true, config: { topic: "sv", token: "********" } },
    { id: "ch_w", type: "webhook", name: "pager", min: "critical", on: false, digest: false, config: { url: "********" } }],
    quiet: { from: "23:00", to: "07:00" }, digestAt: "07:30" });
  Object.assign(s.chState, { types: CH_VIEW.types, status: CH_VIEW.status, rows, quiet: null, digestAt: "07:00" });
  const html = s.chHtml();
  assert.doesNotMatch(html, /phone <1>|style=/);
  assert.match(html, /value="phone &#60;1&#62;"/);
  assert.match(html, /token \(optional\) <input type="password" class="cval" data-k="token" autocomplete="new-password" data-saved="1" value="" placeholder="saved">/,
    "a saved secret: an empty box a password manager will not fill, and the page never holds it");
  assert.match(html, /webhook URL <input type="password"[^>]*data-k="url"/, "a webhook URL is a secret");
  assert.match(html, /last error HTTP_500 at \S/, "an error newer than the last success shows");
  assert.match(html, /last sent \S/);
  assert.match(html, /data-q="from" value="23:00" disabled/, "no quiet hours: their times wait");
  assert.match(html, /<option value="webhook">webhook<\/option>/, "a channel of each type can be added");
});

// a fake channels form
function fakeChan(i, fields, config) {
  const f = (attr, k, v) => ({ dataset: { [attr]: k }, type: typeof v === "boolean" ? "checkbox" : "text", value: typeof v === "boolean" ? "" : v, checked: v === true });
  return { dataset: { i: String(i) }, querySelectorAll: (sel) => (sel === "[data-f]" ? Object.entries(fields).map(([k, v]) => f("f", k, v))
    : Object.entries(config).map(([k, v]) => f("k", k, v))) };
}

test("channels: the form read back, quiet hours on and off; a test waits for a save, then sends the channel's id", async () => {
  let form = [], quiet = {};
  let chReply = { error: "phone: topic: not valid" };
  const sent = [], toasts = [];
  const qel = (k) => (quiet[k] === undefined ? [] : [{ type: typeof quiet[k] === "boolean" ? "checkbox" : "time", checked: quiet[k] === true, value: quiet[k] }]);
  const s = rulesScope({ $$: (sel) => (sel === "#channels-body .chan" ? form : /data-q=(\w+)/.test(sel) ? qel(/data-q=(\w+)/.exec(sel)[1]) : []),
    $: () => ({ innerHTML: "" }), alertWhen: () => "",
    toast: (m, err) => toasts.push([m, !!err]),
    fetch: async (url, opt) => { if (opt) { sent.push([url, JSON.parse(opt.body)]); return { ok: url.endsWith("/test"), json: async () => (url.endsWith("/test") ? { ok: false, error: "HTTP_404" } : chReply) }; }
      return answer(CH_VIEW); } });
  Object.assign(s.chState, { types: CH_VIEW.types, rows: s.chRows(CH_VIEW) });
  form = [fakeChan(0, { on: false, name: "phone", min: "critical", digest: false }, { server: "https://n.test", topic: "a b", token: "********" })];
  quiet = { on: true, from: "22:00", to: "06:30", digestAt: "08:00" };
  s.readChannels();
  assert.deepStrictEqual(s.chState.rows[0], { id: "ch_n", type: "ntfy", name: "phone", min: "critical", on: false, digest: false,
    config: { server: "https://n.test", topic: "a b", token: "********" } });
  assert.deepStrictEqual([s.chState.quiet, s.chState.digestAt], [{ from: "22:00", to: "06:30" }, "08:00"]);
  quiet = { on: false, from: "22:00", to: "06:30", digestAt: "08:00" };
  s.readChannels();
  assert.strictEqual(s.chState.quiet, null);
  s.chState.dirty = true;
  await s.testChannel(0);
  assert.deepStrictEqual([sent, toasts], [[], [["save first, then send a test", true]]]);
  await s.saveChannels();
  assert.deepStrictEqual(toasts[1], ["not saved: phone: topic: not valid", true]);
  assert.strictEqual(sent[0][0], "/__ctl/alerts/channels");
  assert.strictEqual(s.chState.dirty, true, "what was typed stays");
  s.chState.dirty = false;
  await s.testChannel(0);
  assert.deepStrictEqual(sent[1], ["/__ctl/alerts/channels/test", { id: "ch_n" }]);
  assert.deepStrictEqual(toasts[2], ["test failed: HTTP_404", true]);
  form = [];
  s.chAction("remove", 0);
  assert.deepStrictEqual(s.chState.rows.map((r) => r.id), ["ch_w"]);
  assert.strictEqual(s.chState.dirty, true);
  // a refusal with a code: the dictionary's words, the field by its label
  chReply = { error: "phone: token: needed", code: "needed", at: "phone", field: "token" };
  await s.saveChannels();
  assert.deepStrictEqual(toasts.at(-1), ["not saved: phone: token: needed", true]);
  chReply = { error: "channel 1: name: 1 to 60 characters", code: "name", at: "channel 1" };
  await s.saveChannels();
  assert.deepStrictEqual(toasts.at(-1), ["not saved: channel 1: name: 1 to 60 characters", true]);
  chReply = { error: "quiet hours: from and to as HH:MM, not the same", code: "quiet" };
  await s.saveChannels();
  assert.deepStrictEqual(toasts.at(-1), ["not saved: quiet hours: from and to, not the same time", true]);
});

test("the alerts view has a channels tab", () => {
  for (const id of ["alerts-tab-channels", "channels-body"]) assert.ok(HTML.includes(`id="${id}"`), id);
  assert.match(JS, /\$\("#alerts-tab-channels"\)\.onclick = \(\) => showTab\("channels"\);/);
});

test("channels: an untouched saved secret is sent back masked, a typed one replaces it; a test or a save never drops edits made meanwhile", async () => {
  let form = [];
  const s = rulesScope({ $$: (sel) => (sel === "#channels-body .chan" ? form : []), $: () => ({ innerHTML: "" }) });
  Object.assign(s.chState, { types: CH_VIEW.types, rows: s.chRows(CH_VIEW) });
  const secret = (k, v) => ({ dataset: { k, saved: "1" }, value: v });
  form = [{ dataset: { i: "0" }, querySelectorAll: (sel) => (sel === "[data-f]" ? [] : [{ dataset: { k: "topic" }, value: "sv" }, secret("token", "")]) }];
  s.readChannels();
  assert.strictEqual(s.chState.rows[0].config.token, "********", "left empty: kept");
  form = [{ dataset: { i: "0" }, querySelectorAll: (sel) => (sel === "[data-f]" ? [] : [{ dataset: { k: "topic" }, value: "sv" }, secret("token", "newtk")]) }];
  s.readChannels();
  assert.strictEqual(s.chState.rows[0].config.token, "newtk");
  // a test that takes a while; the person renames a channel meanwhile
  let release;
  const slow = new Promise((r) => { release = r; });
  const t = rulesScope({ $$: () => [], $: () => ({ innerHTML: "" }), toast() {},
    fetch: async (url, opt) => { if (opt) { await slow; return { ok: true, json: async () => ({ ok: true }) }; } return answer({ ...CH_VIEW, status: { ch_n: { lastOk: 99 } } }); } });
  Object.assign(t.chState, { types: CH_VIEW.types, rows: t.chRows(CH_VIEW) });
  const run = t.testChannel(0);
  t.chState.rows[1].name = "renamed"; t.chState.dirty = true;
  release(); await run;
  assert.deepStrictEqual([t.chState.rows[1].name, t.chState.dirty, t.chState.status.ch_n.lastOk], ["renamed", true, 99], "the status is new, the edit stays");
});

test("channels: a field with choices is a select; a new email channel starts at critical on port 587 with STARTTLS", () => {
  const s = rulesScope({ $$: (sel) => (sel.includes("newtype") ? [{ value: "email" }] : []), $: () => ({ innerHTML: "" }) });
  const types = { email: [{ key: "host", secret: false, optional: false }, { key: "port", secret: false, optional: false },
    { key: "security", secret: false, optional: false, choices: ["starttls", "tls", "none"] }, { key: "pass", secret: true, optional: true }] };
  Object.assign(s.chState, { types, rows: [], status: {} });
  s.chAction("add", -1);
  const r = s.chState.rows[0];
  assert.deepStrictEqual([r.type, r.min, r.config], ["email", "critical", { port: "587", security: "starttls" }]);
  const html = s.chHtml();
  assert.match(html, /security <select class="cval" data-k="security"><option value="starttls" selected>starttls<\/option><option value="tls">tls<\/option>/);
  assert.match(html, /SMTP server <input type="text"/);
});

test("the history ranges are buttons a keyboard reaches", () => {
  for (const r of ["1h", "24h", "7d", "30d", "90d"]) assert.match(HTML, new RegExp(`<button type="button" class="hrange" data-r="${r}"`));
});

test("alerts view: an ended session says so, instead of 'could not load'", async () => {
  const els = {};
  const env = { $: (s) => (els[s] = els[s] || { innerHTML: "" }), fetch: async () => ({ ok: false, status: 401, headers: new Headers({ "content-type": "text/plain" }), json: async () => ({}) }),
    esc: (x) => String(x), tr, STRINGS: {}, fleetNodes: [], hubStateOf: (r) => (r.status === 401 ? "login" : "ok"), fmtShare: String, fmtTemp: String, fmtDur: String, fmtTime: () => "" };
  Object.assign(env, appLib(env));
  const { loadAlerts } = new Function(...Object.keys(env), `${fs.readFileSync(path.join(__dirname, "..", "www", "js", "alerts.js"), "utf8")}; return { loadAlerts };`)(...Object.values(env));
  await loadAlerts();
  assert.match(els["#alerts-body"].innerHTML, /logged out/);
});

test("settings: tags typed with capitals are kept in lower case", () => {
  assert.match(JS, /\.split\(\/\[\\s,\]\+\/\)\.map\(t => t\.toLowerCase\(\)\)\.filter\(Boolean\)/);
});

test("rules and channels: a save sends the revision loaded and keeps the new one; one refused as stale says so, offers a reload, never overwrites", async () => {
  for (const kind of ["rules", "channels"]) {
    const sent = [];
    let post = () => ({ ok: true, status: 200, json: async () => ({ ok: true, rev: "r2" }) });
    let getRev = "r1";
    const toasts = [];
    const s = rulesScope({ $: () => ({ innerHTML: "" }), $$: () => [], toast: (m, err) => toasts.push([m, !!err]),
      fetch: async (url, opt) => {
        if (opt) { sent.push(JSON.parse(opt.body)); return post(); }
        return answer({ defaults: s.rulesState.defaults, saved: { rules: [] }, ...CH_VIEW, rev: getRev });
      } });
    const state = kind === "rules" ? s.rulesState : s.chState;
    const load = kind === "rules" ? s.loadRules : s.loadChannels, save = kind === "rules" ? s.saveRules : s.saveChannels;
    const html = () => (kind === "rules" ? s.rulesHtml(s.rulesState.rows) : s.chHtml());
    const act = kind === "rules" ? (a) => s.rulesAction(a, -1, -1) : (a) => s.chAction(a, -1);
    await load(true);
    assert.strictEqual(state.rev, "r1", kind);
    // an edit made while the save is on its way is not reloaded over: the new revision is kept all the same
    post = () => { state.dirty = true; return { ok: true, status: 200, json: async () => ({ ok: true, rev: "r2" }) }; };
    await save();
    assert.strictEqual(sent[0].rev, "r1", `${kind}: the revision loaded goes with the save`);
    assert.strictEqual(state.rev, "r2", `${kind}: the new revision is kept`);
    // another tab saved meanwhile: refused, and the page says so
    post = () => ({ ok: false, status: 409, json: async () => ({ error: "changed since it was loaded", rev: "r3" }) });
    const before = JSON.stringify(state.rows);
    await save();
    assert.strictEqual(sent.length, 2, `${kind}: nothing sent again over the other save`);
    assert.strictEqual(sent[1].rev, "r2");
    assert.deepStrictEqual([state.dirty, state.conflict, JSON.stringify(state.rows)], [true, true, before], `${kind}: the edits stay, unsaved`);
    assert.deepStrictEqual(toasts.at(-1), [tr("edit.conflict"), true], kind);
    const h = html();
    assert.ok(h.includes(`<p class="warn">${escA(tr("edit.conflict"))} <button data-act="revert">${escA(tr("edit.reload"))}</button></p>`), `${kind}: ${h.slice(0, 300)}`);
    await save();
    assert.strictEqual(sent.at(-1).rev, "r2", `${kind}: a second try still carries the old revision, so it is refused too`);
    // reload: the current version, its revision, and the message gone
    getRev = "r3";
    act("revert");
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual([state.rev, state.conflict, state.dirty], ["r3", false, false], kind);
    assert.ok(!html().includes(tr("edit.conflict")), kind);
  }
});

test("code review: a second save while the first is on its way waits for it and sends the revision it answered", async () => {
  for (const kind of ["rules", "channels"]) {
    const sent = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    let n = 0, cur = "r1";
    const s = rulesScope({ $: () => ({ innerHTML: "" }), $$: () => [], toast() {},
      fetch: async (url, opt) => {
        if (!opt) return answer({ defaults: s.rulesState.defaults, saved: { rules: [] }, ...CH_VIEW, rev: cur });
        sent.push(JSON.parse(opt.body).rev);
        const rev = cur = "r" + (++n + 1);
        if (n === 1) await gate;
        return { ok: true, status: 200, json: async () => ({ ok: true, rev }) };
      } });
    const state = kind === "rules" ? s.rulesState : s.chState;
    const save = kind === "rules" ? s.saveRules : s.saveChannels;
    await (kind === "rules" ? s.loadRules : s.loadChannels)(true);
    const one = save();
    state.dirty = true;   // an edit while it saves, then save again
    const two = save();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(sent, ["r1"], `${kind}: the second waits`);
    release(); await Promise.all([one, two]);
    assert.deepStrictEqual(sent, ["r1", "r2"], `${kind}: then goes with the first one's revision`);
    assert.deepStrictEqual([state.rev, state.conflict], ["r3", false], kind);
  }
});

test("the rules and channels tabs say when the hub ignored its file", () => {
  const s = rulesScope();
  s.rulesState.ignored = "cpu: severity: one of critical, warning, info";
  assert.match(s.rulesHtml(s.rulesRows({ rules: [] }, s.rulesState.defaults)), /<p class="warn">The hub could not read its rules file \(cpu: severity: one of critical, warning, info\)/);
  Object.assign(s.chState, { types: {}, rows: [], status: {}, ignored: "channel 1: type" });
  assert.match(s.chHtml(), /<p class="warn">The hub could not read its channels file \(channel 1: type\)/);
});

test("channels: quiet hours turned off and on again keep the times typed", () => {
  let quiet = { on: true, from: "22:15", to: "06:45", digestAt: "07:00" };
  const qel = (k) => [{ type: typeof quiet[k] === "boolean" ? "checkbox" : "time", checked: quiet[k] === true, value: quiet[k] }];
  const s = rulesScope({ $$: (sel) => (/data-q=(\w+)/.test(sel) ? qel(/data-q=(\w+)/.exec(sel)[1]) : []), alertWhen: () => "" });
  Object.assign(s.chState, { types: {}, rows: [], status: {} });
  s.readChannels();
  quiet = { ...quiet, on: false };
  s.readChannels();
  assert.strictEqual(s.chState.quiet, null);
  assert.match(s.chHtml(), /data-q="from" value="22:15" disabled/);
});

test("alerts view: a second click while a mute is under way sends nothing more", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const sent = [];
  const h = alertsHarness(async (url, opt) => { if (opt) { sent.push(url); await gate; return { ok: true, json: async () => ({}) }; } return answer({ firing: [], recent: [], mutes: {} }); });
  const first = h.muteAlert("rule", "cpu", 3600000);
  const second = h.muteAlert("rule", "cpu", 3600000);
  release(); await first; await second;
  assert.strictEqual(sent.length, 1);
});

test("an alerts.js that fails to load says so in the dialog, not 'loading…' for ever", () => {
  assert.match(JS, /lazyScript\("js\/alerts\.js", "initAlerts"\)\.then\(\(\) => loadAlerts\(\),\n\s+\(\) => \{ \$\("#alerts-body"\)\.textContent = tr\("alerts\.openFailed"\); toast\(tr\("alerts\.openFailed"\), true\); \}\)/);
});

/* ------------------------------------------------------------------ review of the page (fix/page-review) */
// the helpers app.js gives the files that load after it
function appLib(env) {
  const f = (...a) => env.fetch(...a);
  const fmtDay = pageFn("fmtDay", {});
  return {
    ALERT_SEV: new Function(`${/^const ALERT_SEV = [^;]+;/m.exec(JS)[0]} return ALERT_SEV;`)(),
    // a stub answer without headers is the hub's own
    postJson: pageFn("postJson", { fetch: f, hubStateOf: (r) => (r.headers ? pageFn("hubStateOf", {})(r) : "ok") }), getJson: pageFn("getJson", { fetch: f }), fmtDay,
    alertWhen: pageFn("alertWhen", { fmtTime: (...a) => env.fmtTime(...a), fmtDay }),
  };
}
const fakeEl = () => ({ textContent: "", innerHTML: "", className: "", title: "", setAttribute() {}, removeAttribute() {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, closest() { return fakeEl(); } });

test("review: Enter on a focused cancel or close leaves the confirm dialog to that button; Enter elsewhere confirms", () => {
  const closed = [];
  const overlay = (open) => ({ classList: { contains: (c) => c === "open" && open } });
  const onKey = pageFn("onKey", { $: (s) => overlay(s === "#confirm-overlay"), closeConfirm: (v) => closed.push(v),
    document: { body: "BODY" } });
  const key = (target) => onKey({ key: "Enter", target, preventDefault() {} });
  key({ tagName: "BUTTON", id: "confirm-no" });
  key({ tagName: "BUTTON", id: "confirm-x" });
  assert.deepStrictEqual(closed, [], "cancel or close is never a confirm");
  key("BODY");
  key({ tagName: "BUTTON", id: "confirm-yes" });
  assert.deepStrictEqual(closed, [true, true]);
  assert.match(JS, /document\.addEventListener\("keydown", onKey\);/);
});

test("review: switching servers applies that server's own panel set", () => {
  const calls = [];
  const el = () => ({ classList: { toggle() {} } });
  const route = pageFn("route", { location: { hash: "#node=bbbbbbbbbbbb" }, fleetNodes: [{ id: "aaaaaaaaaaaa" }, { id: "bbbbbbbbbbbb" }],
    view: "node", currentNode: null, lastData: null, dockerData: null, netData: null, hist: {}, trendFromServer: false,
    $: el, renderTabs() {}, applyLayout: () => calls.push("layout"), renderFleetIfShown: () => calls.push("fleet") });
  route();
  assert.deepStrictEqual(calls, ["layout", "fleet"], "and the fleet, when that is where it lands");
});

// renderMetrics with a stub page: every element answers
function metricsRun(d) {
  const els = {};
  const $ = (s) => (els[s] = els[s] || fakeEl());
  const stubs = { $, $$: () => [], seedTrend() {}, pushHist() {}, hist: { cpu: [], mem: [], temp: [] }, HCLS: { ok: "", warn: "", crit: "" }, HL: { ok: "", warn: "", crit: "" },
    health: pageFunction("health"), meter: () => "", sparkSvg: () => "", clamp: (n, a, b) => Math.max(a, Math.min(b, n)), waitHtml: () => "",
    pressureHtml: () => "", fmtTemp: (v) => v + "C", tempUnit: () => "°C", tempPct: () => 0, cfg: {}, diskLabel: String, esc: escA, diskIo: () => "",
    fmtRate: String, fmtBytes: pageFn("fmtBytes", { units: () => ({ size: "binary" }), scaled: pageFunction("scaled") }), fmtDur: String, fmtShare: String, netData: null, renderNetBars() {},
    panelSet: () => ({ panels: {} }), currentNode: null, localNode: null, procRows: () => "", systemHtml: () => ({}), hardwareHtml: () => "",
    dockerData: null, renderDocker() {} };
  pageFn("renderMetrics", stubs)(d);
  return els;
}

test("review: a snapshot without the cpu's load or usage still draws every panel, with a dash", () => {
  const els = metricsRun({ cpu: { cores: 4 }, mem: { total: 100 }, temp: { package: 40, sensors: [{ value: 41 }] } });
  assert.strictEqual(els["#cpu-load"].innerHTML.replace(/<[^>]+>/g, ""), "–");
  assert.strictEqual(els["#cpu-pct"].textContent, "–");
  assert.doesNotMatch(els["#mem-note"].textContent, /NaN/);
  assert.doesNotMatch(els["#temp-cores"].textContent, /undefined/);
});

test("review: fans, voltages and vnStat bars without a label or a value read a dash or 0, never undefined or NaN", () => {
  const hw = pageFn("hardwareHtml", { esc: escA, STRINGS: {} })({ fans: [{}], voltages: [{ label: "vcore" }] });
  assert.doesNotMatch(hw, /undefined|NaN/);
  const els = {};
  const $ = (s) => (els[s] = els[s] || fakeEl());
  pageFn("renderNetBars", { $, $$: () => [], esc: escA, netView: "30d", netData: { days: [{}, { rx: 5, tx: 5, label: "1 Jan", title: "1 Jan" }] },
    fmtBytes: (n) => n + "B" })();
  assert.doesNotMatch(els["#net-bars"].innerHTML + els["#net-days-range"].innerHTML, /undefined|NaN/);
});

test("review: the header controls and the container toggles are buttons a keyboard reaches", () => {
  for (const id of ["btn-refresh", "btn-settings", "btn-alerts", "btn-theme", "btn-style"]) {
    assert.match(HTML, new RegExp(`<button type="button" class="key" id="${id}"`), id);
  }
  const { CSS } = require("./helpers/page");
  assert.doesNotMatch(CSS + fs.readFileSync(path.join(__dirname, "..", "www", "styles", "8bit.css"), "utf8"), /\.keyhint b\b/);
  assert.match(JS, /<button type="button" class="svc-main" aria-expanded="\$\{open \? "true" : "false"\}">/);
  assert.match(JS, /setAttribute\("aria-expanded", String\(open\)\)/);
  // settings: the removers and the place search's answers
  assert.match(JS, /<button type="button" class="rm" data-wxrm="\$\{i\}"/);
  assert.match(JS, /<button type="button" class="rm" data-clkrm="\$\{i\}"/);
  assert.match(JS, /<button type="button" data-i="\$\{i\}">/);
  assert.doesNotMatch(JS, /<span class="rm"|wx-results div\[data-i\]/);
});

test("review: an import keeps only weather places and clocks of the right shape", () => {
  const importSettings = pageFn("importSettings", {});
  const r = importSettings(JSON.stringify({
    weather: [null, 3, { name: "Muscat", latitude: 23.6, longitude: 58.4 }, { name: "x", latitude: "1", longitude: 2 }, { latitude: 1, longitude: 2 }],
    clocks: [null, { label: "UTC", tz: "UTC" }, { label: 1, tz: "UTC" }, ["a"]],
  }));
  assert.ok(r.ok);
  assert.deepStrictEqual(r.cfg.weather, [{ name: "Muscat", latitude: 23.6, longitude: 58.4 }]);
  assert.deepStrictEqual(r.cfg.clocks, [{ label: "UTC", tz: "UTC" }]);
});

test("review: a time in the future reads 0m, not -1d -1h -1m", () => {
  assert.strictEqual(pageFunction("fmtDur")(-90061), "0m");
  assert.strictEqual(pageFunction("fmtDur")(90061), "1d 1h 1m");
});

test("review: the refresh control is never silent; a load answered for another server is dropped", () => {
  assert.match(JS, /\$\("#btn-refresh"\)\.onclick = \(\) => refreshNow\(\);/);
  assert.match(pageSrc("tick"), /if \(node !== currentNode \|\| view !== "node"\) return;/);
});

test("review: a page file that loaded without its setup (the login page came back) is asked for again; one that ran is not added twice", async () => {
  const appended = [];
  const win = {};
  const lazyScript = pageFn("lazyScript", { lazy: {}, buildQuery: "", window: win,
    document: { createElement: () => ({}), head: { appendChild: (s) => appended.push(s) } } });
  const first = lazyScript("js/history.js", "initHistory");
  appended[0].onload();                                  // no initHistory: the hub's login page
  await assert.rejects(first);
  const second = lazyScript("js/history.js", "initHistory");
  assert.strictEqual(appended.length, 2, "asked for again");
  let runs = 0;
  win.initHistory = () => { if (++runs === 1) throw new Error("setup failed"); };
  appended[1].onload();
  await assert.rejects(second);
  await lazyScript("js/history.js", "initHistory");
  assert.deepStrictEqual([appended.length, runs], [2, 2], "its setup again, the file never twice");
  await lazyScript("js/history.js", "initHistory");
  assert.strictEqual(runs, 2, "once set up, kept");
  for (const [src, init] of [["history", "initHistory"], ["alerts", "initAlerts"], ["settings", "initSettings"]]) {
    assert.match(JS, new RegExp(`lazyScript\\("js/${src}\\.js", "${init}"\\)`));
  }
});

test("review: kiosk turned on or off, or its time changed, in settings takes effect at once", () => {
  assert.match(pageSrc("saveSettings"), /applyConfig\(\);\n  if \(cfg\.kiosk !== was \|\| cfg\.kioskSec !== wasSec\) startKiosk\(\);/, "the look (and so data-kiosk) first, then the rotation");
});

test("review: one server reads '1 node', not '1 nodes'", () => {
  const els = {};
  const $ = (s) => (els[s] = els[s] || fakeEl());
  const run = (nodes) => { pageFn("fleetStatus", { $, hiddenIds: () => new Set(), fleetNodes: nodes, cfg: {}, hubState: "ok", fmtTime: () => "", offerReload() {} })(); return els["#hostmeta"].textContent; };
  assert.strictEqual(run([{ status: "online" }]), "1 node · 1 online");
  assert.strictEqual(run([{ status: "online" }, { status: "offline" }]), "2 nodes · 1 online");
});

test("channels: a saved optional secret can be cleared", () => {
  const s = rulesScope();
  Object.assign(s.chState, { types: CH_VIEW.types, rows: s.chRows(CH_VIEW), status: {} });
  const html = s.chHtml();
  assert.match(html, /<label class="cclear"><input type="checkbox" data-clear="token"> clear<\/label>/, "optional: can be cleared");
  assert.doesNotMatch(html, /data-clear="url"/, "needed: cannot");
  const clear = (on) => [{ dataset: { i: "0" }, querySelectorAll: (sel) => (sel === "[data-f]" ? [] : sel === "[data-clear]" ? [{ dataset: { clear: "token" }, checked: on }]
    : [{ dataset: { k: "topic" }, value: "sv" }, { dataset: { k: "token", saved: "1" }, value: "" }]) }];
  let form = clear(true);
  const t = rulesScope({ $$: (sel) => (sel === "#channels-body .chan" ? form : []) });
  Object.assign(t.chState, { types: CH_VIEW.types, rows: t.chRows(CH_VIEW) });
  t.readChannels();
  assert.strictEqual(t.chState.rows[0].config.token, "");
  assert.deepStrictEqual(t.chFile(t.chState.rows, null, "07:00").channels[0].config, { topic: "sv" }, "cleared: not sent, the hub drops it");
  form = clear(false);
  t.chState.rows[0].config.token = "********";
  t.readChannels();
  assert.strictEqual(t.chState.rows[0].config.token, "********");
});

test("rule editor: a save never reloads over edits made while it was on its way; a late load never draws over a newer one", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let loads = 0;
  const s = rulesScope({ fetch: async (url, opt) => { if (opt) { await gate; return { ok: true, json: async () => ({}) }; } if (url.includes("/rules")) loads++; return answer({ defaults: [], saved: { rules: [] } }); } });
  s.rulesState.dirty = true;
  const save = s.saveRules();
  assert.strictEqual(s.rulesState.dirty, false, "clean while it saves");
  s.rulesState.dirty = true;                                // an edit meanwhile
  release(); await save;
  assert.deepStrictEqual([loads, s.rulesState.dirty], [0, true], "no reload over the edit");
  const pending = [];
  const t = rulesScope({ $: () => ({ innerHTML: "" }), fetch: () => { const l = later(); pending.push(l); return l.p; } });
  const a = t.loadRules(true), b = t.loadRules(true);
  pending[1].done(answer({ defaults: [{ id: "new", metric: "cpu", op: ">=", threshold: 1, for: 1, clear: null, severity: "info" }], saved: { rules: [] } }));
  await b;
  pending[0].done(answer({ defaults: [], saved: { rules: [] } }));
  await a;
  assert.deepStrictEqual(t.rulesState.rows.map((r) => r.id), ["new"]);
});

test("channels: a late load never draws over a newer one", async () => {
  const pending = [];
  const t = rulesScope({ $: () => ({ innerHTML: "" }), fetch: () => { const l = later(); pending.push(l); return l.p; } });
  const a = t.loadChannels(true), b = t.loadChannels(true);
  pending[1].done(answer({ ...CH_VIEW, channels: [] }));
  await b;
  pending[0].done(answer(CH_VIEW));
  await a;
  assert.deepStrictEqual(t.chState.rows, []);
});

test("review: settings reset and import keep what conf.d files manage, and the panel order whole", () => {
  assert.match(pageSrc("resetSettings"), /cfg = structuredClone\(DEFAULTS\);\n\s+applyManaged\(\); fixPanelOrder\(\);/);
  assert.match(pageSrc("importFile"), /cfg = deepMerge\(structuredClone\(DEFAULTS\), r\.cfg\);\n\s+applyManaged\(\); fixPanelOrder\(\);/);
});

test("review: settings that cannot reach the hub say so; an ended session is not 'not saved'", async () => {
  const toasts = [];
  const row = { dataset: { id: "aaaaaaaaaaaa", managed: "" } };
  const fail = async () => { throw new TypeError("Failed to fetch"); };
  const env = { fetch: fail };
  const lib = appLib(env);
  const saveServer = pageFn("saveServer", { ...lib, $: () => ({ value: "x" }), toast: (m, e) => toasts.push([m, !!e]), loadNodes() {} });
  await saveServer(row);
  const revokeServer = pageFn("revokeServer", { ...lib, $: () => ({ value: "x" }), toast: (m, e) => toasts.push([m, !!e]), confirmDialog: async () => true });
  await revokeServer(row);
  assert.deepStrictEqual(toasts, [[tr("set.srvNotSaved"), true], [tr("set.revokeFailed"), true]]);
  const msg = { textContent: "" };
  const els = { "#acct-msg": msg, "#acct-user": { value: "admin" }, "#acct-new": { value: "" }, "#acct-new2": { value: "" }, "#acct-current": { value: "p" } };
  env.fetch = async () => ({ ok: true, status: 200, headers: new Headers({ "content-type": "text/html" }), json: async () => { throw new SyntaxError("<"); } });
  await pageFn("saveAccount", { ...lib, $: (s) => els[s], whoUser: "" })();
  assert.strictEqual(msg.textContent, tr("status.loggedOut"));
  // any save: the login page or a proxy's page is a failure, never a quiet "saved"
  await assert.rejects(lib.postJson("/__ctl/config", {}), (e) => e.state === "login" && e.message === tr("status.loggedOut"));
  env.fetch = async () => ({ ok: false, status: 502, headers: new Headers({ "content-type": "text/html" }), json: async () => ({}) });
  await assert.rejects(lib.postJson("/__ctl/config", {}), (e) => e.state === "down");
  env.fetch = async () => ({ ok: false, status: 400, headers: new Headers({ "content-type": "application/json" }), json: async () => ({ error: "bad" }) });
  assert.deepStrictEqual((await lib.postJson("/__ctl/config", {})).j, { error: "bad" }, "the hub's own refusal is an answer");
});

test("review: turning notifications on checks the hub's key before dropping the old subscription", () => {
  const fn = pageSrc("enablePush");
  assert.ok(fn.indexOf("info.publicKey") < fn.indexOf("old.unsubscribe()"), "the key first");
  assert.match(fn, /if \(!info \|\| typeof info\.publicKey !== "string"\) throw/);
});

test("code review: the hub's own plain-text error is an answer (its status shows); only a login page or a gateway's is not", async () => {
  const env = {};
  const lib = appLib(env);
  const text = (status) => async () => ({ ok: false, status, headers: new Headers({ "content-type": "text/plain" }), json: async () => { throw new SyntaxError("x"); } });
  for (const status of [500, 403]) {
    env.fetch = text(status);
    const { r, j } = await lib.postJson("/__ctl/container/x/restart");
    assert.deepStrictEqual([r.status, j], [status, {}]);
  }
  for (const status of [502, 503, 504]) { env.fetch = text(status); await assert.rejects(lib.postJson("/x"), (e) => e.state === "down"); }
  env.fetch = text(401);
  await assert.rejects(lib.postJson("/x"), (e) => e.state === "login");
});

test("code review: a tab switch while a rules or channels save is on its way never replaces the rows being saved", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let loads = 0;
  const s = rulesScope({ $: () => ({ innerHTML: "" }), toast() {},
    fetch: async (url, opt) => { if (opt) { await gate; return { ok: false, status: 400, json: async () => ({ error: "bad" }) }; } loads++; return answer({ defaults: [], saved: { rules: [] }, channels: [] }); } });
  s.rulesState.rows = [{ id: "mine", own: true, overrides: [] }];
  const save = s.saveRules();
  await s.loadRules();                                     // the rules tab shown again meanwhile
  release(); await save;
  assert.deepStrictEqual([loads, s.rulesState.rows.map((r) => r.id), s.rulesState.dirty], [0, ["mine"], true], "the edits stay, still to save");
  let release2;
  const gate2 = new Promise((r) => { release2 = r; });
  const t = rulesScope({ $: () => ({ innerHTML: "" }), $$: () => [], toast() {},
    fetch: async (url, opt) => { if (opt) { await gate2; return { ok: false, status: 400, json: async () => ({ error: "bad" }) }; } return answer({ ...CH_VIEW, channels: [] }); } });
  Object.assign(t.chState, { types: CH_VIEW.types, rows: t.chRows(CH_VIEW) });
  const save2 = t.saveChannels();
  await t.loadChannels();
  release2(); await save2;
  assert.deepStrictEqual([t.chState.rows.length, t.chState.dirty], [2, true]);
});

test("code review: a container row's button keeps the keyboard's focus across a refresh", () => {
  const fn = pageSrc("renderDocker");
  assert.match(fn, /const act = document\.activeElement/);
  assert.match(fn, /\.focus\(\)/);
});

test("code review: a page from before an upgrade reloads when a file loaded later needs what only the new app.js has", () => {
  for (const f of ["settings.js", "alerts.js", "history.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "www", "js", f), "utf8");
    assert.match(src, /^if \(typeof postJson !== "function"\) location\.reload\(\);$/m, f);
    assert.ok(src.indexOf("location.reload()") < src.search(/^(const|let|function) /m), `${f}: before anything else`);
  }
});

test("a page file loaded later is asked for with this build's id", () => {
  const appended = [];
  const lazyScript = pageFn("lazyScript", { lazy: {}, buildQuery: "?v=0123456789", window: {},
    document: { createElement: () => ({}), head: { appendChild: (s) => appended.push(s) } } });
  lazyScript("js/history.js", "initHistory").catch(() => {});
  assert.strictEqual(appended[0].src, "js/history.js?v=0123456789");
});

test("the early script asks for the chosen style with this build's id, and only a hex id", () => {
  const nord = { "servitals.style": "nord" };
  assert.deepStrictEqual(early({ stored: { ...nord }, build: "0123456789" }).written, ['<link rel="stylesheet" id="style-css" href="styles/nord.css?v=0123456789">']);
  assert.deepStrictEqual(early({ stored: { ...nord }, build: '"><script>' }).written, ['<link rel="stylesheet" id="style-css" href="styles/nord.css">']);
});

test("appearance: each look can go back to following the hub's default, which clears this browser's own choice", () => {
  const calls = [];
  const setOwnLook = pageFn("setOwnLook", { lsSet: (k, v) => calls.push(["set", k, v]), lsDel: (k) => calls.push(["del", k]),
    applyAppearanceDefaults: () => calls.push(["apply"]) });
  setOwnLook("style", "nord");
  setOwnLook("theme", "");
  assert.deepStrictEqual(calls, [["set", "style", "nord"], ["apply"], ["del", "theme"], ["apply"]]);
  const show = pageSrc("showSettings"), init = pageSrc("initSettings");
  for (const [sel, key] of [["#cfg-style", "style"], ["#cfg-mode", "theme"], ["#cfg-density", "density"]]) {
    assert.ok(init.includes(`$("${sel}").onchange = e => setOwnLook("${key}", e.target.value);`), sel);
  }
  assert.match(show, /lookChoice\(/, "a hub default choice in each list");
  const lookChoice = pageFn("lookChoice", { esc: (x) => x, lsGet: (k) => (k === "style" ? "nord" : null) });
  assert.deepStrictEqual(lookChoice("style", "style.gruvbox"), { first: '<option value="">hub default (gruvbox)</option>', own: true });
  assert.strictEqual(lookChoice("theme", "mode.dark").own, false);
});

test("the header alert count leaves out servers hidden from the fleet", () => {
  const el = fakeEl();
  const ALERT_SEV = ["critical", "warning", "info"];
  pageFn("renderAlertCount", { badgeWords: pageFn("badgeWords", {}), ALERT_SEV, $: (s) => (s === "#btn-alerts" ? fakeEl() : el), hiddenIds: () => new Set(["bbbbbbbbbbbb"]),
    fleetNodes: [{ id: "aaaaaaaaaaaa", alerts: { count: 2, worst: "warning" } }, { id: "bbbbbbbbbbbb", alerts: { count: 5, worst: "critical" } }] })();
  assert.deepStrictEqual([el.textContent, el.className], ["2", "abadge warning"]);
});

test("settings: a fifth card number cannot be ticked; the others say why", () => {
  const box = (checked) => ({ checked, disabled: false, title: "" });
  const boxes = [box(true), box(true), box(true), box(true), box(false), box(false)];
  const capCards = (managed = []) => pageFn("capCards", { $$: () => boxes, managedPaths: () => managed })();
  capCards();
  assert.deepStrictEqual(boxes.map((b) => b.disabled), [false, false, false, false, true, true]);
  assert.strictEqual(boxes[4].title, tr("set.cardMax"));
  boxes[0].checked = false;
  capCards();
  assert.deepStrictEqual(boxes.map((b) => [b.disabled, b.title]), boxes.map(() => [false, ""]), "three ticked: all free again");
  for (const b of boxes) b.disabled = true;
  capCards(["fleet.card"]);
  assert.ok(boxes.every((b) => b.disabled), "a conf.d file manages them: left as marked");
  const servers = HTML.slice(HTML.indexOf("function renderServers("), HTML.indexOf("\n}\n", HTML.indexOf("function renderServers(")));
  assert.match(servers, /\.join\(""\);\n  capCards\(\);/, "drawn capped");
  assert.match(pageSrc("initSettings"), /\$\("#cfg-f-card"\)\.onchange = capCards;/);
});

test("settings: export downloads a .json file; import checks the size before reading", async () => {
  const made = [];
  const a = { click() { made.push("click"); } };
  let blob;
  const exportSettings = pageFn("exportSettings", {
    cfg: { title: "t" },
    Blob: class { constructor(parts, o) { blob = { text: parts.join(""), type: o.type }; } },
    URL: { createObjectURL: () => "blob:x", revokeObjectURL: (u) => made.push("revoke " + u) },
    document: { createElement: (t) => { made.push(t); return a; } }, setTimeout: (f) => f(), toast: () => {},
  });
  exportSettings();
  assert.deepStrictEqual(JSON.parse(blob.text), { title: "t" });
  assert.strictEqual(blob.type, "application/json");
  assert.deepStrictEqual([a.href, a.download, made], ["blob:x", "servitals-settings.json", ["a", "click", "revoke blob:x"]]);
  assert.ok(!HTML.includes('id="export-text"'), "no text box");
  const toasts = [];
  let read = false;
  const importFile = pageFn("importFile", { toast: (m, e) => toasts.push([m, !!e]), importSettings: () => ({ ok: false, error: "x" }) });
  await importFile({ size: 600 * 1024, text: async () => { read = true; return ""; } });
  assert.deepStrictEqual([read, toasts], [false, [[tr("set.importBig"), true]]]);
});

test("a copy saved in this browser or exported never carries the hub's _managed list", () => {
  const cfg = { title: "x", _managed: ["title"] };
  pageFn("applyManaged", { cfg, DEFAULTS: { _managed: [] }, managedPaths: () => [] })();
  assert.ok(!("_managed" in cfg));
});

test("the installed app (no browser reload button) offers a reload while the hub is out of reach or the session ended", () => {
  const btn = { hidden: true };
  const run = (hubState, standalone) => {
    pageFn("offerReload", { hubState, $: () => btn, window: { matchMedia: () => ({ matches: standalone }) }, navigator: {} })();
    return btn.hidden;
  };
  assert.deepStrictEqual([run("down", true), run("login", true), run("ok", true), run("down", false)], [false, false, true, true]);
  assert.ok(HTML.includes('id="btn-reload"'));
  assert.match(JS, /\$\("#btn-reload"\)\.onclick = \(\) => location\.reload\(\);/);
  for (const f of ["setStatus", "fleetStatus"]) assert.match(pageSrc(f), /offerReload\(\);/, f);
});

test("history: time labels in minutes, with the date when the points span days; iowait and pressure scale to their data", () => {
  const fmtTimeOrDay = pageFn("fmtTimeOrDay", { fmtTime: (d, z, minutes) => (minutes ? "12:00" : "12:00:00"), fmtDay: () => "Jan 5" });
  assert.deepStrictEqual([fmtTimeOrDay(0, "1h", false), fmtTimeOrDay(0, "24h", true), fmtTimeOrDay(0, "7d", true)],
    ["12:00", "Jan 5 12:00", "Jan 5"]);
  const seen = [];
  const D = class { toLocaleTimeString(loc, o) { seen.push(o); return ""; } };
  pageFn("fmtTime", { units: () => ({ clock: "24h" }) })(new D(), undefined, true);
  assert.deepStrictEqual(seen, [{ timeZone: undefined, hour12: false, hour: "2-digit", minute: "2-digit" }]);
  const kindOf = pageFunction("kindOf");
  assert.deepStrictEqual(["iowait", "psi.io", "cpu"].map(kindOf), ["share", "share", "pct"]);
  const historyChart = pageFn("historyChart", { esc: (x) => x, fmtKind: (k, v) => v + "%", fmtTimeOrDay: (t, r, days) => String(days) });
  const svg = historyChart([[0, 1, 0, 2], [3 * 86400, 2, 1, 3]], "share", "24h");
  assert.match(svg, /<span>3%<\/span><span>0%<\/span>/, "auto scale, from 0");
  assert.match(svg, /<span>true<\/span><span>true<\/span>/, "the points span days");
  assert.strictEqual(pageFn("fmtKind", { fmtShare: (v) => v + "%" })("share", 0.5), "0.5%");
});

test("history: a container series offers only 1h and 24h; the longer ranges say containers keep 24 h", () => {
  const b = (r) => ({ dataset: { r }, disabled: false, title: "", classList: { on: false, toggle(c, v) { this.on = v; } } });
  const btns = ["1h", "24h", "7d", "30d"].map(b);
  const drawRanges = pageFn("drawRanges", { $$: () => btns });
  drawRanges("24h", "ctr.web.cpu");
  assert.deepStrictEqual(btns.map((x) => [x.disabled, x.title, x.classList.on]),
    [[false, "", false], [false, "", true], [true, tr("hist.ctr24"), false], [true, tr("hist.ctr24"), false]]);
  drawRanges("7d", "cpu");
  assert.deepStrictEqual(btns.map((x) => [x.disabled, x.classList.on]), [[false, false], [false, false], [false, true], [false, false]]);
  assert.match(pageSrc("loadHistory"), /drawRanges\(range, histState\.series\);/);
});

test("small page edges: shares round at their ends, a bad forecast date, the thermal unit before data, wrapped disk rates, process names, battery case, the reboot mark", () => {
  const fmtShare = pageFunction("fmtShare");
  assert.deepStrictEqual([0.04, 9.96, 9.94, 0.05].map(fmtShare), ["0%", "10%", "9.9%", "0.1%"]);
  const forecastDay = pageFn("forecastDay", {});
  assert.deepStrictEqual([forecastDay("2026-12-28"), forecastDay("nonsense"), forecastDay(undefined)], ["Mon", "–", "–"]);
  assert.match(pageSrc("renderWeather"), /const day = forecastDay\(iso\);/);
  const boot = JS.slice(JS.indexOf("/* ------------------------------------------------------------------ boot */"));
  assert.match(boot, /await loadConfig\(\);\n[^]*?\$\("#temp-unit"\)\.textContent = tr\("temp\.package", \{ unit: tempUnit\(\) \}\);[^]*?await loadNodes\(\);/,
    "the unit shows before the first snapshot");
  const esc = (x) => String(x).replace(/[&<>"']/g, (m) => "&#" + m.charCodeAt(0) + ";");
  const diskIo = pageFn("diskIo", { esc, fmtRate: (v) => v + " B/s" });
  assert.strictEqual(diskIo({ device: "sdb1" }, [{ device: "sdb1", readRate: 1, writeRate: 2 }]),
    '&nbsp;· <span class="dio">read 1 B/s · write 2 B/s</span>', "a wrapped line starts with the rates, not a dot");
  const procRows = pageFn("procRows", { esc });
  assert.match(procRows([{ pid: 2, name: "kworker/u16:3-events_unbound", cpuPct: 1 }], (p) => p.cpuPct),
    /title="kworker\/u16:3-events_unbound · pid 2"/);
  const { STRINGS } = require("../hub/lib/i18n");
  const hardwareHtml = pageFn("hardwareHtml", { esc, STRINGS });
  for (const status of ["discharging", "DISCHARGING", " Discharging"]) assert.match(hardwareHtml({ battery: { capacity: 15, status } }), /hl-red/, status);
  assert.doesNotMatch(pageSrc("cardValue"), /"↻"/, "the mark comes from the dictionary");
});

test("the alerts view says when the hub refused this browser, as the status line does", () => {
  assert.match(pageSrc("loadAlerts"), /state === "refused" \? tr\("status\.refused"\)/);
});

test("a host with two batteries shows the combined charge and each battery by name", () => {
  const esc = (x) => String(x).replace(/[&<>"']/g, (m) => "&#" + m.charCodeAt(0) + ";");
  const { STRINGS } = require("../hub/lib/i18n");
  const hardwareHtml = pageFn("hardwareHtml", { esc, STRINGS });
  const html = hardwareHtml({ battery: { capacity: 60, status: "Discharging" },
    batteries: [{ name: "BAT0", capacity: 90, status: "Full" }, { name: "BAT1", capacity: 15, status: "Discharging" }] });
  assert.match(html, /battery<\/span><span class="v"><span class="">60%/);
  assert.match(html, /BAT0<\/span><span class="v"><span class="">90%<\/span> · full/);
  assert.match(html, /BAT1<\/span><span class="v"><span class="hl-red">15%<\/span> · discharging/);
  assert.doesNotMatch(hardwareHtml({ battery: { capacity: 60 }, batteries: [{ name: "BAT0", capacity: 60 }] }), /BAT0/, "one battery: one row");
});

// deferred page items (PR 11, 13, 27)
test("a kiosk screen re-reads config.json every 5 minutes and applies a change without a reload", async () => {
  const src = ["deepMerge", "fixPanelOrder", "managedPaths", "applyManaged", "loadConfig"].map(pageSrc).join("\n");
  const run = new Function("fetch", "lsGet",
    `let DEFAULTS = {}, cfg = {}, configSeen = ""; ${src}\nreturn { loadConfig, get: () => ({ DEFAULTS, cfg }) };`);
  let answer = { title: "one" };
  const page = run(async () => {
    if (answer instanceof Error) throw answer;
    return { ok: !answer.error, json: async () => structuredClone(answer) };
  }, () => null);
  const yes = () => true;
  assert.strictEqual(await page.loadConfig(), true);
  assert.strictEqual(page.get().cfg.title, "one");
  assert.strictEqual(await page.loadConfig(yes), false, "unchanged: nothing to apply");
  answer = new Error("offline");
  assert.strictEqual(await page.loadConfig(yes), false, "a failed check keeps what the screen shows");
  answer = { error: "bad gateway" };
  assert.strictEqual(await page.loadConfig(yes), false, "an error answer in JSON too");
  answer = { title: "two" };
  assert.strictEqual(await page.loadConfig(() => false), false, "settings opened while it was read: kept for the next check");
  assert.strictEqual(page.get().cfg.title, "one");
  assert.strictEqual(await page.loadConfig(yes), true);
  assert.strictEqual(page.get().cfg.title, "two");

  const calls = [];
  const recheck = (kiosk, open, changed) => pageFn("recheckConfig", {
    cfg: { weather: [] },
    document: { documentElement: { hasAttribute: (a) => a === "data-kiosk" && kiosk } },
    $: () => ({ classList: { contains: () => open } }),
    loadConfig: async (again) => { calls.push("load " + again()); return changed; },
    applyConfig: (wx) => calls.push("apply " + wx), startKiosk: () => calls.push("kiosk"), scheduleLoop: () => calls.push("loop"),
    renderFleetIfShown: () => calls.push("fleet"), renderAlertCount: () => calls.push("count"),
  })();
  await recheck(false, false, true);
  await recheck(true, true, true);
  assert.deepStrictEqual(calls, [], "not a kiosk screen, or settings open: nothing");
  await recheck(true, false, false);
  assert.deepStrictEqual(calls, ["load true"]);
  calls.length = 0;
  await recheck(true, false, true);
  assert.deepStrictEqual(calls, ["load true", "apply false", "kiosk", "loop", "fleet", "count"], "the same places: the weather is not asked again");
  assert.match(pageSrc("startTimers"), /cfgTimer = setInterval\(recheckConfig, 5 \* 60 \* 1000\);/);
  assert.match(pageSrc("stopTimers"), /cfgTimer/);
});

test("a slow settings load never opens the panel after it was closed", async () => {
  const src = ["openSettings", "closeSettings"].map(pageSrc).join("\n");
  const shown = [];
  let done;
  const run = new Function("lazyScript", "showSettings", "toast", "isOpen",
    `let settingsSeq = 0; ${src}\nreturn { openSettings, closeSettings };`);
  const page = run(() => new Promise((ok) => { done = ok; }), () => shown.push("shown"), () => {}, () => false);
  let p = page.openSettings(); page.closeSettings(); done(); await p;
  assert.deepStrictEqual(shown, [], "closed while loading");
  p = page.openSettings(); done(); await p;
  assert.deepStrictEqual(shown, ["shown"]);
});

test("sizes follow data-w / data-h when an element is added and when the attribute changes later", () => {
  const applySizes = pageFn("applySizes", {});
  const el = (data) => ({ dataset: data, style: {}, matches: () => true, querySelectorAll: () => [] });
  const a = el({ w: "40" });
  applySizes(a);
  assert.strictEqual(a.style.width, "40%");
  const b = el({ h: "12.5" });
  pageFn("sizeChanges", { applySizes })([{ type: "attributes", target: b, addedNodes: [] }, { type: "childList", addedNodes: [{ nodeType: 3 }] }]);
  assert.strictEqual(b.style.height, "12.5%");
  assert.match(JS, /\.observe\(document\.documentElement, \{ childList: true, subtree: true, attributes: true, attributeFilter: \["data-w", "data-h"\] \}\);/);
});

test("alert badges name their count and severity to a screen reader; the header's button too; e-ink marks severity by shape", () => {
  const alertBadge = pageFn("alertBadge", { badgeWords: pageFn("badgeWords", {}), esc: escA, ALERT_SEV: ["critical", "warning", "info"] });
  assert.strictEqual(alertBadge({ count: 3, worst: "critical" }),
    '<span class="abadge critical" role="img" aria-label="alerts: 3, worst critical" title="alerts: 3, worst critical">3</span>');
  const el = fakeEl(), btn = fakeEl();
  const attrs = {};
  el.setAttribute = (k, v) => { attrs[k] = v; };
  el.removeAttribute = (k) => { delete attrs[k]; };
  pageFn("renderAlertCount", { badgeWords: pageFn("badgeWords", {}), ALERT_SEV: ["critical", "warning", "info"], $: (s) => (s === "#btn-alerts" ? btn : el), hiddenIds: () => new Set(),
    fleetNodes: [{ id: "a", alerts: { count: 2, worst: "warning" } }] })();
  assert.strictEqual(btn.title, "alerts: 2, worst warning", "the button is what the keyboard reaches");
  assert.deepStrictEqual(attrs, { role: "img", "aria-label": "alerts: 2, worst warning" });
  pageFn("renderAlertCount", { badgeWords: pageFn("badgeWords", {}), ALERT_SEV: ["critical", "warning", "info"], $: (s) => (s === "#btn-alerts" ? btn : el), hiddenIds: () => new Set(),
    fleetNodes: [] })();
  assert.deepStrictEqual([btn.title, attrs], ["", {}]);
  const eink = fs.readFileSync(path.join(__dirname, "..", "www", "styles", "eink.css"), "utf8");
  assert.match(eink, /\.abadge\.warning \{ background: transparent;[^}]*inset 0 0 0 2px/, "warning: an outline");
  assert.match(eink, /\.abadge\.critical::before \{ content: "!"/, "critical: a mark");
});

test("pinned and hidden servers in an imported file may be named; a name of one known server becomes its id", () => {
  const importSettings = pageFn("importSettings", {});
  const nodes = [{ id: "aaaaaaaaaaaa", name: "nas" }, { id: "bbbbbbbbbbbb", name: "pi" }, { id: "cccccccccccc", name: "pi" }];
  const r = importSettings(JSON.stringify({ fleet: { pinned: ["nas", "bbbbbbbbbbbb"], hidden: ["pi", "gone"] } }), nodes);
  assert.deepStrictEqual(r.cfg.fleet, { pinned: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"], hidden: ["pi", "gone"] }, "two servers named pi: left as written");
  assert.match(pageSrc("importFile"), /importSettings\(await f\.text\(\)\.catch\(\(\) => ""\), fleetNodes\)/);
});

test("each part of this browser's look becomes everyone's default on its own", () => {
  for (const k of ["style", "mode", "density"]) assert.ok(HTML.includes(`id="cfg-def-${k}"`), k);
  assert.ok(!HTML.includes("cfg-lookdefault"));
  const sel = pageFn("managedSelector", {});
  assert.deepStrictEqual(["style", "mode", "density"].map(sel), ["#cfg-def-style", "#cfg-def-mode", "#cfg-def-density"],
    "a file that sets only the style leaves mode and density free");
  assert.match(HTML, /const LOOK_NOW = \{ style: currentStyle, mode: currentMode, density: currentDensity \};/);
  assert.match(pageSrc("formSettings"), /for \(const \[k, now\] of Object\.entries\(LOOK_NOW\)\) \{\n    if \(\$\("#cfg-def-" \+ k\)\.checked\) c\[k\] = now\(\);/);
  assert.match(pageSrc("saveSettings"), /cfg = formSettings\(\);/);
});

test("a setting a conf.d file stopped managing is free again in settings", () => {
  const note = tr("set.managed");
  const input = { title: note, disabled: true };
  const span = { dataset: { managed: "x" } };
  const box = { dataset: { managed: "x" }, classList: { remove(c) { box.removed = c; } }, querySelector: () => span };
  pageFn("markManaged", { panelFor: "all", managedPaths: () => [], managedSelector: () => null,
    $$: (sel, root) => (sel === "#overlay .managed" ? [box] : root !== box ? [] : sel === "[data-managed]" ? [span] : [input]) })();
  assert.deepStrictEqual([box.removed, box.dataset.managed, span.dataset.managed, input.disabled, input.title],
    ["managed", undefined, undefined, false, ""]);
});

// second review of the page
test("review 2: an open alerts view is asked again at most every 30 s by the refresh ticks; a refresh by hand asks at once", async () => {
  const src = ["loadAlertsIfOpen", "refreshNow"].map(pageSrc).join("\n");
  let now = 100000, loads = 0;
  const run = new Function("Date", "$", "loadAlerts", "tick", "fetch", "setTimeout", "nodeQuery",
    `let alertsAt = 0, refreshing = false, view = "node", lastData = { ts: 1 }; ${src}\nreturn { loadAlertsIfOpen, refreshNow };`);
  const el = { classList: { contains: () => true, add() {}, remove() {} }, offsetWidth: 0 };
  let page;
  page = run({ now: () => now }, () => el, () => { loads++; }, async () => { page.loadAlertsIfOpen(); }, async () => ({}), (f) => f(), () => "");
  await page.refreshNow(true);   // one tick, then 14 polls: 15 ticks
  assert.strictEqual(loads, 1, "one load for a whole refresh");
  now += 10000; await page.refreshNow(true);
  assert.strictEqual(loads, 1, "10 s later: not yet");
  now += 21000; await page.refreshNow(true);
  assert.strictEqual(loads, 2, "31 s after the first");
  now += 1000; await page.refreshNow();
  assert.strictEqual(loads, 3, "a refresh asked for by hand");
});

test("review 2: the weather never shows other places' forecast, and an older slow answer never paints over a newer one", async () => {
  const src = ["renderWeather"].map(pageSrc).join("\n");
  const host = { innerHTML: "" };
  const cfg = { weather: [{ name: "Alpha", latitude: 1, longitude: 1 }] };
  const pending = [];
  let mode = "ok";
  const answer = (lat) => ({ json: async () => ({ current: { weather_code: 0, temperature_2m: lat, apparent_temperature: lat },
    daily: { time: [], weather_code: [], temperature_2m_max: [lat], temperature_2m_min: [lat] } }) });
  const fetch = (u) => {
    const lat = +/latitude=([\d.]+)/.exec(u)[1];
    if (mode === "fail") return Promise.reject(new Error("offline"));
    if (mode === "slow") return new Promise((ok) => pending.push(() => ok(answer(lat))));
    return Promise.resolve(answer(lat));
  };
  const run = new Function("$", "cfg", "fetch", "esc", "fmtTemp", "tr", "WMO", "forecastDay",
    `let wxCache = { at: 0, html: "" }, wxSeq = 0; ${src}\nreturn renderWeather;`);
  const renderWeather = run(() => host, cfg, fetch, String, String, tr, { 0: "sun" }, () => "");
  await renderWeather(true);
  assert.match(host.innerHTML, /Alpha/);
  cfg.weather = [{ name: "Beta", latitude: 2, longitude: 2 }];
  mode = "fail";
  await renderWeather(true);
  await renderWeather();
  assert.doesNotMatch(host.innerHTML, /Alpha/, "the old places' cache is not theirs");
  mode = "slow";
  const older = renderWeather(true);
  cfg.weather = [{ name: "Gamma", latitude: 3, longitude: 3 }];
  const newer = renderWeather(true);
  pending[1](); await newer;
  pending[0](); await older;
  assert.match(host.innerHTML, /Gamma/);
  assert.doesNotMatch(host.innerHTML, /Beta/, "the older answer came last");
});

test("review 2: a kiosk screen waking checks config.json at once", () => {
  const calls = [];
  const onVisibility = pageFn("onVisibility", { document: { hidden: false }, stopTimers: () => calls.push("stop"),
    startTimers: () => calls.push("timers"), tickClocks() {}, renderWeather() {}, refreshNow() {}, recheckConfig: () => calls.push("config") });
  onVisibility();
  assert.deepStrictEqual(calls, ["timers", "config"]);
  assert.match(JS, /document\.addEventListener\("visibilitychange", onVisibility\);/);
});

test("review 2: each panel's show box names its panel and says whether it is shown; the section says how to hide one", () => {
  const host = { innerHTML: "" };
  pageFn("drawPanelCfg", { visWord: (on) => (on ? tr("set.panelShown") : tr("set.panelHidden")), $: () => host, $$: () => [], esc: escA, editedSet: () => ({ panels: { mem: false } }),
    cfg: { panelOrder: ["mem", "cpu"] }, managedPaths: () => [], drawPanelFor() {}, markManaged() {} })();
  assert.match(host.innerHTML, /<input type="checkbox" data-vis  aria-label="show memory on the dashboard"> <span data-vis-word>hidden<\/span>/);
  assert.match(host.innerHTML, /<input type="checkbox" data-vis checked aria-label="show cpu on the dashboard"> <span data-vis-word>shown<\/span>/);
  assert.match(pageSrc("drawPanelCfg"), /row\.querySelector\("\[data-vis-word\]"\)\.textContent = visWord\(e\.target\.checked\);/);
  assert.match(JS, /const visWord = on => on \? tr\("set\.panelShown"\) : tr\("set\.panelHidden"\);/);
  assert.ok(HTML.includes('data-i18n="set.panelsHide"'));
  assert.match(CSS, /\.pcf label \{ color: var\(--fg\);/);
});

test("review 2: a panel a conf.d file manages says so after its name", () => {
  const pn = { dataset: {} }, grip = { dataset: {} };
  const vis = { closest: () => box };
  const box = { dataset: {}, matches: (s) => s === ".pcf", classList: { add() {} },
    querySelector: (s) => (s === ".pn" ? pn : s === "span" ? grip : null) };
  pageFn("markManaged", { panelFor: "all", managedPaths: () => ["panels.mem"], managedSelector: () => "x",
    $$: (sel) => (sel === "x" ? [vis] : []) })();
  assert.deepStrictEqual([pn.dataset.managed, grip.dataset.managed, box.dataset.managed], [tr("set.managedShort"), undefined, undefined]);
  assert.match(CSS, /\.modal \.pcf\.managed \.pn::after/);
});

test("review 2: settings reset asks first, forgets an import not saved, and says it needs no save; closing keeps the reset", async () => {
  const run = (yes) => {
    const calls = [];
    const page = new Function("lsDel", "structuredClone", "applyManaged", "fixPanelOrder", "applyConfig", "startKiosk", "startLoop", "showSettings",
      "markSettingsSaved", "toast", "confirmDialog", "tr", "DEFAULTS",
      `let cfg = { title: "imported" }; ${pageSrc("resetSettings")}\nreturn async () => { await resetSettings(); return cfg; };`)(
      () => calls.push("forget"), (x) => ({ ...x }), () => {}, () => {}, () => {}, () => {}, () => {}, () => calls.push("show"),
      () => calls.push("saved"), (m) => calls.push(m), async (q, o) => { calls.push(o.title); return yes; }, tr, { title: "default" });
    return page().then((cfg) => ({ cfg, calls }));
  };
  assert.deepStrictEqual(await run(false), { cfg: { title: "imported" }, calls: [tr("set.resetTitle")] }, "cancelled: nothing changes");
  assert.deepStrictEqual(await run(true), { cfg: { title: "default" }, calls: [tr("set.resetTitle"), "forget", "show", "saved", tr("set.resetDone")] });
  assert.match(tr("set.resetDone"), /nothing more to save/);
  assert.match(pageSrc("initSettings"), /\$\("#cfg-reset"\)\.onclick = resetSettings;/);
});

test("review 2: Escape closes settings or alerts from a field too; other keys in a field are typing", () => {
  const calls = [];
  const open = new Set(["#overlay"]);
  const $ = (s) => ({ classList: { contains: (c) => c === "open" && open.has(s), remove() {} } });
  const onKey = pageFn("onKey", { $, closeSettings: () => calls.push("settings"), closeAlerts: () => calls.push("alerts"),
    openSettings: () => calls.push("open"), toggleTheme: () => calls.push("theme"), closeConfirm: () => calls.push("confirm"),
    closeDialog: () => {}, trapTab: () => calls.push("tab") });
  const key = (k, tagName) => onKey({ key: k, target: { tagName }, preventDefault() {} });
  key("s", "INPUT"); key("t", "SELECT");
  assert.deepStrictEqual(calls, []);
  key("Escape", "INPUT");
  assert.deepStrictEqual(calls, ["settings", "alerts"]);
  open.clear(); open.add("#alerts-overlay"); calls.length = 0;
  key("Escape", "SELECT");
  assert.deepStrictEqual(calls, ["alerts"]);
  calls.length = 0;
  onKey({ key: "Escape", isComposing: true, target: { tagName: "INPUT" }, preventDefault() {} });
  assert.deepStrictEqual(calls, [], "Escape that ends an input method's composition is the input method's");
  key("Tab", "INPUT");
  assert.deepStrictEqual(calls, ["tab"], "Tab from a field too stays in the dialog");
});

test("review 2: the toast is read out; each dialog's close is a button", () => {
  assert.match(HTML, /<div id="toast" role="status" aria-live="polite"><\/div>/);
  assert.doesNotMatch(HTML, /<span class="x"/);
  for (const id of ["settings-close", "logs-close", "alerts-close", "confirm-x"]) {
    assert.ok(HTML.includes(`<button type="button" class="x" id="${id}"`), id);
  }
});

test("review 2: export lets the download start before it drops the file", () => {
  const delays = [];
  pageFn("exportSettings", { cfg: {}, Blob: class {}, URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} },
    document: { createElement: () => ({ click() {} }) }, setTimeout: (f, ms) => delays.push(ms), toast() {} })();
  assert.ok(delays[0] >= 1000, String(delays));
});

/* first-run review: what a new user tripped over */
test("first run: settings closed without saving put back what was saved, after asking when something changed", async () => {
  const run = (changed, yes) => {
    const calls = [];
    const close = pageFn("closeSettings", { settingsSeq: 0, isOpen: () => true, settingsChanged: () => changed, restoreSettings: () => calls.push("restore"),
      closeDialog: () => calls.push("closed"), confirmDiscard: async () => { calls.push(tr("dlg.discard")); return yes; } });
    return close().then(() => calls);
  };
  assert.deepStrictEqual(await run(false), ["restore", "closed"], "nothing changed: no question");
  assert.deepStrictEqual(await run(true, false), [tr("dlg.discard")], "kept open");
  assert.deepStrictEqual(await run(true, true), [tr("dlg.discard"), "restore", "closed"]);
  // the form against what it read when settings opened; cfg back as it was saved
  let cfg = { panels: { mem: false } };
  const lib = new Function("structuredClone", "applyConfig", "formSettings", "$",
    `let cfg = arguments[4].cfg, dirtyQueued = false; ${["markSettingsSaved", "settingsChanged", "restoreSettings", "drawDirty"].map(pageSrc).join("\n")}
     return { markSettingsSaved, settingsChanged, restoreSettings, get: () => cfg, set: (c) => { cfg = c; } };`);
  const marks = [];
  const el = (id) => ({ classList: { toggle: (c, on) => marks.push([id, c, on]) } });
  const s = lib(structuredClone, () => {}, () => ({ ...s.get() }), el, { cfg });
  s.markSettingsSaved();
  assert.strictEqual(s.settingsChanged(), false);
  s.get().panels.mem = true;   // the show box ticked: cfg changes as it is edited
  assert.strictEqual(s.settingsChanged(), true);
  s.restoreSettings();
  assert.deepStrictEqual(s.get(), { panels: { mem: false } }, "the panel stays hidden, as saved");
  await null;   // the save bar is drawn once per event, after it
  assert.deepStrictEqual(marks.slice(0, 2), [["#cfg-dirty", "hidden", true], ["#cfg-save", "primary", false]]);
  // the backdrop and Escape go through closeSettings; the save bar follows every edit and stays in sight
  assert.match(JS, /\$\("#overlay"\)\.onclick = e => \{ if \(e\.target === \$\("#overlay"\)\) closeSettings\(\); \};/);
  assert.match(pageSrc("initSettings"), /for \(const ev of \["input", "change", "click", "drop"\]\) \$\("#overlay"\)\.addEventListener\(ev, drawDirty\);/);
  assert.ok(HTML.includes('<span class="dirty hidden" id="cfg-dirty" role="status" data-i18n="set.unsaved">'));
  assert.match(CSS, /\.modal \.btns \{[^}]*position: sticky; bottom: 0;/);
});

test("first run: closing alerts with a rule or channel not saved asks first; discarding loads the hub's copy next time", async () => {
  const s = rulesScope();
  assert.strictEqual(s.alertsChanged(), false);
  s.chState.dirty = true;
  assert.strictEqual(s.alertsChanged(), true);
  s.forgetAlertEdits();
  assert.deepStrictEqual([s.rulesState.dirty, s.chState.dirty, s.alertsChanged()], [false, false, false]);
  const run = (changed, yes) => {
    const calls = [];
    return pageFn("closeAlerts", { isOpen: () => true, alertsChanged: () => changed, forgetAlertEdits: () => calls.push("forget"),
      closeDialog: () => calls.push("closed"), confirmDiscard: async () => yes })().then(() => calls);
  };
  assert.deepStrictEqual(await run(false), ["closed"]);
  assert.deepStrictEqual(await run(true, false), []);
  assert.deepStrictEqual(await run(true, true), ["forget", "closed"]);
});

test("first run: a panel's own hide button hides it at once and saves; settings show it again; a panel a file manages stays", () => {
  const calls = [];
  const cfg = { panels: { mem: true, cpu: true }, nodePanels: { nodeaaaaaaaa: { panels: { mem: true } } } };
  const hide = (node, managed = []) => pageFn("hidePanel", { cfg, currentNode: node, localNode: null, managedPaths: () => managed,
    panelSet: pageFn("panelSet", { cfg }), applyLayout: () => calls.push("layout"), persistConfig: (m) => calls.push(m), toast: (m) => calls.push("toast " + m) });
  hide(null)("mem");
  assert.deepStrictEqual([cfg.panels.mem, calls], [false, ["layout", tr("panel.hidden", { panel: "memory" })]]);
  hide("nodeaaaaaaaa")("mem");
  assert.strictEqual(cfg.nodePanels.nodeaaaaaaaa.panels.mem, false, "a server with its own set: its own");
  calls.length = 0;
  hide(null, ["panels.cpu"])("cpu");
  assert.deepStrictEqual([cfg.panels.cpu, calls], [true, ["toast " + tr("set.managed")]]);
  assert.match(tr("panel.hidden", { panel: "memory" }), /settings → panels/);
  // one per panel, after the title, reached by the keyboard; never on a kiosk
  assert.match(JS, /\$\("h2", panel\)\.appendChild\(b\);/);
  assert.match(JS, /if \(hide\) hidePanel\(hide\.dataset\.hide\);/);
  assert.match(CSS, /\.panel:hover \.phide, \.phide:focus-visible \{ opacity: 1; \}/);
  assert.match(CSS, /:root\[data-kiosk\] \.phide/);
  for (const m of HTML.matchAll(/<h2([^>]*)>/g)) assert.doesNotMatch(m[1], /data-i18n/, "a title in its own span: the button is not wiped by the words");
});

test("first run: dialogs keep the keyboard: focus in on open, Tab wraps inside the one on top, focus back to the opener", () => {
  const focused = [];
  const el = (name) => ({ name, disabled: false, getClientRects: () => [1], focus() { focused.push(name); } });
  const first = el("first"), last = el("last"), modal = { ...el("modal"), contains: (x) => [first, last, modal].includes(x) };
  const run = (active, shift) => {
    let prevented = false;
    pageFn("trapTab", { DIALOGS: ["#a", "#b"], isOpen: (s) => s === "#b", FOCUSABLE: "x", document: { activeElement: active },
      $: () => modal, $$: () => [first, el("mid"), last] })({ shiftKey: shift, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  assert.strictEqual(run(last, false), true);
  assert.strictEqual(run(first, true), true);
  assert.strictEqual(run({ outside: true }, false), true);
  assert.strictEqual(run(first, false), false, "inside: the browser moves on");
  assert.deepStrictEqual(focused, ["first", "last", "first"]);
  const opener = { ...el("opener"), isConnected: true };
  const ov = { classList: { open: false, contains: () => ov.classList.open, add: () => { ov.classList.open = true; }, remove: () => { ov.classList.open = false; } }, contains: () => false };
  const env = { $: (s) => (s === ".modal" || s.endsWith(".modal") ? modal : ov), isOpen: () => ov.classList.open, dlgOpener: {}, document: { activeElement: opener } };
  focused.length = 0;
  pageFn("openDialog", env)("#overlay");
  pageFn("closeDialog", env)("#overlay");
  assert.deepStrictEqual(focused, ["modal", "opener"]);
  for (const id of ["overlay", "logs-overlay", "alerts-overlay", "confirm-overlay"]) {
    assert.match(HTML, new RegExp(`id="${id}">\\n  <div class="modal[^"]*" role="(alert)?dialog" aria-modal="true" aria-labelledby="[a-z-]+"[^>]* tabindex="-1">`), id);
  }
  assert.doesNotMatch(JS, /overlay"\)\.classList\.(add|remove)\("open"\)/, "every dialog opens and closes through openDialog and closeDialog");
});

test("first run: services sort, more, the network's 30d / 24h and the fleet cards answer the keyboard", () => {
  for (const re of [/<button type="button" class="svsort" data-s="mem"/, /<button type="button" class="svsort" data-s="cpu"/,
    /<button type="button" class="svmore hidden" id="svc-more"><\/button>/, /<button type="button" class="nvtoggle" data-v="30d"/, /<button type="button" class="nvtoggle" data-v="24h"/]) assert.match(HTML, re);
  const card = pageFn("fleetCard", { esc: escA, tr, HCLS: {}, health: () => "ok", fmtDur: String, cardNumbers: () => [], cardValue: () => "", sparkSvg: () => "", meter: () => "", alertBadge: () => "" });
  assert.match(card({ id: "nodeaaaaaaaa", name: "a", status: "online" }), /^<div class="panel ncard online" data-node="nodeaaaaaaaa" role="link" tabindex="0">/);
  assert.match(JS, /if \(c && \(e\.key === "Enter" \|\| e\.key === " "\)\) \{ e\.preventDefault\(\); location\.hash = "#node=" \+ c\.dataset\.node; \}/);
  assert.match(CSS, /\.ncard:focus-visible \{/);
});

test("first run: a kiosk screen shows a small way out after a tap or a mouse move; leaving is remembered for this screen", () => {
  const attrs = new Set(["data-kiosk"]), cls = new Set(), stored = {}, calls = [];
  const documentElement = { hasAttribute: (a) => attrs.has(a), removeAttribute: (a) => attrs.delete(a), classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c) } };
  const timers = [];
  pageFn("pokeKiosk", { document: { documentElement }, setTimeout: (f) => timers.push(f), clearTimeout() {}, pokeTimer: null })();
  assert.ok(cls.has("poke"));
  timers[0]();
  assert.ok(!cls.has("poke"), "hidden again after a while");
  let replaced = null;
  pageFn("leaveKiosk", { document: { documentElement }, lsSet: (k, v) => { stored[k] = v; }, location: { search: "?kiosk&shot=1", href: "http://h/?kiosk&shot=1#fleet" },
    URL, history: { replaceState: (a, b, u) => { replaced = String(u); } }, startKiosk: () => calls.push("kiosk"), toast: (m) => calls.push(m) })();
  assert.deepStrictEqual([attrs.has("data-kiosk"), stored.kiosk, replaced, calls], [false, "0", "http://h/?shot=1#fleet", ["kiosk", tr("kiosk.left")]]);
  assert.match(HTML, /<button type="button" class="kiosk-exit" id="kiosk-exit" data-i18n="kiosk.leave">/);
  assert.match(CSS, /:root\[data-kiosk\]\.poke \.kiosk-exit, :root\[data-kiosk\] \.kiosk-exit:focus-visible \{ opacity: 1; pointer-events: auto; \}/);
});

test("first run: the app opened offline from its copy says the hub is unreachable, not connecting… forever", () => {
  const els = {};
  const $ = (s) => (els[s] = els[s] || { textContent: "", classList: { add() {}, remove() {} } });
  pageFn("setStatus", { $, lastData: null, cfg: {}, hubState: "down", hubText: () => "hub unreachable (this device is offline)", fmtDur: String, fmtTime: String, offerReload() {} })(0, true);
  assert.strictEqual(els["#hostmeta"].textContent, "hub unreachable (this device is offline)");
  els["#hostmeta"].textContent = "ubuntu · kernel 6";
  pageFn("setStatus", { $, lastData: { ts: 1 }, cfg: {}, hubState: "down", hubText: () => "hub unreachable", fmtDur: String, fmtTime: String, offerReload() {} })(1, true);
  assert.strictEqual(els["#hostmeta"].textContent, "ubuntu · kernel 6", "what was drawn stays; the status line says the hub is gone");
});

test("first run: settings refuse a number out of its range instead of quietly changing it; the boxes say the range", async () => {
  const toasts = [];
  const bad = { min: "5", max: "600", checkValidity: () => false, focus() { toasts.push("focus"); }, closest: () => ({ querySelector: () => ({ textContent: "next node every (5 to 600 seconds)" }) }) };
  const ok = { checkValidity: () => true };
  await pageFn("saveSettings", { $: (s) => (s === "#cfg-kiosksec" ? bad : ok), toast: (m, e) => toasts.push([m, e]),
    formSettings: () => assert.fail("nothing saved") })();
  assert.deepStrictEqual(toasts, ["focus", [tr("set.range", { field: "next node every (5 to 600 seconds)", min: "5", max: "600" }), true]]);
  assert.match(HTML, /<input type="number" id="cfg-kiosksec" min="5" max="600" step="1">/);
  assert.match(HTML, /<input type="number" id="cfg-refresh" min="5" max="900" step="1">/);
  assert.match(CSS, /\.modal input:invalid/);
});

test("first run: change login with nothing typed says what is missing, before asking the hub", async () => {
  const run = async (vals) => {
    const msg = { textContent: "" };
    const $ = (s) => (s === "#acct-msg" ? msg : { value: vals[s] || "", focus() {} });
    await pageFn("saveAccount", { $, whoUser: "admin", postJson: () => assert.fail("not asked") })();
    return msg.textContent;
  };
  assert.strictEqual(await run({ "#acct-user": "admin" }), tr("set.loginNothing"));
  assert.strictEqual(await run({ "#acct-user": "admin", "#acct-new": "x", "#acct-new2": "x" }), tr("set.loginNeedCurrent"));
  assert.strictEqual(await run({ "#acct-user": "root" }), tr("set.loginNeedCurrent"));
});

test("first run: why a rule or channel save failed stays beside the form, the box the hub named marked", () => {
  const s = rulesScope();
  s.chState.rows = [{ id: "ch_a", name: "phone", type: "ntfy", config: {} }, { id: "ch_b", name: "mail", type: "email", config: {} }];
  const e = Object.assign(new Error("x"), { refused: { code: "needed", at: "mail", field: "host" } });
  let drawn = 0;
  s.saveFailed(s.chState, e, "not saved: mail: host: needed", () => drawn++);
  assert.deepStrictEqual([drawn, s.chState.dirty, s.chState.error.text, s.chState.error.field], [1, true, "not saved: mail: host: needed", "host"]);
  assert.strictEqual(s.errorRow(s.chState, (r) => r.name), 1);
  s.chState.error.at = "channel 1";
  assert.strictEqual(s.errorRow(s.chState, (r) => r.name), 0);
  s.chState.rows.push({ id: "ch_c", name: "mail", type: "email", config: {} });
  s.chState.error.at = "mail";
  assert.strictEqual(s.errorRow(s.chState, (r) => r.name), -1, "two of that name: none marked rather than the wrong one");
  assert.match(s.chHtml(), /<p class="warn" role="alert">not saved: mail: host: needed<\/p>/);
  s.forgetAlertEdits();
  assert.doesNotMatch(s.chHtml(), /role="alert"/);
  s.chState.rows = [];
  assert.match(s.chHtml(), new RegExp(`<p class="warn">${escA(tr("ch.none"))}</p>`), "no channels: alerts go nowhere yet");
  assert.match(tr("ch.none"), /sent nowhere/);
});

test("first run: rule thresholds carry the range the hub takes; a blank clears at says what blank means", () => {
  const s = rulesScope();
  const html = s.rulesHtml(s.rulesRows({ rules: [] }, s.rulesState.defaults));
  const row = (label) => html.split('<div class="rule').find((x) => x.includes(`>${label}<`));
  assert.match(row(tr("alert.rule.diskFull")), /step="any" min="0" max="100" class="rnum" data-f="threshold"/);
  assert.match(row(tr("alert.rule.temperature")), /min="-50" max="150" class="rnum" data-f="threshold"/);
  assert.match(row(tr("alert.rule.failedUnits")), /min="0" class="rnum" data-f="threshold"/);
  assert.match(row(tr("alert.rule.cpu")), new RegExp(`<label title="${escA(tr("rules.clearBlank"))}">clears at <input [^>]*data-f="clear" value="" placeholder="95">`));
  const f = rulesScope({ units: () => ({ temp: "f" }), tempUnit: () => "°F" });
  assert.match(f.rulesHtml(f.rulesRows({ rules: [] }, f.rulesState.defaults)), /min="-58" max="302" class="rnum" data-f="threshold"/);
});

test("first run: empty clocks and weather say how to add one and open settings there; labels say what they mean", () => {
  const host = { innerHTML: "" };
  pageFn("renderClocks", { $: () => host, cfg: { clocks: [] }, esc: escA, tickClocks() {}, addInSettings: (t, s) => `${t}|${s}` })();
  assert.strictEqual(host.innerHTML, `${tr("clock.none")}|clocks`);
  assert.match(JS, /if \(go\) openSettingsAt\(go\.dataset\.goto\);/);
  assert.strictEqual(tr("key.themeNow", { mode: tr("mode.system") }), "system mode");
  assert.strictEqual(tr("svc.up", { running: 3, total: 3 }), "3/3 containers up");
  assert.doesNotMatch(tr("svc.hubOnly") + tr("svc.lanOnly"), /controls:/);
  // the [r]-style keys come from data-key, and a touch screen without a keyboard leaves them out
  assert.match(HTML, /id="btn-refresh" data-key="r" data-i18n="key.refresh">refresh</);
  assert.match(CSS, /\[data-key\]::before \{ content: "\[" attr\(data-key\) "\] "; \}/);
  assert.match(CSS, /@media \(hover: none\) and \(pointer: coarse\) \{ \[data-key\]::before \{ content: ""; \} \}/);
});
