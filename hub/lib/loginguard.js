// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
/*
 * Login failures and bans. Both are keyed by addressKey: IPv4 as is, IPv6 by its
 * /64, so a host that owns a whole /64 gets MAX_FAILS guesses, not MAX_FAILS per
 * address. They live in memory, are loaded at start and again whenever the file
 * changes (servitals-ctl unban rewrites bans.json), and are written through
 * atomically on every change. Each file holds at most MAX_ENTRIES keys: expired
 * entries go first, then the oldest, and the hub logs it.
 *
 * Old files keyed by an exact IPv6 address are read as their /64.
 *
 * Slow-down: once SLOW_FAILS counted failures (all addresses together) fall within
 * SLOW_WINDOW_MS, counted guesses are refused unchecked ({ slow }) until the oldest of
 * them ages out. Not counted guesses (whitelisted LAN clients) are never refused.
 */
const fs = require("fs");
const { addressKey } = require("./clientip");
const { writeFileAtomic } = require("./fsutil");

const FAIL_WINDOW_MS = 24 * 3600e3;   // a failure counts for a day
const MAX_ENTRIES = 10000;
const SLOW_FAILS = 30, SLOW_WINDOW_MS = 60e3;
const WRONG_DELAY_MS = 800;           // a wrong guess waits (slow brute force)

// a JSON object file held as a Map, parsed again only when it changed on disk;
// toMap reads the parsed object (old keys become address keys)
function jsonFile(file, toMap, onLoad) {
  let sig = null, data = new Map();
  const stat = () => { try { const s = fs.statSync(file); return `${s.ino}:${s.size}:${s.mtimeMs}`; } catch { return "-"; } };
  const f = {
    get() {
      const s = stat();
      if (s !== sig) {
        sig = s;
        let raw = {};
        try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* missing or broken: empty */ }
        data = toMap(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {});
        onLoad(f, data);
      }
      return data;
    },
    save() {
      writeFileAtomic(file, JSON.stringify(Object.fromEntries(data)) + "\n");
      sig = stat();
    },
  };
  return f;
}

// entries by address key; two old exact IPv6 entries of one /64 become one (merge decides how)
function rekeyed(raw, merge) {
  const out = new Map();
  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== "object") continue;
    const key = addressKey(k), had = out.get(key);
    out.set(key, had ? merge(had, v) : v);
  }
  return out;
}
const mergeBans = (a, b) => ({
  at: Math.min(a.at || 0, b.at || 0),
  until: a.until && b.until ? Math.max(a.until, b.until) : 0,   // permanent wins
  fails: Math.max(a.fails || 0, b.fails || 0),
});
const mergeFails = (a, b) => ({ n: (a.n || 0) + (b.n || 0), last: Math.max(a.last || 0, b.last || 0) });

function createLoginGuard({
  bansFile, failsFile, maxFails, banMs, log,
  now = Date.now, maxEntries = MAX_ENTRIES, slowFails = SLOW_FAILS, slowWindowMs = SLOW_WINDOW_MS,
  wrongDelayMs = WRONG_DELAY_MS,
}) {
  const banExpired = (b, t) => !!b.until && t > b.until;
  const failExpired = (f, t) => !(t - (f.last || 0) < FAIL_WINDOW_MS);
  const banAge = (b) => b.at || 0, failAge = (f) => f.last || 0;

  // over the cap: drop expired entries, then the oldest, down to 90% (not one at every
  // write); true when it dropped some
  function trim(map, expired, age, what) {
    if (map.size <= maxEntries) return false;
    const t = now(), keep = Math.floor(maxEntries * 0.9), before = map.size;
    for (const [k, v] of map) if (expired(v, t)) map.delete(k);
    if (map.size > keep) {
      const oldest = [...map].sort((x, y) => age(x[1]) - age(y[1])).slice(0, map.size - keep);
      for (const [k] of oldest) map.delete(k);
    }
    log.warn("auth.state_trimmed", { file: what, dropped: before - map.size, cap: maxEntries });
    return true;
  }
  // a file over the cap (an old one, or a hand edit) is trimmed as it is read
  const bansF = jsonFile(bansFile, (raw) => rekeyed(raw, mergeBans),
    (f, m) => { if (trim(m, banExpired, banAge, "bans")) f.save(); });
  const failsF = jsonFile(failsFile, (raw) => rekeyed(raw, mergeFails),
    (f, m) => { if (trim(m, failExpired, failAge, "fails")) f.save(); });
  const checking = new Map();   // key -> guesses still being checked: a burst counts them up front
  const recent = [];            // times of the last slowFails counted failures
  let slowLogged = false;

  // ip is null when the address did not parse: no identity, never banned or counted
  function banInfo(ip) {
    if (!ip) return null;
    const bans = bansF.get(), key = addressKey(ip), b = bans.get(key);
    if (!b) return null;
    if (banExpired(b, now())) { bans.delete(key); bansF.save(); return null; }
    return b;
  }

  function failsOf(key) {
    const f = failsF.get().get(key);
    return f && !failExpired(f, now()) ? f.n || 0 : 0;
  }

  const slowedDown = () => recent.length >= slowFails && now() - recent[0] < slowWindowMs;

  function recordFail(key) {
    const t = now();
    recent.push(t);
    if (recent.length > slowFails) recent.shift();
    if (slowedDown() && !slowLogged) {
      slowLogged = true;
      log.warn("auth.slowdown", { fails: slowFails, window_s: slowWindowMs / 1000 });
    }
    const n = failsOf(key) + 1, fails = failsF.get();
    if (n >= maxFails) {
      const bans = bansF.get();
      bans.set(key, { at: t, until: banMs > 0 ? t + banMs : 0, fails: n });
      trim(bans, banExpired, banAge, "bans");
      bansF.save();
      if (fails.delete(key)) failsF.save();
      return { banned: true, remaining: 0 };
    }
    for (const [k, v] of fails) if (failExpired(v, t)) fails.delete(k);
    fails.set(key, { n, last: t });
    trim(fails, failExpired, failAge, "fails");
    failsF.save();
    return { banned: false, remaining: maxFails - n };
  }

  function clearFails(key) {
    if (failsF.get().delete(key)) failsF.save();
  }

  // one password guess (login, or the current password on /__ctl/account). A counted one
  // (not whitelisted, with an address) is refused once its address key has no tries left,
  // guesses still being checked included, so a burst gets no more than maxFails, and while
  // the hub is slowed down; a wrong one waits, then counts toward a ban.
  // { slow } | { limited } | { busy } | { ok: true } | { ok: false, remaining } | { ok: false, ban: "now" | "earlier", info }
  async function guess(ip, counted, check) {
    const key = counted ? addressKey(ip) : null;
    if (counted) {
      if (slowedDown()) return { slow: true };
      slowLogged = false;
      if (maxFails - failsOf(key) - (checking.get(key) || 0) <= 0) return { limited: true };
      checking.set(key, (checking.get(key) || 0) + 1);
    }
    try {
      const ok = await check();
      if (ok === null) return { busy: true };
      // another guess of the same burst may have banned this address meanwhile
      const bannedNow = counted && banInfo(ip);
      if (ok && !bannedNow) { if (counted) clearFails(key); return { ok: true }; }
      await new Promise((r) => setTimeout(r, wrongDelayMs));
      if (!counted) return { ok: false };
      if (bannedNow) return { ok: false, ban: "earlier", info: bannedNow };
      const r = recordFail(key);
      return r.banned ? { ok: false, ban: "now", info: banInfo(ip) || {} } : { ok: false, remaining: r.remaining };
    } finally {
      if (counted) {
        const n = checking.get(key) - 1;
        if (n > 0) checking.set(key, n); else checking.delete(key);
      }
    }
  }

  return { banInfo, guess };
}

module.exports = { createLoginGuard, FAIL_WINDOW_MS, MAX_ENTRIES, SLOW_FAILS, SLOW_WINDOW_MS };
