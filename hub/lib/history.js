// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/*
 * History (spec 7): each snapshot becomes named series (cpu, mem, net.rx, ...);
 * each series is one ring file under <dir>/<node-id>/ of Float32 points:
 *   T1  1 minute,   24 h (1,440)    avg, min, max
 *   T2 10 minutes,   7 d (1,008)    avg, min, max
 *   T3  1 hour,     90 d (2,160)    avg, min, max
 * Container series (ctr.*) keep T1 averages only. A point no data reached is
 * NaN: a gap. The current minute stays in memory; flush() writes it (every
 * minute, and on SIGTERM), merged with what the file held for it before a restart. T2 and T3 points are recomputed from T1's minutes
 * each time a minute is written, so they need no state of their own.
 *
 * File: a 32-byte header ("SVH1", tiers, fields, then each tier's last written
 * index as a 32-bit integer, -1 for none), then each tier's points.
 *   createHistory(dir, { now, log, maxSeries }) → { add(node, values), flush(), query(node, series, range),
 *                                   series(node), remove(node), sweep(knownIds), dir }
 *   seriesOf(view) → { name: number } for the series a snapshot's view gives
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MIN = 60000;
const TIERS = [{ step: 1, len: 1440 }, { step: 10, len: 1008 }, { step: 60, len: 2160 }];   // steps in minutes
const RANGES = { "1h": [0, 60], "24h": [0, 1440], "7d": [1, 1008], "30d": [2, 720], "90d": [2, 2160] };
const HEADER = 32;
const SWEEP_MIN = 90 * 1440;
const NODE_RE = /^[a-z2-7]{12}$/;
const MAX_SERIES = 600;   // per node: a churning or hostile node cannot fill the disk (threat model)
const round3 = (x) => (x === null ? null : Math.round(x * 1000) / 1000);
const finite = (v) => typeof v === "number" && Number.isFinite(v);

// a disk's name in its series: its mount, unless the snapshot cut it (MOUNT_CUT characters
// kept), where two mounts may read the same; then a short hash of the disk's source and
// device follows it ("/srv/very/long~1a2b3c4d"). Shorter mounts keep the names they had.
const MOUNT_CUT = 128;
function mountName(d) {
  if (typeof d.mount !== "string" || d.mount.length < MOUNT_CUT) return d.mount;
  const h = crypto.createHash("sha256").update(JSON.stringify([d.mount, d.source, d.device])).digest("hex").slice(0, 8);
  return d.mount + "~" + h;
}

function seriesOf(v) {
  const out = {};
  const put = (k, x) => { if (finite(x)) out[k] = x; };
  const c = v.cpu || {}, m = v.mem || {};
  put("cpu", c.usage); put("iowait", c.iowait);
  put("load1", Array.isArray(c.load) ? c.load[0] : undefined);
  if (finite(m.total) && m.total > 0) put("mem", Math.round((m.used * 1000) / m.total) / 10);
  if (finite(m.swapTotal) && m.swapTotal > 0) put("swap", Math.round((m.swapUsed * 1000) / m.swapTotal) / 10);
  put("temp", v.temp && v.temp.package);
  for (const r of ["cpu", "mem", "io"]) put("psi." + r, v.pressure && v.pressure[r] && v.pressure[r].some);
  if (v.net) { put("net.rx", v.net.rateRx); put("net.tx", v.net.rateTx); }
  for (const d of v.disks || []) if (d.mounted !== false) put(`disk.${mountName(d)}.used`, d.pct);
  for (const d of v.io || []) { put(`io.${d.device}.read`, d.readRate); put(`io.${d.device}.write`, d.writeRate); }
  for (const d of v.docker || []) { put(`ctr.${d.name}.cpu`, d.cpu); put(`ctr.${d.name}.mem`, d.mem); }
  return out;
}

// a series' file name: the name percent-encoded, so "/" and ".." never leave the directory. A
// name too long for a file system, or with a broken character (an emoji cut in two), is
// hashed instead, its real name kept beside it in a .name file.
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
function fileOf(name) {
  if (!LONE.test(name)) {
    const enc = encodeURIComponent(name).replace(/\./g, "%2E");
    if (enc.length <= 200) return enc + ".ring";
  }
  return "h-" + crypto.createHash("sha256").update(JSON.stringify(name)).digest("hex").slice(0, 32) + ".ring";
}
const hashed = (file) => file.startsWith("h-");
const shapeOf = (name) => (name.startsWith("ctr.") ? { tiers: 1, fields: 1 } : { tiers: 3, fields: 3 });
// does the series keep this range? container series keep only the 1-minute ring (24 h)
const keeps = (name, range) => RANGES[range][0] < shapeOf(name).tiers;

function createHistory(dir, { now = Date.now, log = null, maxSeries = MAX_SERIES } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const open = new Map();   // "node series" -> current minute { minute, sum, n, min, max }
  const nodeDir = (node) => path.join(dir, node);
  const warn = (event, fields) => { if (log) log.warn(event, fields); };
  const failing = new Set();   // series whose last write failed: logged once until one succeeds
  const known = new Map();     // node -> Set of its series' file names, and whether the cap was logged
  function namesOf(node) {
    let k = known.get(node);
    if (!k) {
      let files = [];
      try { files = fs.readdirSync(nodeDir(node)).filter((f) => f.endsWith(".ring")); } catch (_) { /* none yet */ }
      k = { files: new Set(files), capped: false };
      known.set(node, k);
    }
    return k;
  }
  // may this node take this series? a new one only below the cap (logged once when reached)
  function admit(node, name) {
    const k = namesOf(node), file = fileOf(name);
    if (k.files.has(file)) return true;
    if (k.files.size < maxSeries) return true;
    if (!k.capped) { k.capped = true; warn("history.series_cap", { node, max: maxSeries }); }
    return false;
  }

  function offsets(shape) {
    const out = []; let at = HEADER;
    for (let t = 0; t < shape.tiers; t++) { out.push(at); at += TIERS[t].len * shape.fields * 4; }
    return { at: out, size: at };
  }
  // a fresh file of gaps, written whole and renamed into place (never seen half-made)
  function create(file, shape, name) {
    const { size } = offsets(shape);
    const buf = Buffer.alloc(size);
    buf.write("SVH1", 0, "latin1"); buf.writeUInt8(shape.tiers, 4); buf.writeUInt8(shape.fields, 5);
    for (let t = 0; t < 3; t++) buf.writeInt32LE(-1, 8 + 4 * t);
    new Float32Array(buf.buffer, buf.byteOffset + HEADER, (size - HEADER) / 4).fill(NaN);
    if (hashed(path.basename(file))) fs.writeFileSync(file.slice(0, -5) + ".name", JSON.stringify(name));
    fs.writeFileSync(file + ".tmp", buf);
    fs.renameSync(file + ".tmp", file);
  }
  // a file this module wrote, whole: the magic, its shape and its size (buf: at least its header)
  const headerOk = (buf, shape, size) => size === offsets(shape).size && buf.length >= HEADER && buf.toString("latin1", 0, 4) === "SVH1"
    && buf.readUInt8(4) === shape.tiers && buf.readUInt8(5) === shape.fields;
  // the last minute a ring file's T1 got (its header)
  function lastMinute(file) {
    const hdr = Buffer.alloc(HEADER), fd = fs.openSync(file, "r");
    try { fs.readSync(fd, hdr, 0, HEADER, 0); } finally { fs.closeSync(fd); }
    return hdr.readInt32LE(8);
  }
  // a sound file's header, or null for a torn or foreign one
  function header(fd, shape) {
    const hdr = Buffer.alloc(HEADER);
    return fs.readSync(fd, hdr, 0, HEADER, 0) === HEADER && headerOk(hdr, shape, fs.fstatSync(fd).size) ? hdr : null;
  }
  // indices [from, to) of a ring of len slots (the last len of them) as at most two runs of
  // slots side by side: fn(slot, run, i), i the run's first index
  function eachRun(len, from, to, fn) {
    for (let i = Math.max(from, to - len); i < to;) {
      const slot = i % len, run = Math.min(to - i, len - slot);
      fn(slot, run, i);
      i += run;
    }
  }
  // gaps for indices [from, to) of a tier, in at most two writes (the ring may wrap)
  function fillGaps(fd, shape, off, tier, from, to) {
    const f = shape.fields;
    eachRun(TIERS[tier].len, from, to, (slot, run) => {
      const b = Buffer.alloc(run * f * 4);
      new Float32Array(b.buffer, b.byteOffset, run * f).fill(NaN);
      fs.writeSync(fd, b, 0, b.length, off.at[tier] + slot * f * 4);
    });
  }
  // the points of indices [from, to) of a tier (within its last len), in at most two reads
  function readSpan(fd, shape, off, tier, from, to) {
    const f = shape.fields, buf = Buffer.alloc((to - from) * f * 4);
    eachRun(TIERS[tier].len, from, to, (slot, run, i) => fs.readSync(fd, buf, (i - from) * f * 4, run * f * 4, off.at[tier] + slot * f * 4));
    return buf;
  }
  // the point at byte at of buf: [avg, min, max] (fields 1 keep the average: [avg, avg, avg])
  function decodePoint(buf, at, f) {
    const a = buf.readFloatLE(at);
    return f === 3 ? [a, buf.readFloatLE(at + 4), buf.readFloatLE(at + 8)] : [a, a, a];
  }
  function writePoint(fd, shape, off, tier, idx, p) {
    const f = shape.fields, b = Buffer.alloc(4 * f);
    for (let i = 0; i < f; i++) b.writeFloatLE(p[i], 4 * i);
    fs.writeSync(fd, b, 0, b.length, off.at[tier] + ((idx % TIERS[tier].len) * f) * 4);
  }
  // write index idx of a tier: the points between the last one and it become gaps. An
  // index at or before last - len (the clock went back past the ring, after a jump
  // ahead) starts the tier over, so time reads right again at once.
  function put(fd, shape, off, hdr, tier, idx, p) {
    const len = TIERS[tier].len;
    let last = hdr.readInt32LE(8 + 4 * tier);
    if (last >= 0 && idx <= last - len) { fillGaps(fd, shape, off, tier, 0, len); last = -1; }
    if (last >= 0 && idx > last + 1) fillGaps(fd, shape, off, tier, last + 1, idx);
    writePoint(fd, shape, off, tier, idx, p);
    if (idx > last) { hdr.writeInt32LE(idx, 8 + 4 * tier); fs.writeSync(fd, hdr, 8 + 4 * tier, 4, 8 + 4 * tier); }
  }
  // an open minute's prior, read once: the T1 point the file held for that minute before
  // this process wrote it (a hub restart within the minute), or null
  function seedPrior(fd, shape, off, hdr, cur) {
    if (cur.prior !== undefined) return;
    const last1 = hdr.readInt32LE(8), m = cur.minute;
    const q = m <= last1 && m > last1 - TIERS[0].len ? decodePoint(readSpan(fd, shape, off, 0, m, m + 1), 0, shape.fields) : null;
    cur.prior = q && !Number.isNaN(q[0]) ? q : null;
  }
  // an open minute's point: [avg, min, max]. What a file held for that minute before this
  // process first wrote it (written before a restart) counts for the part of the minute
  // before this process's first sample.
  function pointOf(cur) {
    const avg = cur.sum / cur.n, prior = cur.prior;
    if (!prior) return [avg, cur.min, cur.max];
    const before = Math.min(1, Math.max(0, cur.t0 / MIN - cur.minute));
    return [prior[0] * before + avg * (1 - before), Math.min(prior[1], cur.min), Math.max(prior[2], cur.max)];
  }
  // an open minute into T1, then T2 and T3 recomputed from T1's minutes in their buckets
  function writeMinute(node, name, cur) {
    const minute = cur.minute;
    if (!admit(node, name)) return;
    fs.mkdirSync(nodeDir(node), { recursive: true });
    const file = path.join(nodeDir(node), fileOf(name)), shape = shapeOf(name), off = offsets(shape);
    if (!fs.existsSync(file)) create(file, shape, name);
    let fd = fs.openSync(file, "r+");
    try {
      // a torn or foreign file (a crash while it was made, a full disk) is made again
      let hdr = header(fd, shape);
      if (!hdr) { fs.closeSync(fd); create(file, shape, name); fd = fs.openSync(file, "r+"); hdr = header(fd, shape); }
      namesOf(node).files.add(path.basename(file));
      seedPrior(fd, shape, off, hdr, cur);
      put(fd, shape, off, hdr, 0, minute, pointOf(cur));
      const last1 = hdr.readInt32LE(8);
      for (let t = 1; t < shape.tiers; t++) {
        const step = TIERS[t].step, b = Math.floor(minute / step);
        // the bucket's minutes T1 still holds, in at most two reads
        const from = Math.max(b * step, last1 - TIERS[0].len + 1), to = Math.min((b + 1) * step, last1 + 1);
        let sum = 0, n = 0, lo = Infinity, hi = -Infinity;
        const span = from < to ? readSpan(fd, shape, off, 0, from, to) : null;
        for (let j = 0; j < to - from; j++) {
          const q = decodePoint(span, j * shape.fields * 4, shape.fields);
          if (Number.isNaN(q[0])) continue;
          sum += q[0]; n++; lo = Math.min(lo, q[1]); hi = Math.max(hi, q[2]);
        }
        put(fd, shape, off, hdr, t, b, n ? [sum / n, lo, hi] : [NaN, NaN, NaN]);
      }
    } finally { fs.closeSync(fd); }
  }
  function removeNode(node) {
    if (!NODE_RE.test(node)) return;
    for (const key of open.keys()) if (key.startsWith(node + " ")) open.delete(key);
    known.delete(node);
    fs.rmSync(nodeDir(node), { recursive: true, force: true });
  }

  // write one open minute; a series that cannot be written (EACCES, ENOSPC...) is logged
  // once and never stops the others
  function close(key, cur) {
    const [node, name] = [key.slice(0, 12), key.slice(13)];
    try {
      writeMinute(node, name, cur);
      failing.delete(key);
    } catch (e) {
      if (!failing.has(key)) { failing.add(key); warn("history.write_failed", { node, series: name, error: e.code || String(e) }); }
    }
  }

  return {
    dir,
    add(node, values) {
      if (!NODE_RE.test(node)) return;
      const t = now(), minute = Math.floor(t / MIN);
      for (const [name, v] of Object.entries(values)) {
        if (!finite(v)) continue;
        const key = node + " " + name;
        let cur = open.get(key);
        if (cur && cur.minute !== minute) { close(key, cur); cur = null; }
        if (!cur && !admit(node, name)) continue;   // past the node's cap: a new name is left out
        // prior: what the file held for this minute before this process wrote it, read once
        if (!cur) { cur = { minute, t0: t, sum: 0, n: 0, min: v, max: v, prior: undefined }; open.set(key, cur); }
        cur.sum += v; cur.n++; cur.min = Math.min(cur.min, v); cur.max = Math.max(cur.max, v);
      }
    },
    // write every open minute: the closed ones for good, the current one as it stands
    flush() {
      const minute = Math.floor(now() / MIN);
      for (const [key, cur] of open) {
        close(key, cur);
        if (cur.minute < minute) open.delete(key);
      }
    },
    query(node, name, range) {
      if (!NODE_RE.test(node) || !Object.prototype.hasOwnProperty.call(RANGES, range)) return null;
      const [tier, count] = RANGES[range], shape = shapeOf(name);
      if (tier >= shape.tiers) return null;   // keeps(name, range)
      const cur = open.get(node + " " + name);
      const off = offsets(shape), step = TIERS[tier].step, len = TIERS[tier].len, f = shape.fields;
      const end = Math.floor(now() / MIN / step), from = end - count + 1;
      // only the points asked for are read: indices [lo, hi) of the tier, into span
      let fd, span = null, lo = 0, hi = 0;
      try { fd = fs.openSync(path.join(nodeDir(node), fileOf(name)), "r"); } catch (_) { if (!cur) return null; }
      if (fd !== undefined) {
        try {
          const hdr = header(fd, shape);
          // a torn or foreign file answers like a missing one (the next write makes it again)
          if (!hdr && !cur) return null;
          if (hdr) {
            const last = hdr.readInt32LE(8 + 4 * tier);
            if (last >= 0) { lo = Math.max(from, last - len + 1); hi = Math.min(end, last) + 1; }
            if (lo < hi) span = readSpan(fd, shape, off, tier, lo, hi);
            if (cur) seedPrior(fd, shape, off, hdr, cur);
          }
        } finally { fs.closeSync(fd); }
      }
      const points = [];
      for (let i = from; i <= end; i++) {
        let p = [null, null, null];
        // the minute in progress, from memory (1-minute ranges)
        if (tier === 0 && cur && cur.minute === i) {
          p = pointOf(cur);
          if (f === 1) p = [p[0], p[0], p[0]];   // a container series keeps averages
        }
        else if (span && i >= lo && i < hi) {
          const q = decodePoint(span, (i - lo) * f * 4, f);
          if (!Number.isNaN(q[0])) p = q;
        }
        points.push([(i * step * MIN) / 1000, round3(p[0]), round3(p[1]), round3(p[2])]);
      }
      return { step: step * 60, points };
    },
    series(node) {
      if (!NODE_RE.test(node)) return [];
      const names = new Set();
      let files = [];
      try { files = fs.readdirSync(nodeDir(node)).filter((f) => f.endsWith(".ring")); } catch (_) { /* none written yet */ }
      for (const f of files) {
        if (!hashed(f)) { names.add(decodeURIComponent(f.slice(0, -5))); continue; }
        try { names.add(JSON.parse(fs.readFileSync(path.join(nodeDir(node), f.slice(0, -5) + ".name"), "utf8"))); } catch (_) { /* nameless */ }
      }
      for (const key of open.keys()) if (key.startsWith(node + " ")) names.add(key.slice(13));
      return [...names];
    },
    remove: removeNode,
    // a series no data reached for 90 days goes (a removed disk or container), and so
    // does the history of a node no longer known (revoked with servitals-ctl). A file or
    // a node that cannot be read is logged and skipped, never stops the sweep.
    sweep(alive) {
      const minute = Math.floor(now() / MIN);
      let nodes = [];
      try { nodes = fs.readdirSync(dir).filter((n) => NODE_RE.test(n)); } catch (_) { return; }
      const skip = (node, e) => warn("history.sweep_failed", { node, error: e.code || String(e) });
      for (const node of nodes) {
        let files;
        try {
          if (alive && !alive.has(node)) { removeNode(node); continue; }
          files = fs.readdirSync(nodeDir(node)).filter((x) => x.endsWith(".ring"));
        } catch (e) { skip(node, e); continue; }
        for (const f of files) {
          const file = path.join(nodeDir(node), f);
          try {
            if (minute - lastMinute(file) <= SWEEP_MIN) continue;
            fs.rmSync(file, { force: true });
            fs.rmSync(file.slice(0, -5) + ".name", { force: true });
            if (known.has(node)) known.get(node).files.delete(f);
          } catch (e) { skip(node, e); }
        }
      }
    },
  };
}

module.exports = { createHistory, seriesOf, keeps, RANGES };
