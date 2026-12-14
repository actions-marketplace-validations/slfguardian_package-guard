#!/usr/bin/env node
"use strict";
const fs = require("fs");
const cp = require("child_process");

function input(name, def) {
  const v = process.env["INPUT_" + name.toUpperCase().replace(/-/g, "_")];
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
const RANK = { pass: 0, warn: 1, review: 2, block: 3 };
const FAIL_RANK = FAIL_ON === "never" ? 99 : (RANK[FAIL_ON] ?? 3);

function sh(cmd) {
  try { return cp.execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
  catch (e) { return (e.stdout || "").toString(); }
}

function readEvent() {
  const p = process.env.GITHUB_EVENT_PATH;
  if (!p || !fs.existsSync(p)) return {};
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { return {}; }
}

// Collect added lines per changed manifest in the PR diff.
function changedManifests(baseSha, headSha) {
  const files = sh(`git diff --name-only ${baseSha} ${headSha}`).split("\n").map(s => s.trim()).filter(Boolean);
  const wanted = files.filter(f => /(^|\/)(package\.json|requirements[\w.-]*\.txt|pyproject\.toml|Pipfile)$/.test(f));
  const result = [];
  for (const f of wanted) {
    const diff = sh(`git diff --unified=0 ${baseSha} ${headSha} -- "${f}"`);
    const added = diff.split("\n").filter(l => l.startsWith("+") && !l.startsWith("+++")).map(l => l.slice(1));
    result.push({ file: f, added });
  }
  return result;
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

async function checkBatch(pkgs) {
  const headers = { "content-type": "application/json", "user-agent": "slf-package-guard/1.0 (+https://slfguardian.com)" };
  if (API_KEY) headers["authorization"] = "Bearer " + API_KEY;
  const res = await fetch(API_BASE + "/v1/package", {
    method: "POST", headers, body: JSON.stringify({ packages: pkgs })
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

async function postComment(body) {
  const token = process.env.GITHUB_TOKEN || process.env.INPUT_GITHUB_TOKEN;
  const ev = readEvent();
  const pr = ev.pull_request;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !pr || !repo) return;
  try {
    await fetch(`https://api.github.com/repos/${repo}/issues/${pr.number}/comments`, {
      method: "POST",
      headers: { "authorization": "Bearer " + token, "accept": "application/vnd.github+json", "content-type": "application/json", "user-agent": "slf-package-guard" },
      body: JSON.stringify({ body })
    });
  } catch (e) { /* non-fatal */ }
}

(async () => {
  try {
    const ev = readEvent();
    const pr = ev.pull_request;
    let baseSha, headSha;
    if (pr) { baseSha = pr.base.sha; headSha = pr.head.sha; }
    else { baseSha = sh("git rev-parse HEAD~1").trim() || "HEAD~1"; headSha = "HEAD"; }

    // Make sure base is present (checkout is often shallow).
    sh(`git cat-file -e ${baseSha} 2>/dev/null || git fetch --no-tags --depth=1 origin ${baseSha}`);

    const manifests = changedManifests(baseSha, headSha);
    let pkgs = [];
    for (const m of manifests) {
      if (/package\.json$/.test(m.file)) pkgs = pkgs.concat(pkgsFromPackageJson(m.added));
      else if (/requirements[\w.-]*\.txt$/.test(m.file)) pkgs = pkgs.concat(pkgsFromRequirements(m.added));
      else if (/pyproject\.toml$|Pipfile$/.test(m.file)) pkgs = pkgs.concat(pkgsFromPyproject(m.added));
    }
    pkgs = dedupe(pkgs);

    if (pkgs.length === 0) {
      notice("SLF Guardian: no new npm/PyPI dependencies added in this change.");
      summary("### 🛡️ SLF Guardian Package Guard\nNo new npm/PyPI dependencies were added in this change.");
      process.exit(0);
    }

    let results = [];
    for (let i = 0; i < pkgs.length; i += 20) {
      results = results.concat(await checkBatch(pkgs.slice(i, i + 20)));
    }

    let worst = 0;
    const rows = [];
    for (const r of results) {
      const v = (r.verdict || "pass").toLowerCase();
      worst = Math.max(worst, RANK[v] ?? 0);
      const icon = v === "block" ? "⛔" : v === "review" ? "🔶" : v === "warn" ? "⚠️" : "✅";
      const notes = [];
      if (r.suggestion) notes.push("did you mean **" + r.suggestion + "**?");
      for (const f of (r.flags || [])) notes.push(f.note);
      for (const a of (r.advisories || [])) notes.push(a.id + " " + (a.summary || ""));
      rows.push(`| ${icon} ${v} | \`${r.ecosystem}:${r.name}\` | ${notes.join("<br>").replace(/\|/g, "\\|").slice(0, 400) || "—"} |`);
      if (v === "block") error(`${r.ecosystem}:${r.name} — ${notes[0] || "blocked"}`);
      else if (v === "review" || v === "warn") warn(`${r.ecosystem}:${r.name} — ${notes[0] || v}`);
    }

    const head = `### 🛡️ SLF Guardian Package Guard\nChecked **${pkgs.length}** newly added dependenc${pkgs.length === 1 ? "y" : "ies"}.\n\n| verdict | package | notes |\n|---|---|---|\n` + rows.join("\n");
    const foot = `\n\n<sub>Free supply-chain checks by [SLF Guardian](https://slfguardian.com/api). Free key (50 checks) or [Team plan, $29/mo, 10k checks](https://buy.polar.sh/polar_cl_nvGicOsZUjkHvuWJ5ZRe5IHUa8XXsosIMmpL713ZAEc).</sub>`;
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
      summary("### 🛡️ SLF Guardian Package Guard\n⚠️ Out of credits. Get a free key at https://slfguardian.com/api or the Team plan ($29/mo, 10k checks): https://buy.polar.sh/polar_cl_nvGicOsZUjkHvuWJ5ZRe5IHUa8XXsosIMmpL713ZAEc");
      process.exit(0);
    }
    warn("SLF Guardian check could not complete: " + (e.message || e) + ". Not failing the build.");
    process.exit(0);
  }
})();
