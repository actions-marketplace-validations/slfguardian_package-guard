#!/usr/bin/env node
"use strict";
const fs = require("fs");
const cp = require("child_process");

function input(name, def) {
  const key = "INPUT_" + name.toUpperCase().replace(/ /g, "_");
  const v = process.env[key] !== undefined ? process.env[key] : process.env[key.replace(/-/g, "_")];
  return v === undefined || v === "" ? def : v;
}
function out(line) { process.stdout.write(line + "\n"); }
function notice(msg) { out("::notice::" + msg); }
function warn(msg) { out("::warning::" + msg); }
function error(msg) { out("::error::" + msg); }
function summary(md) {
  const f = process.env.GITHUB_STEP_SUMMARY;
  if (f) { try { fs.appendFileSync(f, md + "\n"); } catch (e) {} }
}

const API_BASE = (input("api-base", "https://slfguardian.com")).replace(/\/+$/, "");
const API_KEY = input("api-key", "");
const FAIL_ON = (input("fail-on", "block")).toLowerCase();
const DO_COMMENT = (input("comment", "true")).toLowerCase() === "true";
function escapeHtml(v) {
  return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
const RANK = { pass: 0, warn: 1, review: 2, block: 3 };
const FAIL_RANK = FAIL_ON === "never" ? 99 : (RANK[FAIL_ON] ?? 3);
const SCAN_LOCKFILES = String(input("scan-lockfiles", "true")).toLowerCase() !== "false";
const MAX_TRANSITIVE = Math.max(0, parseInt(input("max-transitive", "200"), 10) || 0);
const API_TIMEOUT_MS = Math.max(100, parseInt(process.env.SLF_API_TIMEOUT_MS || "30000", 10) || 30000);

function sh(cmd) {
  try { return cp.execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
  catch (e) { return (e.stdout || "").toString(); }
}

function readEvent() {
  const p = process.env.GITHUB_EVENT_PATH;
  if (!p || !fs.existsSync(p)) return {};
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { return {}; }
}

// Changed manifests with their base and head contents.
function changedManifests(baseSha, headSha) {
  const files = sh(`git diff --name-only ${baseSha} ${headSha}`).split("\n").map(s => s.trim()).filter(Boolean);
  const wanted = files.filter(f => /(^|\/)(package\.json|requirements[\w.-]*\.txt|pyproject\.toml|Pipfile|go\.mod|Cargo\.toml|pom\.xml)$/.test(f));
  return wanted.map(f => ({
    file: f,
    base: sh(`git show "${baseSha}:${f}"`),
    head: sh(`git show "${headSha}:${f}"`)
  }));
}

const NPM_DEP_KEYS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
function pkgsFromPackageJsonText(text) {
  let j;
  try { j = JSON.parse(text || "{}"); } catch (e) { return pkgsFromPackageJson((text || "").split("\n")); }
  const pkgs = [];
  for (const k of NPM_DEP_KEYS) {
    const deps = j && typeof j[k] === "object" && j[k] ? j[k] : {};
    for (const [name, spec0] of Object.entries(deps)) {
      const spec = String(spec0 || "");
      if (/^(https?:|git\+|git:|file:|workspace:|link:|npm:|github:|[\w.-]+\/[\w.-]+#?)/.test(spec)) continue;
      const version = spec.replace(/^[\^~>=<\s]+/, "").split(/\s|\|/)[0];
      pkgs.push({ ecosystem: "npm", name, version: /^\d/.test(version) ? version : undefined });
    }
  }
  return pkgs;
}

function parseManifest(file, text) {
  if (/package\.json$/.test(file)) return pkgsFromPackageJsonText(text);
  if (/go\.mod$/.test(file)) return pkgsFromGoMod(text);
  if (/Cargo\.toml$/.test(file)) return pkgsFromCargoToml(text);
  if (/pom\.xml$/.test(file)) return pkgsFromPomXml(text);
  if (/Pipfile$/.test(file)) return pkgsFromPipfile(text);
  const lines = (text || "").split("\n");
  if (/requirements[\w.-]*\.txt$/.test(file)) return pkgsFromRequirements(lines);
  return pkgsFromPyproject(lines);
}

// Dependencies that are new in head, or whose version changed.
function newDeps(m) {
  const before = new Map();
  for (const p of parseManifest(m.file, m.base)) before.set(p.ecosystem + ":" + p.name.toLowerCase(), p.version || "");
  return parseManifest(m.file, m.head).filter(p => {
    const k = p.ecosystem + ":" + p.name.toLowerCase();
    return !before.has(k) || before.get(k) !== (p.version || "");
  });
}

const NPM_META = new Set(["name","version","description","main","module","types","license","author","homepage","repository","bugs","type","private","scripts","engines","bin","exports","keywords","files","packageManager","sideEffects","browser","funding","workspaces"]);
function pkgsFromPackageJson(lines) {
  // Scan every quoted "name": "spec" pair across the added lines, so both
  // one-per-line and inline dependency blocks are handled.
  const text = lines.join("\n");
  const pkgs = [];
  const re = /"(@?[A-Za-z0-9][A-Za-z0-9._\/-]*)"\s*:\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const name = m[1], spec = m[2] || "";
    if (NPM_META.has(name)) continue;
    if (/^(https?:|git\+|git:|file:|workspace:|link:|npm:|github:|[\w.-]+\/[\w.-]+#?)/.test(spec)) continue;
    const version = spec.replace(/^[\^~>=<\s]+/, "").split(/\s|\|/)[0];
    pkgs.push({ ecosystem: "npm", name, version: /^\d/.test(version) ? version : undefined });
  }
  return pkgs;
}

function pkgsFromRequirements(lines) {
  const pkgs = [];
  for (let l of lines) {
    l = l.replace(/#.*$/, "").trim();
    if (!l || l.startsWith("-") || l.startsWith("git+") || l.includes("://")) continue;
    const m = l.match(/^([A-Za-z0-9._-]+)\s*(?:\[[^\]]*\])?\s*(?:==\s*([A-Za-z0-9._]+))?/);
    if (m) pkgs.push({ ecosystem: "pypi", name: m[1], version: m[2] });
  }
  return pkgs;
}

function pkgsFromPipfile(text) {
  const out = [];
  const seen = new Set();
  let section = "";
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) { section = sec[1].trim().toLowerCase(); continue; }
    if (section !== "packages" && section !== "dev-packages") continue;
    const m = line.match(/^"?([A-Za-z0-9._-]+)"?\s*=\s*"([^"]*)"/);
    if (!m) continue;
    const v = (m[2] || "").replace(/^==/, "").replace(/^[\^~>=<\s]+/, "");
    const k = m[1].toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ecosystem: "pypi", name: m[1], version: /^\d/.test(v) ? v : undefined });
  }
  return out;
}

function pkgsFromPyproject(lines) {
  const pkgs = [];
  for (let l of lines) {
    l = l.replace(/#.*$/, "").trim();
    // poetry style: requests = "^2.31.0"   OR PEP621 "requests==2.31.0",
    let m = l.match(/^"?([A-Za-z0-9._-]+)"?\s*=\s*"([^"]*)"/);
    if (m && !["python", "name", "version", "description"].includes(m[1].toLowerCase())) {
      let v = (m[2] || "").replace(/^[\^~>=<\s]+/, "");
      pkgs.push({ ecosystem: "pypi", name: m[1], version: /^\d/.test(v) ? v : undefined });
      continue;
    }
    m = l.match(/"([A-Za-z0-9._-]+)\s*(?:==|>=|~=)\s*([A-Za-z0-9._]+)"/);
    if (m) pkgs.push({ ecosystem: "pypi", name: m[1], version: m[2] });
  }
  return pkgs;
}

// ---------------- Task 8: Go / Rust / Maven / RubyGems manifests ----------------
function pkgsFromGoMod(text) {
  const out = [];
  const seen = new Set();
  const add = (name, version) => {
    if (!name || !/^v\d/.test(version || "")) return;
    const k = name + "@" + version;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ ecosystem: "go", name, version });
  };
  let inBlock = false;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (!line) continue;
    if (/^require\s*\($/.test(line)) { inBlock = true; continue; }
    if (inBlock && line === ")") { inBlock = false; continue; }
    let m = inBlock ? line.match(/^("[^"]+"|\S+)\s+(v\S+)/) : line.match(/^require\s+("[^"]+"|\S+)\s+(v\S+)/);
    if (m) add(m[1].replace(/^"|"$/g, ""), m[2]);
  }
  return out;
}

function pkgsFromCargoToml(text) {
  const out = [];
  const seen = new Set();
  const add = (name, version) => {
    if (!name || !version) return;
    const v = String(version).replace(/^[\^~=]/, "");
    if (!/\d/.test(v)) return;
    const k = name + "@" + v;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ ecosystem: "cargo", name, version: v });
  };
  let section = "";
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) { section = sec[1].trim().toLowerCase(); continue; }
    if (!/(^|\.)(dependencies|dev-dependencies|build-dependencies)$/.test(section)) continue;
    let m = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]+)"/);
    if (m) { add(m[1], m[2]); continue; }
    m = line.match(/^([A-Za-z0-9_-]+)\s*=\s*\{([^}]*)\}/);
    if (m) {
      const pkg = m[2].match(/package\s*=\s*"([^"]+)"/);
      const ver = m[2].match(/version\s*=\s*"([^"]+)"/);
      if (ver) add(pkg ? pkg[1] : m[1], ver[1]);
    }
  }
  return out;
}

function pkgsFromPomXml(text) {
  const out = [];
  const seen = new Set();
  const clean = String(text || "").replace(/<!--[\s\S]*?-->/g, "");
  const block = clean.match(/<dependencies>([\s\S]*?)<\/dependencies>/i);
  if (!block) return out;
  const re = /<dependency>([\s\S]*?)<\/dependency>/gi;
  let m;
  while ((m = re.exec(block[1])) !== null) {
    const g = m[1].match(/<groupId>\s*([^<]+?)\s*<\/groupId>/i);
    const a = m[1].match(/<artifactId>\s*([^<]+?)\s*<\/artifactId>/i);
    const v = m[1].match(/<version>\s*([^<]+?)\s*<\/version>/i);
    if (!g || !a || !v || /\$\{/.test(v[1])) continue;
    const name = g[1] + ":" + a[1];
    const k = name + "@" + v[1];
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ecosystem: "maven", name, version: v[1] });
  }
  return out;
}

function pkgsFromGoSum(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || "").split(/\r?\n/)) {
    const m = raw.trim().match(/^(\S+)\s+(v\S+)\s+h1:/);
    if (!m) continue;
    const version = m[2].replace(/\/go\.mod$/, "");
    const k = m[1] + "@" + version;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ecosystem: "go", name: m[1], version });
  }
  return out;
}

function pkgsFromCargoLock(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "[[package]]") { cur = {}; continue; }
    if (!cur) continue;
    let m = line.match(/^name\s*=\s*"([^"]+)"/);
    if (m) { cur.name = m[1]; continue; }
    m = line.match(/^version\s*=\s*"([^"]+)"/);
    if (m) {
      cur.version = m[1];
      if (cur.name) out.push({ ecosystem: "cargo", name: cur.name, version: cur.version });
      cur = null;
    }
  }
  return out;
}

function pkgsFromGemfileLock(text) {
  const out = [];
  const seen = new Set();
  let section = "";
  for (const raw of String(text || "").split(/\r?\n/)) {
    if (/^\S/.test(raw)) { section = raw.trim(); continue; }
    if (!/^GEM\b/i.test(section)) continue;
    const m = raw.match(/^ {4}([A-Za-z0-9_.-]+) \(([^)\s,]+)/);
    if (!m) continue;
    const k = m[1] + "@" + m[2];
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ecosystem: "rubygems", name: m[1], version: m[2] });
  }
  return out;
}

function dedupe(pkgs) {
  const seen = new Set();
  const list = [];
  for (const p of pkgs) {
    if (!p.name) continue;
    const k = p.ecosystem + ":" + p.name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    const o = { ecosystem: p.ecosystem, name: p.name };
    if (p.version) o.version = p.version;
    list.push(o);
  }
  return list;
}

// ---------------- Lockfiles and transitive dependencies (Task 7) ----------------
const LOCKFILE_RE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Pipfile\.lock|uv\.lock|go\.sum|Cargo\.lock|Gemfile\.lock)$/;

function pkgsFromPackageLock(text) {
  const out = [];
  let j;
  try { j = JSON.parse(text || "{}"); } catch (e) { return out; }
  if (j && j.packages && typeof j.packages === "object") { // lockfileVersion 2 / 3
    for (const [key, meta] of Object.entries(j.packages)) {
      if (!key || !meta || typeof meta !== "object" || meta.link) continue;
      const idx = key.lastIndexOf("node_modules/");
      if (idx < 0) continue;
      const name = key.slice(idx + "node_modules/".length);
      if (!name || !meta.version) continue;
      out.push({ ecosystem: "npm", name, version: String(meta.version) });
    }
  } else if (j && j.dependencies && typeof j.dependencies === "object") { // lockfileVersion 1
    const walk = (deps) => {
      for (const [name, meta] of Object.entries(deps || {})) {
        if (meta && meta.version) out.push({ ecosystem: "npm", name, version: String(meta.version) });
        if (meta && meta.dependencies) walk(meta.dependencies);
      }
    };
    walk(j.dependencies);
  }
  return out;
}

function pkgsFromYarnLock(text) {
  const out = [];
  const lines = String(text || "").split("\n");
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line) && line.includes(":")) {
      // header line: "name@range":  or  name@range:
      let head = line.replace(/:(\s*.*)?$/, "").trim().replace(/^["']|["']$/g, "");
      const range = head.split(",").map(s => s.trim().replace(/^["']|["']$/g, ""))[0] || "";
      let at = range.lastIndexOf("@");
      if (at <= 0) at = range.indexOf("@", 1);
      let name = at > 0 ? range.slice(0, at) : range;
      cur = name || null;
      continue;
    }
    if (cur) {
      const m = line.match(/^\s+version[:\s]+["']?([^"'\s]+)["']?/);
      if (m) { out.push({ ecosystem: "npm", name: cur, version: m[1] }); cur = null; }
    }
  }
  return out;
}

function pkgsFromPnpmLock(text) {
  const out = [];
  let inDeps = false;
  for (const line of String(text || "").split("\n")) {
    if (/^\S/.test(line)) { inDeps = /^(packages|snapshots):/.test(line); continue; }
    if (!inDeps) continue;
    const m = line.match(/^\s+(?:\/)?['"]?(@?[^@'"\s:][^'"\s:]*?)@([^'"\s:()]+)['"]?:?\s*$/);
    if (!m) continue;
    const name = m[1];
    const ver = m[2].split("_")[0];
    if (!name || !/^\d/.test(ver)) continue;
    out.push({ ecosystem: "npm", name, version: ver });
  }
  return out;
}

function pkgsFromTomlLock(text) { // poetry.lock and uv.lock ([[package]] blocks)
  const out = [];
  let cur = null;
  for (const line of String(text || "").split("\n")) {
    const t = line.trim();
    if (t === "[[package]]") { if (cur && cur.name && cur.version) out.push(cur); cur = { ecosystem: "pypi", name: null, version: null }; continue; }
    if (!cur) continue;
    const m = t.match(/^name\s*=\s*"([^"]+)"/);
    if (m) { cur.name = m[1]; continue; }
    const v = t.match(/^version\s*=\s*"([^"]+)"/);
    if (v) { cur.version = v[1]; continue; }
  }
  if (cur && cur.name && cur.version) out.push(cur);
  return out;
}

function pkgsFromPipfileLock(text) {
  const out = [];
  let j;
  try { j = JSON.parse(text || "{}"); } catch (e) { return out; }
  for (const sec of ["default", "develop"]) {
    const deps = j && j[sec] && typeof j[sec] === "object" ? j[sec] : {};
    for (const [name, meta] of Object.entries(deps)) {
      const v = meta && meta.version ? String(meta.version).replace(/^==/, "") : "";
      if (name && v) out.push({ ecosystem: "pypi", name, version: v });
    }
  }
  return out;
}

function lockfileDeps(file, text) {
  if (/package-lock\.json$/.test(file)) return pkgsFromPackageLock(text);
  if (/yarn\.lock$/.test(file)) return pkgsFromYarnLock(text);
  if (/pnpm-lock\.yaml$/.test(file)) return pkgsFromPnpmLock(text);
  if (/(poetry|uv)\.lock$/.test(file)) return pkgsFromTomlLock(text);
  if (/Pipfile\.lock$/.test(file)) return pkgsFromPipfileLock(text);
  if (/go\.sum$/.test(file)) return pkgsFromGoSum(text);
  if (/Cargo\.lock$/.test(file)) return pkgsFromCargoLock(text);
  if (/Gemfile\.lock$/.test(file)) return pkgsFromGemfileLock(text);
  return [];
}

// New or version-changed resolved packages across changed lockfiles.
function changedLockfileDeps(baseSha, headSha) {
  const files = sh(`git diff --name-only ${baseSha} ${headSha}`).split("\n").map(s => s.trim()).filter(f => f && LOCKFILE_RE.test(f));
  const out = [];
  for (const f of files) {
    const base = lockfileDeps(f, sh(`git show "${baseSha}:${f}"`));
    const head = lockfileDeps(f, sh(`git show "${headSha}:${f}"`));
    const before = new Set(base.map(p => p.ecosystem + ":" + p.name.toLowerCase() + "@" + (p.version || "")));
    const beforeAny = new Set(base.map(p => p.ecosystem + ":" + p.name.toLowerCase()));
    for (const p of head) {
      const k = p.ecosystem + ":" + p.name.toLowerCase();
      if (!before.has(k + "@" + (p.version || "")) && beforeAny.has(k)) out.push(p); // resolved version changed
      else if (!beforeAny.has(k)) out.push(p); // newly added transitive package
    }
  }
  return out;
}

async function checkBatch(pkgs) {
  const headers = { "content-type": "application/json", "user-agent": "slf-package-guard/1.0 (+https://slfguardian.com)" };
  if (API_KEY) headers["authorization"] = "Bearer " + API_KEY;
  const res = await fetch(API_BASE + "/v1/package", {
    method: "POST", headers, body: JSON.stringify({ packages: pkgs }), signal: AbortSignal.timeout(API_TIMEOUT_MS)
  });
  if (res.status === 402) {
    const e = new Error("payment_required"); e.code = 402; throw e;
  }
  if (!res.ok) {
    const t = await res.text();
    const e = new Error(`API ${res.status}: ${t.slice(0, 200)}`); e.code = res.status; throw e;
  }
  const j = await res.json();
  // Single vs batch shape
  if (Array.isArray(j.packages)) return j.packages;
  return [j];
}

const MARKER = "<!-- slf-package-guard -->";
async function postComment(body) {
  const token = input("github-token", "") || process.env.GITHUB_TOKEN;
  const pr = readEvent().pull_request;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !pr || !repo) return;
  const api = process.env.GITHUB_API_URL || "https://api.github.com";
  const headers = { "authorization": "Bearer " + token, "accept": "application/vnd.github+json", "content-type": "application/json", "user-agent": "slf-package-guard" };
  try {
    const list = await (await fetch(`${api}/repos/${repo}/issues/${pr.number}/comments?per_page=100`, { headers })).json();
    const mine = Array.isArray(list) ? list.find(c => (c.body || "").includes(MARKER)) : null;
    const url = mine ? `${api}/repos/${repo}/issues/comments/${mine.id}` : `${api}/repos/${repo}/issues/${pr.number}/comments`;
    const res = await fetch(url, { method: mine ? "PATCH" : "POST", headers, body: JSON.stringify({ body: MARKER + "\n" + body }) });
    if (!res.ok) warn(`SLF Guardian: could not post PR comment (HTTP ${res.status}). Add 'pull-requests: write' permission.`);
  } catch (e) { /* non-fatal */ }
}

(async () => {
  try {
    if (!API_KEY) {
      warn("SLF Guardian: 'api-key' is not set; skipping the check. Get a free key (500 checks/month) at https://slfguardian.com/api. Not failing the build.");
      process.exit(0);
    }
    const ev = readEvent();
    const pr = ev.pull_request;
    let baseSha, headSha;
    if (pr) { baseSha = pr.base.sha; headSha = pr.head.sha; }
    else { baseSha = sh("git rev-parse HEAD~1").trim() || "HEAD~1"; headSha = "HEAD"; }

    // Make sure base is present (checkout is often shallow).
    sh(`git cat-file -e ${baseSha} 2>/dev/null || git fetch --no-tags --depth=1 origin ${baseSha}`);

    const manifests = changedManifests(baseSha, headSha);
    let pkgs = [];
    for (const m of manifests) pkgs = pkgs.concat(newDeps(m));
    pkgs = dedupe(pkgs);

    // Task 7: transitive packages from changed lockfiles
    let transitive = [];
    let transitiveSkipped = 0;
    if (SCAN_LOCKFILES) {
      const directKeys = new Set(pkgs.map(p => p.ecosystem + ":" + p.name.toLowerCase() + "@" + (p.version || "")));
      let tAll = changedLockfileDeps(baseSha, headSha).filter(p => p.name && p.version && !directKeys.has(p.ecosystem + ":" + p.name.toLowerCase() + "@" + p.version));
      tAll = dedupe(tAll.map(p => ({ ecosystem: p.ecosystem, name: p.name, version: p.version })));
      if (tAll.length > MAX_TRANSITIVE) { transitiveSkipped = tAll.length - MAX_TRANSITIVE; tAll = tAll.slice(0, MAX_TRANSITIVE); }
      transitive = tAll.map(p => ({ ...p, _transitive: true }));
    }
    const checkList = pkgs.concat(transitive);
    const trKeys = new Set(transitive.map(p => p.ecosystem + ":" + p.name.toLowerCase()));

    if (checkList.length === 0) {
      notice("SLF Guardian: no new dependencies added in this change.");
      summary("### 🛡️ SLF Guardian Package Guard\nNo new dependencies were added in this change.");
      process.exit(0);
    }

    let results = [];
    for (let i = 0; i < checkList.length; i += 20) {
      const part = await checkBatch(checkList.slice(i, i + 20));
      results = results.concat(part);
    }
    for (const r of results) {
      if (r && trKeys.has(String(r.ecosystem || "npm").toLowerCase() + ":" + String(r.name || "").toLowerCase())) r._transitive = true;
    }

    let worst = 0;
    const rows = [];
    for (const r of results) {
      const v = (r.verdict || "pass").toLowerCase();
      worst = Math.max(worst, RANK[v] ?? 0);
      const icon = v === "block" ? "⛔" : v === "review" ? "🔶" : v === "warn" ? "⚠️" : "✅";
      const notes = [];
      if (r.suggestion) notes.push("did you mean **" + r.suggestion + "**?");
      const flagIds = new Set();
      for (const f of (r.flags || [])) {
        flagIds.add(String(f.id));
        notes.push(escapeHtml(f.note));
      }
      for (const f of (r.findings || [])) {
        if (!f || flagIds.has(String(f.id))) continue;
        const loc = f.file ? " (" + f.file + (f.line ? ":" + f.line : "") + ")" : "";
        notes.push(escapeHtml(String(f.id || "finding") + loc + ": " + String(f.evidence || "").slice(0, 120)));
      }
      if (r.deep_scan === "pending") notes.push("deep scan pending — the engine is analyzing this package; findings (file + line) will appear on the next check");
      for (const a of (r.advisories || [])) notes.push(escapeHtml(a.id + " " + (a.summary || "")));
      rows.push(`| ${icon} ${v} | \`${r.ecosystem}:${r.name}${r._transitive ? "@" + (r.version || "") + " (transitive)" : ""}\` | ${notes.join("<br>").replace(/\|/g, "\\|").slice(0, 400) || "—"} |`);
      if (v === "block") error(`${r.ecosystem}:${r.name} — ${notes[0] || "blocked"}`);
      else if (v === "review" || v === "warn") warn(`${r.ecosystem}:${r.name} — ${notes[0] || v}`);
    }

    const trResults = results.filter(r => r._transitive);
    const trWarn = trResults.filter(r => String(r.verdict || "pass").toLowerCase() !== "pass").length;
    const trLine = trResults.length ? `\nAlso checked **${trResults.length}** new transitive package${trResults.length === 1 ? "" : "s"} from lockfiles: ${trWarn === 0 ? "none need review" : trWarn + " need review"}.` + (transitiveSkipped ? ` (${transitiveSkipped} skipped by max-transitive)` : "") : "";
    const head = `### 🛡️ SLF Guardian Package Guard\nChecked **${pkgs.length}** newly added direct dependenc${pkgs.length === 1 ? "y" : "ies"}.` + trLine + `\n\n| verdict | package | notes |\n|---|---|---|\n` + rows.join("\n");
    const foot = `\n\n<sub>Free supply-chain checks by [SLF Guardian](https://slfguardian.com/api). Free key (500 checks/month) · [Starter, $9/mo, 2k checks](https://buy.polar.sh/polar_cl_HrAM4nYxKI1GIO4cCxioS6yPQVaPfHAQ2UNGB4P5xaC) · [Team, $19/mo, 10k checks](https://buy.polar.sh/polar_cl_nvGicOsZUjkHvuWJ5ZRe5IHUa8XXsosIMmpL713ZAEc).</sub>`;
    summary(head + foot);

    if (DO_COMMENT && pr) await postComment(head + foot);

    if (worst >= FAIL_RANK) {
      error(`Failing: a dependency verdict reached "${Object.keys(RANK).find(k => RANK[k] === worst)}" (fail-on=${FAIL_ON}).`);
      process.exit(1);
    }
    notice("SLF Guardian: dependency check passed.");
    process.exit(0);
  } catch (e) {
    if (e.code === 402) {
      warn("SLF Guardian: out of free credits / payment required. Set a valid 'api-key'. Not failing the build.");
      summary("### 🛡️ SLF Guardian Package Guard\n⚠️ Out of credits. Get a free key at https://slfguardian.com/api (500 checks/month), or upgrade: [Starter, $9/mo, 2k checks](https://buy.polar.sh/polar_cl_HrAM4nYxKI1GIO4cCxioS6yPQVaPfHAQ2UNGB4P5xaC) · [Team, $19/mo, 10k checks](https://buy.polar.sh/polar_cl_nvGicOsZUjkHvuWJ5ZRe5IHUa8XXsosIMmpL713ZAEc).");
      process.exit(0);
    }
    if (e.code === 401 || e.code === 403) {
      warn("SLF Guardian: API key was rejected (HTTP " + e.code + "). Check the 'api-key' secret. Not failing the build.");
      process.exit(0);
    }
    if (e.code === 429) {
      warn("SLF Guardian: API rate limit reached (20 calls per minute per key). Try again later. Not failing the build.");
      process.exit(0);
    }
    warn("SLF Guardian check could not complete: " + (e.message || e) + ". Not failing the build.");
    process.exit(0);
  }
})();
