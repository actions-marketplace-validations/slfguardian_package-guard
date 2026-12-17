#!/usr/bin/env node
// Task 7 local tests for package-guard/dist/index.js (lockfiles + existing manifest behaviour).
// Runs the action as a child process with a mock API server, mock GitHub API and temporary git repos.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const cp = require("child_process");

const DIST = path.join(__dirname, "..", "dist", "index.js");

function sh(cwd, args) {
  const r = cp.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error("git " + args.join(" ") + ": " + r.stderr);
  return r.stdout.trim();
}

function mkTmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function write(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
}

function makeRepo(baseFiles, headFiles) {
  const dir = mkTmp("pg-act-");
  sh(dir, ["init", "-q"]);
  sh(dir, ["config", "user.email", "t@example.com"]);
  sh(dir, ["config", "user.name", "T"]);
  write(dir, baseFiles);
  sh(dir, ["add", "-A"]);
  sh(dir, ["commit", "-q", "-m", "base"]);
  const baseSha = sh(dir, ["rev-parse", "HEAD"]);
  write(dir, headFiles);
  sh(dir, ["add", "-A"]);
  sh(dir, ["commit", "-q", "-m", "head"]);
  const headSha = sh(dir, ["rev-parse", "HEAD"]);
  return { dir, baseSha, headSha };
}

function startMock() {
  const apiCalls = [];
  const comments = [];
  const state = { status: 0, delayMs: 0 };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      let body = null;
      try { body = JSON.parse(raw || "{}"); } catch (e) {}
      if (req.method === "POST" && req.url === "/v1/package") {
        apiCalls.push(body);
        if (state.delayMs) {
          setTimeout(() => { try { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, packages: [] })); } catch (e) {} }, state.delayMs);
          return;
        }
        if (state.status) {
          res.writeHead(state.status, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: state.status === 402 ? "no_credits" : "test_error" }));
          return;
        }
        const pkgs = (body && body.packages) || [];
        const packages = pkgs.map((p) => {
          const nm = String(p.name || "");
          const pending = /^pend/.test(nm);
          const verdict = /^evil/.test(nm) ? "block" : (/^risky/.test(nm) || pending) ? "review" : "pass";
          const out = { ecosystem: p.ecosystem, name: p.name, version: p.version, verdict, flags: verdict === "pass" ? [] : [{ id: "test_flag", sev: verdict === "block" ? "critical" : "high", note: "test " + verdict }], advisories: [] };
          if (pending) out.deep_scan = "pending";
          return out;
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, packages }));
        return;
      }
      if (/\/issues\/\d+\/comments\?per_page=100$/.test(req.url) && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(comments));
        return;
      }
      if (/\/issues\/(\d+\/comments|comments\/\d+)$/.test(req.url) && (req.method === "POST" || req.method === "PATCH")) {
        comments.push({ id: comments.length + 1, body: body && body.body });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: comments.length }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: "http://127.0.0.1:" + server.address().port, apiCalls, comments, state, close: () => new Promise((ok) => server.close(ok)) })));
}

function runAction(repo, mock, extraEnv = {}) {
  const evFile = path.join(mkTmp("pg-ev-"), "event.json");
  fs.writeFileSync(evFile, JSON.stringify({ pull_request: { number: 7, base: { sha: repo.baseSha }, head: { sha: repo.headSha } } }));
  const sumFile = path.join(mkTmp("pg-sum-"), "summary.md");
  fs.writeFileSync(sumFile, "");
  const env = {
    ...process.env,
    GITHUB_EVENT_PATH: evFile,
    GITHUB_STEP_SUMMARY: sumFile,
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_API_URL: mock.url,
    "INPUT_API-BASE": mock.url,
    INPUT_API_KEY: "test-key",
    INPUT_COMMENT: "false",
    ...extraEnv,
  };
  return new Promise((resolve) => {
    const child = cp.spawn(process.execPath, [DIST], { cwd: repo.dir, env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch (e) {} }, 60000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, summary: fs.readFileSync(sumFile, "utf8") });
    });
  });
}

function sentPackages(mock) {
  return mock.apiCalls.flatMap((c) => c.packages).map((p) => `${p.ecosystem}:${p.name}@${p.version || ""}`);
}

async function main() {
  const mock = await startMock();
  let failures = 0;
  const test = async (name, fn) => {
    try { await fn(); console.log("ok -", name); }
    catch (e) { failures += 1; console.log("not ok -", name, "\n  ", e && e.message ? e.message : e); }
  };

  await test("existing behaviour: manifest-only change without lockfiles", async () => {
    mock.apiCalls.length = 0;
    const repo = makeRepo(
      { "package.json": { name: "app", dependencies: { "left-pad": "^1.0.0" } } },
      { "package.json": { name: "app", dependencies: { "left-pad": "^1.0.0", "chalk": "^5.0.0" } } }
    );
    const r = await runAction(repo, mock);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.deepStrictEqual(sentPackages(mock), ["npm:chalk@5.0.0"]);
    assert.match(r.summary, /Checked \*\*1\*\* newly added direct dependency/);
    assert.ok(!/transitive/.test(r.summary), "no transitive text for manifest-only change");
  });

  await test("package-lock.json v3: newly added and changed transitive versions are checked", async () => {
    mock.apiCalls.length = 0;
    const baseLock = { name: "app", lockfileVersion: 3, packages: { "": { name: "app" }, "node_modules/foo": { version: "1.0.0" }, "node_modules/left-pad": { version: "1.3.0" } } };
    const headLock = { name: "app", lockfileVersion: 3, packages: { "": { name: "app" }, "node_modules/foo": { version: "1.0.1" }, "node_modules/bar": { version: "2.0.0" }, "node_modules/left-pad": { version: "1.3.0" }, "node_modules/risky-pkg": { version: "0.1.0" } } };
    const repo = makeRepo({ "package.json": { name: "app" }, "package-lock.json": baseLock }, { "package.json": { name: "app" }, "package-lock.json": headLock });
    const r = await runAction(repo, mock);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr); // review < block default
    const sent = sentPackages(mock).sort();
    assert.deepStrictEqual(sent, ["npm:bar@2.0.0", "npm:foo@1.0.1", "npm:risky-pkg@0.1.0"]);
    assert.match(r.summary, /3\*\* new transitive packages from lockfiles: 1 need review/);
    assert.match(r.summary, /\(transitive\)/);
  });

  await test("scan-lockfiles=false disables transitive checking", async () => {
    mock.apiCalls.length = 0;
    const baseLock = { lockfileVersion: 3, packages: { "node_modules/a": { version: "1.0.0" } } };
    const headLock = { lockfileVersion: 3, packages: { "node_modules/a": { version: "1.0.0" }, "node_modules/evil-new": { version: "1.0.0" } } };
    const repo = makeRepo({ "package.json": { name: "app" }, "package-lock.json": baseLock }, { "package.json": { name: "app" }, "package-lock.json": headLock });
    const r = await runAction(repo, mock, { "INPUT_SCAN-LOCKFILES": "false" });
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.strictEqual(mock.apiCalls.length, 0);
    assert.match(r.stdout, /no new dependencies/);
  });

  await test("max-transitive caps the number of transitive packages sent", async () => {
    mock.apiCalls.length = 0;
    const baseLock = { lockfileVersion: 3, packages: {} };
    const headLock = { lockfileVersion: 3, packages: { "node_modules/one": { version: "1.0.0" }, "node_modules/two": { version: "1.0.0" } } };
    const repo = makeRepo({ "package.json": { name: "app" }, "package-lock.json": baseLock }, { "package.json": { name: "app" }, "package-lock.json": headLock });
    const r = await runAction(repo, mock, { "INPUT_MAX-TRANSITIVE": "1" });
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.strictEqual(sentPackages(mock).length, 1);
    assert.match(r.summary, /1 skipped by max-transitive/);
  });

  await test("blocking verdict on a transitive package fails the job (fail-on block)", async () => {
    mock.apiCalls.length = 0;
    const baseLock = { lockfileVersion: 3, packages: {} };
    const headLock = { lockfileVersion: 3, packages: { "node_modules/evil-trans": { version: "6.6.6" } } };
    const repo = makeRepo({ "package.json": { name: "app" }, "package-lock.json": baseLock }, { "package.json": { name: "app" }, "package-lock.json": headLock });
    const r = await runAction(repo, mock);
    assert.strictEqual(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /::error::.*evil-trans/);
  });

  await test("yarn.lock parser (classic v1 format)", async () => {
    mock.apiCalls.length = 0;
    const base = '# yarn lockfile v1\n\nfoo@^1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/foo/-/foo-1.0.0.tgz"\n';
    const head = base + '\nbar@^2.0.0:\n  version "2.1.0"\n  resolved "https://registry.yarnpkg.com/bar/-/bar-2.1.0.tgz"\n\n"@scope/x@^1.0.0":\n  version "1.5.0"\n';
    const repo = makeRepo({ "package.json": { name: "app" }, "yarn.lock": base }, { "package.json": { name: "app" }, "yarn.lock": head });
    const r = await runAction(repo, mock);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const sent = sentPackages(mock).sort();
    assert.deepStrictEqual(sent, ["npm:@scope/x@1.5.0", "npm:bar@2.1.0"]);
  });

  await test("pnpm-lock.yaml parser", async () => {
    mock.apiCalls.length = 0;
    const base = "lockfileVersion: '9.0'\n\npackages:\n\n  foo@1.0.0:\n    resolution: {integrity: sha512-x}\n";
    const head = base + "\n  bar@3.2.1:\n    resolution: {integrity: sha512-y}\n\n  '@scope/pk@1.2.3':\n    resolution: {integrity: sha512-z}\n";
    const repo = makeRepo({ "package.json": { name: "app" }, "pnpm-lock.yaml": base }, { "package.json": { name: "app" }, "pnpm-lock.yaml": head });
    const r = await runAction(repo, mock);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const sent = sentPackages(mock).sort();
    assert.deepStrictEqual(sent, ["npm:@scope/pk@1.2.3", "npm:bar@3.2.1"]);
  });

  await test("poetry.lock and uv.lock parsers ([[package]] blocks)", async () => {
    mock.apiCalls.length = 0;
    const base = '[[package]]\nname = "requests"\nversion = "2.31.0"\n';
    const head = base + '\n[[package]]\nname = "new-poetry"\nversion = "1.0.0"\n';
    const repo = makeRepo({ "package.json": { name: "app" }, "poetry.lock": base }, { "package.json": { name: "app" }, "poetry.lock": head });
    let r = await runAction(repo, mock);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.deepStrictEqual(sentPackages(mock), ["pypi:new-poetry@1.0.0"]);
    mock.apiCalls.length = 0;
    const baseUv = 'version = 1\n\n[[package]]\nname = "requests"\nversion = "2.31.0"\n';
    const headUv = baseUv + '\n[[package]]\nname = "risky-uv"\nversion = "0.2.0"\n';
    const repo2 = makeRepo({ "package.json": { name: "app" }, "uv.lock": baseUv }, { "package.json": { name: "app" }, "uv.lock": headUv });
    r = await runAction(repo2, mock);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.deepStrictEqual(sentPackages(mock), ["pypi:risky-uv@0.2.0"]);
    assert.match(r.summary, /1 need review/);
  });

  await test("Pipfile.lock parser (JSON default + develop)", async () => {
    mock.apiCalls.length = 0;
    const base = { _meta: {}, default: { requests: { version: "==2.31.0" } }, develop: {} };
    const head = { _meta: {}, default: { requests: { version: "==2.31.1" }, "evil-pip": { version: "==9.9.9" } }, develop: {} };
    const repo = makeRepo({ "package.json": { name: "app" }, "Pipfile.lock": base }, { "package.json": { name: "app" }, "Pipfile.lock": head });
    const r = await runAction(repo, mock);
    assert.strictEqual(r.code, 1, r.stdout + r.stderr); // evil-pip block
    const sent = sentPackages(mock).sort();
    assert.deepStrictEqual(sent, ["pypi:evil-pip@9.9.9", "pypi:requests@2.31.1"]);
  });

  await test("PR comment includes transitive summary and (transitive) marker", async () => {
    mock.apiCalls.length = 0;
    mock.comments.length = 0;
    const baseLock = { lockfileVersion: 3, packages: {} };
    const headLock = { lockfileVersion: 3, packages: { "node_modules/new-trans": { version: "1.0.0" } } };
    const repo = makeRepo({ "package.json": { name: "app" }, "package-lock.json": baseLock }, { "package.json": { name: "app" }, "package-lock.json": headLock });
    const r = await runAction(repo, mock, { INPUT_COMMENT: "true", GITHUB_TOKEN: "ghs_test" });
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.ok(mock.comments.length >= 1, "comment posted");
    const body = mock.comments[mock.comments.length - 1].body;
    assert.match(body, /1\*\* new transitive package from lockfiles/);
    assert.match(body, /new-trans@1\.0\.0 \(transitive\)/);
  });

  await test("Task 8 ecosystems: go.mod / pom.xml direct + Cargo.lock / Gemfile.lock transitive", async () => {
    mock.apiCalls.length = 0;
    const baseGo = "module app\n\ngo 1.22\n\nrequire github.com/google/uuid v1.6.0\n";
    const headGo = baseGo + "require github.com/gin-gonic/gin v1.9.1\n";
    const basePom = "<project><dependencies><dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>2.0.9</version></dependency></dependencies></project>";
    const headPom = "<project><dependencies><dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>2.0.9</version></dependency><dependency><groupId>com.google.guava</groupId><artifactId>guava</artifactId><version>33.0.0-jre</version></dependency></dependencies></project>";
    const baseCargo = '[[package]]\nname = "serde"\nversion = "1.0.0"\n';
    const headCargo = baseCargo + '\n[[package]]\nname = "evil-crate"\nversion = "1.0.0"\n';
    const baseGem = "GEM\n  specs:\n    rake (13.2.1)\n";
    const headGem = "GEM\n  specs:\n    rake (13.2.1)\n    evil-gem (2.0.0)\n";
    const repo = makeRepo(
      { "go.mod": baseGo, "pom.xml": basePom, "Cargo.lock": baseCargo, "Gemfile.lock": baseGem },
      { "go.mod": headGo, "pom.xml": headPom, "Cargo.lock": headCargo, "Gemfile.lock": headGem }
    );
    const r = await runAction(repo, mock);
    assert.strictEqual(r.code, 1, r.stdout + r.stderr); // evil-crate / evil-gem block
    const sent = sentPackages(mock).sort();
    assert.deepStrictEqual(sent, [
      "cargo:evil-crate@1.0.0",
      "go:github.com/gin-gonic/gin@v1.9.1",
      "maven:com.google.guava:guava@33.0.0-jre",
      "rubygems:evil-gem@2.0.0",
    ]);
    assert.match(r.summary, /2\*\* new transitive packages from lockfiles/);
  });

  await test("Task 9: PR comment shows file+line evidence and a deep-scan pending note", async () => {
    mock.apiCalls.length = 0;
    mock.comments.length = 0;
    const repo = makeRepo(
      { "package.json": { name: "app", dependencies: {} } },
      { "package.json": { name: "app", dependencies: { "pend-scan": "^1.0.0", "evil-deep": "^1.0.0" } } }
    );
    const r = await runAction(repo, mock, { INPUT_COMMENT: "true", GITHUB_TOKEN: "ghs_test" });
    assert.strictEqual(r.code, 1, r.stdout + r.stderr); // evil-deep block
    const body = mock.comments[mock.comments.length - 1].body;
    assert.match(body, /deep scan pending/);
  });

  await test("F14: out of credits (402) -> summary shows $9 Starter and $19 Team, exit 0", async () => {
    mock.apiCalls.length = 0;
    mock.state.status = 402;
    try {
      const repo = makeRepo(
        { "package.json": { name: "app", dependencies: {} } },
        { "package.json": { name: "app", dependencies: { "evil-pkg": "^1.0.0" } } }
      );
      const r = await runAction(repo, mock);
      assert.strictEqual(r.code, 0, r.stdout + r.stderr);
      assert.match(r.summary, /Out of credits/);
      assert.match(r.summary, /\$9\/mo/);
      assert.match(r.summary, /\$19\/mo/);
      assert.ok(!/\$29/.test(r.summary), "old Team price must not appear");
    } finally { mock.state.status = 0; }
  });

  await test("F14: invalid key (401) -> warning, exit 0", async () => {
    mock.apiCalls.length = 0;
    mock.state.status = 401;
    try {
      const repo = makeRepo(
        { "package.json": { name: "app", dependencies: {} } },
        { "package.json": { name: "app", dependencies: { "evil-pkg": "^1.0.0" } } }
      );
      const r = await runAction(repo, mock);
      assert.strictEqual(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /rejected/i);
    } finally { mock.state.status = 0; }
  });

  await test("F14: server error (500) -> fail-open, exit 0", async () => {
    mock.apiCalls.length = 0;
    mock.state.status = 500;
    try {
      const repo = makeRepo(
        { "package.json": { name: "app", dependencies: {} } },
        { "package.json": { name: "app", dependencies: { "evil-pkg": "^1.0.0" } } }
      );
      const r = await runAction(repo, mock);
      assert.strictEqual(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /not failing the build/i);
    } finally { mock.state.status = 0; }
  });

  await test("F14: timeout -> fail-open, exit 0", async () => {
    mock.apiCalls.length = 0;
    mock.state.delayMs = 2000;
    try {
      const repo = makeRepo(
        { "package.json": { name: "app", dependencies: {} } },
        { "package.json": { name: "app", dependencies: { "evil-pkg": "^1.0.0" } } }
      );
      const r = await runAction(repo, mock, { SLF_API_TIMEOUT_MS: "300" });
      assert.strictEqual(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /not failing the build/i);
    } finally { mock.state.delayMs = 0; }
  });

  await test("F14: no api-key -> warning, exit 0, no API call", async () => {
    mock.apiCalls.length = 0;
    const repo = makeRepo(
      { "package.json": { name: "app", dependencies: {} } },
      { "package.json": { name: "app", dependencies: { "evil-pkg": "^1.0.0" } } }
    );
    const r = await runAction(repo, mock, { INPUT_API_KEY: "" });
    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /api-key/i);
    assert.strictEqual(mock.apiCalls.length, 0);
  });

  await test("Pipfile parser: checks direct packages and ignores [requires]/[source]", async () => {
    mock.apiCalls.length = 0;
    const basePipfile = "[[source]]\nurl = \"https://pypi.org/simple\"\nverify_ssl = true\nname = \"pypi\"\n\n[packages]\nrequests = \"==2.31.0\"\n\n[requires]\npython_version = \"3.11\"\n";
    const headPipfile = "[[source]]\nurl = \"https://pypi.org/simple\"\nverify_ssl = true\nname = \"pypi\"\n\n[packages]\nrequests = \"==2.31.0\"\nflask = \"==3.0.0\"\n\n[dev-packages]\npytest = \"==8.0.0\"\n\n[requires]\npython_version = \"3.12\"\n";
    const repo = makeRepo({ "package.json": { name: "app" }, "Pipfile": basePipfile }, { "package.json": { name: "app" }, "Pipfile": headPipfile });
    const r = await runAction(repo, mock);
    assert.strictEqual(r.code, 0, r.stdout + r.stderr + r.summary);
    assert.deepStrictEqual(sentPackages(mock).sort(), ["pypi:flask@3.0.0", "pypi:pytest@8.0.0"]);
  });

  await mock.close();
  console.log(failures === 0 ? "\nall action tests passed" : `\n${failures} test(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
