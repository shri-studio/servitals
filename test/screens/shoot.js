// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/*
 * Screenshots of every style in dark and light, for the fleet and the node
 * view, and in the system's dark mode on a phone and a desktop, plus kiosk
 * and settings; contact sheets of them all. Exits 1 on any
 * page error or console error. Runs inside the Playwright image:
 *   node shoot.js <base-url> <out-dir>
 */
const { chromium } = require("playwright");
const fs = require("fs");

const errors = [];
const STYLES = ["classic", "8bit", "phosphor", "eink", "contrast", "nord", "gruvbox", "dracula", "catppuccin", "solarized"];

(async () => {
  const [base, out] = process.argv.slice(2);
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`pageerror: ${e}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
  await page.goto(base + "/");
  await page.fill("input[name=username]", "demo");
  await page.fill("input[name=password]", "demo-pass-1");
  await Promise.all([page.waitForNavigation(), page.click("button[type=submit]")]);
  await page.waitForTimeout(1500);
  const local = await page.evaluate(() => localNode);
  // the demo nas carries the panels the local agent cannot fake (processes with cpu figures)
  const nas = await page.evaluate(() => (fleetNodes.find((n) => n.name === "nas") || {}).id);
  const shots = { fleet: [], node: [], "system-dark": [] };
  // the colours a look paints with: the page, its text, a panel
  const colours = () => page.evaluate(() => [document.body, document.querySelector(".panel") || document.body]
    .flatMap((el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).color]).join(" "));
  const darkLook = {};
  for (const style of STYLES) for (const mode of ["dark", "light"]) {
    await page.evaluate(([s, m]) => { localStorage.setItem("servitals.style", s); localStorage.setItem("servitals.theme", m); }, [style, mode]);
    for (const view of ["fleet", "node"]) {
      await page.goto(`${base}/?shot=${style}-${mode}-${view}${view === "node" ? "#node=" + local : "#fleet"}`);
      await page.waitForTimeout(1500);
      const f = `${out}/${view}-${style}-${mode}.png`;
      await page.screenshot({ path: f });
      shots[view].push([`${style} · ${mode}`, fs.readFileSync(f).toString("base64")]);
      if (mode === "dark") darkLook[`${style}-${view}`] = await colours();
    }
  }
  // the system's dark mode, no mode chosen on the page: each style looks as its dark mode does,
  // on a phone and a desktop
  await page.emulateMedia({ colorScheme: "dark" });
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    for (const style of STYLES) {
      await page.evaluate((s) => { localStorage.clear(); localStorage.setItem("servitals.style", s); }, style);
      for (const view of ["fleet", "node"]) {
        await page.goto(`${base}/?shot=system-dark-${style}-${width}-${view}${view === "node" ? "#node=" + local : "#fleet"}`);
        await page.waitForTimeout(1200);
        const f = `${out}/system-dark-${width}-${view}-${style}.png`;
        await page.screenshot({ path: f });
        shots["system-dark"].push([`${style} · ${view} · ${width}`, fs.readFileSync(f).toString("base64")]);
        const got = await colours(), want = darkLook[`${style}-${view}`];
        if (got !== want) errors.push(`system-dark-${width}-${view}-${style}: not the style's dark look (${got}; dark: ${want})`);
      }
    }
  }
  await page.emulateMedia({ colorScheme: null });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${base}/?kiosk#fleet`);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/kiosk.png` });
  // a tap (here the mouse) shows the way out of kiosk; it leaves kiosk on this screen
  await page.mouse.move(640, 400);
  await page.mouse.move(650, 410);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/kiosk-exit.png` });
  await page.click("#kiosk-exit");
  if (await page.evaluate(() => document.documentElement.hasAttribute("data-kiosk"))) errors.push("kiosk: leave kiosk did not leave it");
  await page.evaluate(() => localStorage.clear());   // ?kiosk is remembered

  // a customized fleet: grouped by tag, °F, bits, other card numbers (spec 10.4)
  await page.evaluate(() => localStorage.setItem("servitals.cfg", JSON.stringify({
    units: { temp: "f", rate: "bits", size: "decimal", clock: "12h" },
    fleet: { group: true, sort: "disk", card: ["disk", "iowait", "updates", "battery"] } })));
  await page.goto(`${base}/?shot=custom#fleet`);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/fleet-custom.png` });
  await page.goto(`${base}/?shot=custom-node#node=${local}`);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/node-custom.png` });
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${base}/#fleet`);
  await page.waitForTimeout(1200);
  await page.keyboard.press("s");
  await page.locator("#cfg-style").scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/settings.png` });

  // the alerts view on a desktop and a phone (the nas waits for a reboot and has security updates)
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${base}/?shot=alerts-${width}#fleet`);
    await page.waitForTimeout(1200);
    await page.keyboard.press("a");
    await page.waitForSelector("#alerts-body .arow");
    // a running mute, so its row shows too; undone after the shots
    if (width === 1280) { await page.click("#alerts-body button[data-mute=rule]"); await page.waitForSelector("#alerts-body .amrow"); }
    await page.screenshot({ path: `${out}/alerts-${width}.png` });
  }
  await page.click("#alerts-body button[data-unmute]");
  await page.waitForTimeout(500);
  // the rule editor, with a rule of one's own and an override, on a desktop and a phone
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 1400 });
    await page.goto(`${base}/?shot=rules-${width}#fleet`);
    await page.waitForTimeout(1200);
    await page.keyboard.press("a");
    await page.click("#alerts-tab-rules");
    await page.waitForSelector("#rules-body .rule");
    await page.click("#rules-body .rule:nth-of-type(3) button[data-act=addov]");
    await page.click("#rules-body button[data-act=add]");
    await page.screenshot({ path: `${out}/rules-${width}.png`, fullPage: true });
  }
  // the channels, with quiet hours on and two new channels, on a desktop and a phone
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${base}/?shot=channels-${width}#fleet`);
    await page.waitForTimeout(1200);
    await page.keyboard.press("a");
    await page.click("#alerts-tab-channels");
    await page.waitForSelector("#channels-body [data-act=add]");
    await page.click("#channels-body [data-q=on]");
    await page.click("#channels-body [data-act=add]");
    await page.selectOption("#channels-body [data-f=newtype]", "webhook");
    await page.click("#channels-body [data-act=add]");
    await page.screenshot({ path: `${out}/channels-${width}.png`, fullPage: true });
  }

  // the settings panel on a desktop and a phone: styled controls, none squeezed or sticking out
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 2600 });
    await page.goto(`${base}/?shot=settings-${width}#fleet`);
    await page.waitForTimeout(1200);
    await page.keyboard.press("s");
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/settings-${width}.png` });
    const bad = await page.evaluate(() => {
      const out = [], modal = document.querySelector("#overlay .modal").getBoundingClientRect();
      const font = getComputedStyle(document.body).fontFamily;
      for (const el of document.querySelectorAll("#overlay .modal button, #overlay .modal input, #overlay .modal select")) {
        if (!el.offsetParent || el.type === "file") continue;
        const r = el.getBoundingClientRect(), cs = getComputedStyle(el), id = el.id || el.textContent.trim() || el.type;
        if (el.type !== "checkbox" && cs.fontFamily !== font) out.push(`${id}: browser default look`);
        if (el.type === "checkbox" && cs.accentColor === "auto") out.push(`${id}: browser default checkbox`);
        if (r.right > modal.right - 8 || r.left < modal.left + 8) out.push(`${id}: sticks out of the panel`);
        if (r.height > 40) out.push(`${id}: ${Math.round(r.height)}px tall`);
        const short = el.maxLength > 0 && el.maxLength <= 8;   // the emoji field
        const min = !short && (el.tagName === "SELECT" || ["text", "password"].includes(el.type)) ? 120 : 0;
        if (r.width < min && !el.closest(".pcf")) out.push(`${id}: only ${Math.round(r.width)}px wide`);
      }
      for (const el of document.querySelectorAll("#overlay .modal .check")) {
        if (getComputedStyle(el).textTransform !== "none") out.push(`"${el.textContent.trim().slice(0, 20)}": shouted like a heading`);
      }
      for (const row of document.querySelectorAll("#overlay .modal .fields")) {   // inputs side by side line up
        const tops = new Map();
        for (const f of row.querySelectorAll("input, select")) {
          const row = Math.round(f.closest(".field").getBoundingClientRect().top), t = tops.get(row);
          const bottom = f.getBoundingClientRect().bottom;
          if (t !== undefined && Math.abs(t - bottom) > 1) out.push(`${f.id}: not lined up with its neighbour`);
          tops.set(row, bottom);
        }
      }
      return out;
    });
    if (bad.length) errors.push(`settings-${width}: ${bad.join("; ")}`);
  }
  // on a phone the save bar stays in sight; a panel unticked and the dialog closed unsaved asks,
  // and discarding keeps the panel shown
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/?shot=settings-discard#node=${local}`);
  await page.waitForTimeout(1200);
  await page.click("#btn-settings");
  await page.waitForSelector("#overlay.open");
  await page.click('#cfg-panels [data-p="mem"] [data-vis]');
  const bar = await page.evaluate(() => ({ save: document.querySelector("#cfg-save").getBoundingClientRect().bottom <= innerHeight,
    dirty: !document.querySelector("#cfg-dirty").classList.contains("hidden"), focus: !!document.activeElement.closest("#overlay") }));
  if (!bar.save || !bar.dirty || !bar.focus) errors.push(`settings on a phone: save in sight ${bar.save}, unsaved shown ${bar.dirty}, focus inside ${bar.focus}`);
  await page.screenshot({ path: `${out}/settings-unsaved-390.png` });
  await page.keyboard.press("Escape");
  await page.waitForSelector("#confirm-overlay.open");
  await page.screenshot({ path: `${out}/settings-discard-390.png` });
  await page.click("#confirm-yes");
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => [document.querySelector("#overlay").classList.contains("open"), document.querySelector('[data-panel="mem"]').classList.contains("hidden")]);
  if (after[0] || after[1]) errors.push(`settings discarded: still open ${after[0]}, memory hidden ${after[1]}`);
  // a panel's own hide button hides it and saves; put back after
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.hover('[data-panel="mem"]');
  await page.screenshot({ path: `${out}/node-hide-button.png` });
  await page.click('[data-panel="mem"] .phide');
  await page.waitForTimeout(600);
  await page.reload();
  await page.waitForTimeout(1200);
  if (!(await page.evaluate(() => document.querySelector('[data-panel="mem"]').classList.contains("hidden")))) errors.push("hide: the memory panel came back after a reload");
  await page.evaluate(() => { cfg.panels.mem = true; return persistConfig(); });
  await page.setViewportSize({ width: 1280, height: 800 });

  // a phone and a desktop in every density and in kiosk: nothing cut off, in the classic style
  // and, at a phone, tablet and desktop width, in 8bit (the widest letters)
  for (const [style, widths] of [["classic", [390, 600, 768, 1024, 1280, 1920]], ["8bit", [390, 768, 1280]]]) for (const width of widths) for (const [density, q] of [["compact", ""], ["comfortable", ""], ["large", ""], ["comfortable", "?kiosk"]]) {
    for (const hash of ["#fleet", "#node=" + local, "#node=" + nas]) {
      await page.evaluate(([d, s]) => { localStorage.clear(); localStorage.setItem("servitals.density", d); localStorage.setItem("servitals.style", s); }, [density, style]);
      await page.setViewportSize({ width, height: 844 });
      const name = `${style === "classic" ? "" : style + "-"}${width}-${q ? "kiosk" : density}-${hash === "#fleet" ? "fleet" : hash.endsWith(local) ? "node" : "nas"}`;
      await page.goto(`${base}/?shot=${name}${q ? "&kiosk" : ""}${hash}`);   // a new query: a real reload
      await page.waitForTimeout(1200);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      // content cut off or overlapping inside a panel
      const clipped = await page.evaluate(() => [...document.querySelectorAll(".panel:not(.hidden), .ncard, .head, .nettab td, .nettab th")]
        .filter((p) => p.offsetParent && p.scrollWidth > p.clientWidth + 1)
        .map((p) => (p.dataset.panel || `${p.tagName.toLowerCase()}.${p.className} "${p.textContent.trim().slice(0, 16)}"`)
          + " +" + (p.scrollWidth - p.clientWidth) + "px"));
      if (clipped.length) errors.push(`${name}: wider than its box: ${clipped.join(", ")}`);
      await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
      if (wide > 0) errors.push(`${name}: ${wide}px wider than the screen`);
    }
  }
  await page.evaluate(() => localStorage.clear());

  // the installable app: the worker takes over, and the page opens from its copy with the network off
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${base}/?shot=sw#fleet`);
  const active = await page.evaluate(() => navigator.serviceWorker.ready.then((r) => !!r.active));
  if (!active) errors.push("the service worker did not activate");
  const seen = errors.length;
  await ctx.setOffline(true);
  await page.goto(`${base}/?shot=offline#fleet`).catch((e) => errors.push(`offline: ${e.message}`));
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}/offline.png` });
  const shell = await page.evaluate(() => !!document.querySelector("#fleet") && document.title.length > 0);
  const says = await page.evaluate(() => document.querySelector("#hostmeta").textContent);
  errors.splice(seen);   // offline, the data requests fail by design
  if (!shell) errors.push("offline: the page did not open from the worker's copy");
  if (!/unreachable/.test(says)) errors.push(`offline: the page does not say the hub is unreachable (${says})`);
  // the node view too (one server, or the app last left on one)
  const seenNode = errors.length;
  await page.goto(`${base}/?shot=offline-node`).catch((e) => errors.push(`offline node: ${e.message}`));
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/offline-node.png` });
  const nodeSays = await page.evaluate(() => document.querySelector("#hostmeta").textContent);
  errors.splice(seenNode);
  if (!/unreachable/.test(nodeSays)) errors.push(`offline node view: the header does not say the hub is unreachable (${nodeSays})`);
  await ctx.setOffline(false);

  const sheet = await ctx.newPage();
  await sheet.setViewportSize({ width: 1600, height: 1000 });
  for (const view of Object.keys(shots)) for (let i = 0; i < shots[view].length; i += 10) {
    await sheet.setContent(`<body style="margin:0;background:#888;font:14px sans-serif;display:grid;grid-template-columns:repeat(4,1fr);gap:4px;padding:4px">`
      + shots[view].slice(i, i + 10).map(([t, b]) => `<figure style="margin:0"><img style="width:100%" src="data:image/png;base64,${b}">`
        + `<figcaption style="background:#fff">${t}</figcaption></figure>`).join("") + "</body>");
    await sheet.screenshot({ path: `${out}/sheet-${view}-${i / 10 + 1}.png`, fullPage: true });
  }
  await browser.close();
  if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
  console.log(`screenshots in ${out}: no page errors`);
})().catch((e) => {
  // a page error usually makes a later step time out: show it first
  console.error([...errors, String(e)].join("\n"));
  process.exit(1);
});
