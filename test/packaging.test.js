// SPDX-License-Identifier: AGPL-3.0-or-later
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { tmp } = require("./helpers/tmp");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const lines = (text) => text.split("\n").map((l) => l.trim());

// spec section 13.2, plus the tightening from sub-project 3 (systemd-analyze
// security rates both units 2.0 or lower; debian/tests/smoke checks that)
const HARDENING = [
  "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=read-only", "PrivateTmp=yes",
  "ProtectKernelTunables=yes", "ProtectControlGroups=yes", "RestrictSUIDSGID=yes",
  "LockPersonality=yes", "Restart=on-failure",
  "PrivateDevices=yes", "ProtectKernelModules=yes", "ProtectKernelLogs=yes", "ProtectClock=yes",
  "ProtectHostname=yes", "RestrictNamespaces=yes", "RestrictRealtime=yes", "CapabilityBoundingSet=",
  "AmbientCapabilities=", "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
  "SystemCallArchitectures=native", "SystemCallFilter=@system-service",
];

for (const [unit, user, state] of [["servitals.service", "_servitals", "servitals"],
                                   ["servitals-agent.service", "_servitals-agent", "servitals-agent"]]) {
  test(`${unit} carries the hardening set`, () => {
    const l = lines(read(`debian/${unit}`));
    for (const want of [...HARDENING, `User=${user}`, `StateDirectory=${state}`]) {
      assert.ok(l.includes(want), `${unit}: missing ${want}`);
    }
  });
}

test("the hub keeps writable code pages for Node's JIT; the bash agent does not need them", () => {
  assert.ok(!lines(read("debian/servitals.service")).some((x) => x.startsWith("MemoryDenyWriteExecute")));
  assert.ok(lines(read("debian/servitals-agent.service")).includes("MemoryDenyWriteExecute=yes"));
});

test("the hub unit may write only its state directory and hides other processes", () => {
  const l = lines(read("debian/servitals.service"));
  for (const want of ["ReadWritePaths=/var/lib/servitals", "ProtectProc=invisible", "ProcSubset=pid"]) {
    assert.ok(l.includes(want), want);
  }
});

test("the agent unit waits for credentials and never loads them into its environment", () => {
  const l = lines(read("debian/servitals-agent.service"));
  assert.ok(l.includes("ConditionPathExists=/etc/servitals/agent-credentials.env"));
  assert.ok(!l.some((x) => x.startsWith("EnvironmentFile=") && x.includes("credentials")));
  assert.ok(!l.some((x) => x.startsWith("ProtectProc") || x.startsWith("ProcSubset")),
    "the agent reads /proc/1/mountinfo and /proc/stat");
});

test("sysusers files declare the two system users", () => {
  assert.match(read("debian/servitals.sysusers"), /^u _servitals - "servitals hub" \/var\/lib\/servitals$/m);
  assert.match(read("debian/servitals-agent.sysusers"), /^u _servitals-agent - "servitals agent" \/var\/lib\/servitals-agent$/m);
});

test("default env files", () => {
  assert.match(read("packaging/etc/hub.env"), /^PORT=20002$/m);
  assert.match(read("packaging/etc/hub.env"), /^# AUTH_PASS_HASH=/m);
  assert.match(read("packaging/etc/agent.env"), /^INTERVAL=60$/m);
});

test("each package has a man page for each command", () => {
  assert.deepStrictEqual(read("debian/servitals.manpages").trim().split("\n"), ["man/servitals.8", "man/servitals-ctl.1"]);
  assert.deepStrictEqual(read("debian/servitals-agent.manpages").trim().split("\n"), ["man/servitals-agent.1"]);
});

test("maintainer scripts keep the debhelper token and never chown recursively", () => {
  for (const f of ["debian/servitals.postinst", "debian/servitals.postrm", "debian/servitals-agent.postinst", "debian/servitals-agent.postrm"]) {
    const s = read(f);
    assert.match(s, /^#DEBHELPER#$/m, f);
    assert.doesNotMatch(s, /chown\s+-R/, f);
  }
});

test("review: purge also removes the state copies a restore leaves next to the state dir (they hold secrets)", () => {
  const purge = read("debian/servitals.postrm").split("\n").filter((l) => /^\s*rm -rf/.test(l)).join("\n");
  assert.match(purge, /\/var\/lib\/servitals\.before-restore-\*/);
  assert.match(purge, /\/var\/lib\/servitals\.restore-\*/);
});

test("review: restore and purge agree on which agent reports to this host (one HUB_URL pattern, kept in step by hand)", () => {
  const pattern = (f) => (/grep -Eq '(\^HUB_URL=[^']+)'/.exec(read(f)) || [])[1];
  assert.ok(pattern("debian/servitals.postrm"));
  assert.strictEqual(pattern("bin/servitals-ctl"), pattern("debian/servitals.postrm"));
});

test("review: root follows no link the hub's user can plant in /var/lib/servitals when it installs or upgrades", () => {
  const postinst = read("debian/servitals.postinst");
  for (const l of postinst.split("\n").filter((x) => /\bchown\b/.test(x) && /var\/lib\/servitals/.test(x))) {
    assert.match(l, /chown -h /, l.trim());
  }
  // local-agent.env is copied to /etc only when it is a plain file (a link could name /etc/shadow)
  for (const f of ["debian/servitals.postinst", "packaging/install-local.sh"]) {
    assert.match(read(f), /\[ ! -L \/var\/lib\/servitals\/local-agent\.env \]/, f);
  }
});

test("shell scripts parse", () => {
  for (const f of ["packaging/install-local.sh", "packaging/build-deb.sh", "packaging/autopkgtest.sh",
                   "packaging/ppa-upload.sh", "debian/servitals.postinst", "debian/servitals.postrm",
                   "debian/servitals-agent.postinst", "debian/servitals-agent.postrm", "debian/tests/smoke", "debian/tests/purge"]) {
    const r = spawnSync("bash", ["-n", path.join(ROOT, f)], { encoding: "utf8" });
    assert.strictEqual(r.status, 0, `${f}: ${r.stderr}`);
  }
});

test("vnStat is recommended and lm-sensors suggested for the agent, neither required", () => {
  const c = read("debian/control");
  const agent = c.slice(c.indexOf("Package: servitals-agent"));
  assert.match(agent, /^Recommends: vnstat$/m);
  assert.match(agent, /^Suggests: lm-sensors$/m);
  assert.doesNotMatch(agent.match(/^Depends: .*$/m)[0], /vnstat|lm-sensors/);
});

test("the package ships the style files and the VT323 font", () => {
  assert.match(read("debian/servitals.install"), /^www\/styles\/\*\.css usr\/share\/servitals\/www\/styles\/$/m);
  assert.match(read("debian/servitals.install"), /^www\/fonts\/\*\.woff2 /m);
  assert.match(read("debian/copyright"), /^Files: www\/fonts\/vt323-\*\.woff2$/m);
  for (const p of ["nord", "gruvbox", "dracula", "catppuccin", "solarized"]) {
    assert.match(read("debian/copyright"), new RegExp(`^Files: www/styles/${p}\\.css\nCopyright: .+\n .+\nLicense: AGPL-3\\.0-or-later and Expat$`, "m"), p);
  }
  assert.match(read("packaging/install-local.sh"), /cp -r "\$SRC\/www\/styles" "\$SHARE\/www\/styles"/);
});

test("the Docker install also tells browsers to revalidate the page", () => {
  assert.match(read("nginx.conf"), /location \/ \{\n\s+add_header Cache-Control "no-cache" always;/);
});

test("the package and install-local.sh create /etc/servitals/conf.d with a README", () => {
  assert.match(read("debian/servitals.install"), /^packaging\/etc\/conf\.d\/README etc\/servitals\/conf\.d\/$/m);
  assert.match(read("packaging/install-local.sh"), /install -d -m 755 "\$ETC\/conf\.d"/);
  const readme = read("packaging/etc/conf.d/README");
  assert.match(readme, /servitals-ctl config check/);
  // the example in the README is a valid conf.d file
  const example = /```json\n([\s\S]*?)\n```/.exec(readme)[1];
  assert.doesNotThrow(() => require("../hub/lib/confd").parseFile(example));
});

test("daily backups: a hardened oneshot service and a daily timer, shipped off", () => {
  const svc = lines(read("debian/servitals.servitals-backup.service"));
  for (const want of ["Type=oneshot", "ExecStart=/usr/bin/servitals-ctl backup --auto", "UMask=0077", "ProtectSystem=strict",
                      "ReadWritePaths=-/var/lib/servitals/backups", "PrivateTmp=yes", "NoNewPrivileges=yes", "ProtectHome=yes"]) {
    assert.ok(svc.includes(want), want);
  }
  assert.ok(svc.includes("SystemCallFilter=@system-service"));
  const timer = lines(read("debian/servitals.servitals-backup.timer"));
  for (const want of ["OnCalendar=daily", "Persistent=true", "WantedBy=timers.target"]) assert.ok(timer.includes(want), want);
  assert.match(read("debian/rules"), /dh_installsystemd -pservitals --name=servitals-backup --no-enable --no-start/);
  assert.match(read("packaging/install-local.sh"), /debian\/servitals\.servitals-backup\.service" "\$UNITS\/servitals-backup\.service"/);
});

test("review: the backup unit has the hub's hardening and makes its directory", () => {
  const svc = lines(read("debian/servitals.servitals-backup.service"));
  for (const want of ["CapabilityBoundingSet=CAP_DAC_READ_SEARCH", "ProtectProc=invisible", "ProcSubset=pid", "SystemCallErrorNumber=EPERM",
                      "ExecStartPre=+/usr/bin/servitals-ctl backup prepare"]) {
    assert.ok(svc.includes(want), want);
  }
  assert.match(read("debian/tests/smoke"), /for u in servitals servitals-agent servitals-backup; do/);
  // install -d chmods and chowns an existing path, through a link the hub's user put there
  assert.ok(!svc.some((l) => /install -d/.test(l)), "no install -d on the hub's directory");
});

test("the page's files ship: app.css, boot.js and js/*.js (package and install-local)", () => {
  const inst = read("debian/servitals.install");
  assert.match(inst, /^www\/app\.css www\/boot\.js usr\/share\/servitals\/www\/$/m);
  assert.match(inst, /^www\/js\/\*\.js usr\/share\/servitals\/www\/js\/$/m);
  assert.match(read("packaging/install-local.sh"), /"\$SRC\/www\/app\.css" "\$SRC\/www\/boot\.js"/);
  assert.match(read("packaging/install-local.sh"), /cp -r "\$SRC\/www\/js" "\$SHARE\/www\/js"/);
});

test("Docker's nginx sends the same policy as the hub", () => {
  const { PAGE_CSP } = require("../hub/lib/static");
  assert.ok(read("nginx.conf").includes(`add_header Content-Security-Policy "${PAGE_CSP}" always;`));
});

test("the installable app's files ship (package and install-local)", () => {
  const inst = read("debian/servitals.install");
  assert.match(inst, /^www\/manifest\.webmanifest www\/sw\.js usr\/share\/servitals\/www\/$/m);
  assert.match(inst, /^www\/icons\/\*\.png usr\/share\/servitals\/www\/icons\/$/m);
  assert.match(read("packaging/install-local.sh"), /"\$SRC\/www\/manifest\.webmanifest" "\$SRC\/www\/sw\.js"/);
  assert.match(read("packaging/install-local.sh"), /cp -r "\$SRC\/www\/icons" "\$SHARE\/www\/icons"/);
  assert.match(read("docs/release.md"), /www\/sw\.js/);
});

test("review: agent.env is root-only (HUB_HEADERS tokens, proxy passwords); systemd reads it as root", () => {
  assert.match(read("packaging/install-local.sh"), /install -m 600 "\$SRC\/packaging\/etc\/agent\.env" "\$ETC\/agent\.env"/);
  assert.match(read("packaging/install-local.sh"), /chmod 600 "\$ETC\/agent\.env"/, "an existing file is made private too");
  assert.match(read("debian/rules"), /override_dh_fixperms:\n\tdh_fixperms\n\tchmod 600 debian\/servitals-agent\/etc\/servitals\/agent\.env$/m);
  assert.match(read("debian/servitals-agent.postinst"), /chmod 600 \/etc\/servitals\/agent\.env/, "an upgrade keeps an edited file's content but makes it private");
  assert.ok(lines(read("debian/servitals-agent.service")).includes("EnvironmentFile=/etc/servitals/agent.env"));
  assert.ok(!lines(read("debian/servitals-agent.service")).some((l) => l.startsWith("EnvironmentFile=-")));
});

test("review: install-local.sh writes hub.env private from the start, the hash on no command line", () => {
  const s = read("packaging/install-local.sh");
  assert.doesNotMatch(s, /AUTH_PASS_HASH=\$hash\|/, "no sed with the hash in its arguments");
  assert.doesNotMatch(s, /sed [^\n]*\$hash/);
  assert.match(s, /\(umask 077\n/);
});

test("review: a package upgrade does not pair an agent the admin unlinked", () => {
  for (const f of ["debian/servitals.postinst", "packaging/install-local.sh"]) {
    assert.match(read(f), /\[ ! -e \/var\/lib\/servitals-agent\/unlinked \]/, f);
  }
});

test("review: stage_source copies every listed file and succeeds when the last one is missing", () => {
  const src = tmp("sv-stage-");
  const dst = tmp("sv-stage-");
  const sh = (cmd) => spawnSync("bash", ["-c", cmd], { cwd: src, encoding: "utf8" });
  sh("git init -q && echo a > a && echo z > z && git add a z && git -c user.email=t@t -c user.name=t commit -qm x && rm z");
  const r = spawnSync("bash", ["-c", `set -euo pipefail; . "$1"; stage_source "$2" "$3"; echo staged`, "x",
    path.join(ROOT, "packaging/series.sh"), src, dst], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^staged$/m);
  assert.strictEqual(fs.readFileSync(path.join(dst, "a"), "utf8"), "a\n");
});

test("the Docker example mounts conf.d read-only; install-local.sh refreshes its README", () => {
  assert.match(read("docker-compose.example.yml"), /^ {6}- \.\/conf\.d:\/etc\/servitals\/conf\.d:ro$/m);
  assert.match(read("packaging/install-local.sh"), /^install -m 644 "\$SRC\/packaging\/etc\/conf\.d\/README" "\$ETC\/conf\.d\/README"$/m);
});

test("hub.env in the package is 0640 root:_servitals, also after an upgrade; systemd reads it as root", () => {
  assert.match(read("debian/rules"), /^\tchmod 640 debian\/servitals\/etc\/servitals\/hub\.env$/m);
  const post = read("debian/servitals.postinst");
  assert.match(post, /chown root:_servitals \/etc\/servitals\/hub\.env/);
  assert.match(post, /chmod g-wx,o-rwx \/etc\/servitals\/hub\.env/, "an edited file keeps its content; a stricter mode stays");
  assert.ok(post.indexOf("#DEBHELPER#") < post.indexOf("chown root:_servitals"), "after sysusers made the group");
  assert.match(read("debian/servitals.lintian-overrides"), /^servitals: non-standard-file-perm \* \[etc\/servitals\/hub\.env\]$/m);
  const unit = lines(read("debian/servitals.service"));
  assert.ok(unit.includes("EnvironmentFile=/etc/servitals/hub.env") && unit.includes("User=_servitals"));
});

test("the daily backup copies hub.env without its owner (the backup unit may not chown; hub.env is root:_servitals)", () => {
  const ctl = fs.readFileSync(path.join(__dirname, "..", "bin", "servitals-ctl"), "utf8");
  const line = ctl.split("\n").find((l) => l.includes('"$BACKUP_DIR/etc/"') && l.includes("hub.env"));
  assert.ok(line, "the backup copies hub.env");
  assert.doesNotMatch(line, /cp -p\b|cp -a\b|--preserve=[^ ]*ownership/);
});

test("install-local.sh tells an upgraded install without ALLOWED_HOSTS which names need it", () => {
  const sh = fs.readFileSync(path.join(__dirname, "..", "packaging", "install-local.sh"), "utf8");
  assert.match(sh, /grep -q '\^ALLOWED_HOSTS=' "\$ETC\/hub\.env"/, "checks the existing hub.env");
  assert.match(sh, /ALLOWED_HOSTS/);
  assert.match(sh, /\.ts\.net/, "names the common case");
});
