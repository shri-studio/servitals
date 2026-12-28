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
 * Slow-down: once slowFails counted failures (all addresses together; LOGIN_SLOWDOWN,
 * 0: off) fall within SLOW_WINDOW_MS, counted guesses are refused unchecked ({ slow })
 * until the oldest of them ages out. A steady attacker keeps remote logins refused this
 * way: the price of a global cap. Not counted guesses (whitelisted LAN clients) never are.
 */
const fs = require("fs");
const { addressKey } = require("./clientip");
const { writeFileAtomic } = require("./fsutil");

const FAIL_WINDOW_MS = 24 * 3600e3;   // a failure counts for a day
const MAX_ENTRIES = 10000;
const SLOW_FAILS = 30, SLOW_WINDOW_MS = 60e3;
const WRONG_DELAY_MS = 800;           // a wrong guess waits (slow brute force)

// entries by address key; two old exact IPv6 entries of one /64 become one (merge decides
// how). changed: some key was not an address key yet
function rekeyed(raw, merge) {
  const map = new Map();
  let changed = false;
  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== "object") { changed = true; continue; }
    const key = addressKey(k), had = map.get(key);
    if (key !== k) changed = true;
    map.set(key, had ? merge(had, v) : v);
  }
  return { map, changed };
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
  // a JSON object file held as a Map of address key -> entry, parsed again only when it
  // changed on disk (a file that does not parse keeps the last good copy, and is not
  // written over until it parses again). Over the cap,
  // expired entries go, then the oldest, down to 90% (not one at every write). A file
  // read with old keys or over the cap is written back.
  function store(file, { merge, expired, age, name }) {
    let sig = null, data = new Map(), broken = false;
    const stat = () => { try { const s = fs.statSync(file); return `${s.ino}:${s.size}:${s.mtimeMs}`; } catch { return "-"; } };
    function save() {
      if (broken) return;   // a hand edit that does not parse is left for its author to fix
      writeFileAtomic(file, JSON.stringify(Object.fromEntries(data)) + "\n");
      sig = stat();
    }
    function trim() {
      if (data.size <= maxEntries) return false;
      const t = now(), keep = Math.floor(maxEntries * 0.9), before = data.size;
      for (const [k, v] of data) if (expired(v, t)) data.delete(k);
      if (data.size > keep) {
        const oldest = [...data].sort((x, y) => age(x[1]) - age(y[1])).slice(0, data.size - keep);
        for (const [k] of oldest) data.delete(k);
      }
      log.warn("auth.state_trimmed", { file: name, dropped: before - data.size, cap: maxEntries });
      return true;
    }
    function get() {
      const s = stat();
      if (s === sig) return data;
      sig = s;
      let raw;
      try { raw = s === "-" ? {} : JSON.parse(fs.readFileSync(file, "utf8")); }
      catch (e) {
        if (!broken) log.warn("auth.state_unreadable", { file: name, error: e.message.slice(0, 100), hint: "fix it: until then changes are kept in memory only" });
        broken = true;
        return data;
      }
      broken = false;
      const r = rekeyed(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}, merge);
      data = r.map;
      if (trim() || r.changed) save();
      return data;
    }
    return {
      get,
      set(key, v) { get().set(key, v); trim(); save(); },
      delete(key) { if (get().delete(key)) save(); },
    };
  }
  const banExpired = (b, t) => !!b.until && t > b.until;
  const failExpired = (f, t) => !(t - (f.last || 0) < FAIL_WINDOW_MS);
  // over the cap timed bans go before permanent ones, each oldest first: filling the file
  // with fresh bans frees the earliest permanent ones last
  const banAge = (b) => (b.until ? 0 : 2 ** 50) + (b.at || 0);
  const bansF = store(bansFile, { merge: mergeBans, expired: banExpired, age: banAge, name: "bans" });
  const failsF = store(failsFile, { merge: mergeFails, expired: failExpired, age: (f) => f.last || 0, name: "fails" });
  const checking = new Map();   // key -> guesses still being checked: a burst counts them up front
  const recent = [];            // times of the last slowFails counted failures
  let slowLogged = false;

  // ip is null when the address did not parse: no identity, never banned or counted
  function banInfo(ip) {
    if (!ip) return null;
    const key = addressKey(ip), b = bansF.get().get(key);
    if (!b) return null;
    if (banExpired(b, now())) { bansF.delete(key); return null; }
    return b;
  }

  function failsOf(key) {
    const f = failsF.get().get(key);
    return f && !failExpired(f, now()) ? f.n || 0 : 0;
  }

  const slowedDown = () => slowFails > 0 && recent.length >= slowFails && now() - recent[0] < slowWindowMs;

  function recordFail(key) {
    const t = now();
    recent.push(t);
    if (recent.length > slowFails) recent.shift();
    if (slowedDown() && !slowLogged) {
      slowLogged = true;
      log.warn("auth.slowdown", { fails: slowFails, window_s: slowWindowMs / 1000 });
    }
    const n = failsOf(key) + 1;
    if (n >= maxFails) {
      const ban = { at: t, until: banMs > 0 ? t + banMs : 0, fails: n };
      bansF.set(key, ban);
      failsF.delete(key);
      return { ban };
    }
    failsF.set(key, { n, last: t });   // expired ones stay until the cap: failsOf ignores them
    return { remaining: maxFails - n };
  }

  // one password guess (login, or the current password on /__ctl/account). A counted one
  // (not whitelisted, with an address) is refused once its address key has no tries left,
  // guesses still being checked included, so a burst gets no more than maxFails, and while
  // the hub is slowed down (slow); a wrong one waits, then counts toward a ban.
  // { limited, slow? } | { busy } | { ok: true } | { ok: false, remaining } | { ok: false, ban: "now" | "earlier", info }
  async function guess(ip, counted, check) {
    const key = counted ? addressKey(ip) : null;
    if (counted) {
      if (slowedDown()) return { limited: true, slow: true };
      slowLogged = false;
      if (maxFails - failsOf(key) - (checking.get(key) || 0) <= 0) return { limited: true };
      checking.set(key, (checking.get(key) || 0) + 1);
    }
    try {
      const ok = await check();
      if (ok === null) return { busy: true };
      // another guess of the same burst may have banned this address meanwhile
      const bannedNow = counted && banInfo(ip);
      if (ok && !bannedNow) { if (counted) failsF.delete(key); return { ok: true }; }
      await new Promise((r) => setTimeout(r, wrongDelayMs));
      if (!counted) return { ok: false };
      if (bannedNow) return { ok: false, ban: "earlier", info: bannedNow };
      const r = recordFail(key);
      return r.ban ? { ok: false, ban: "now", info: r.ban } : { ok: false, remaining: r.remaining };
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
