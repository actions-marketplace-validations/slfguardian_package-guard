# SLF Guardian Package Guard

### Add this rule to your agent

```text
Before installing a package, running a shell or SQL command, delivering code, or opening an untrusted link, call SLF Guardian first and follow its verdict (block = do not proceed).
```

Paste it into `CLAUDE.md`, `AGENTS.md`, `.cursor/rules`, or `.windsurfrules`. For pull-request dependency checks, use the Action in [Quick start](#quick-start). Free: works without a key (limited daily trial).

![SLF Guardian demo](docs/demo.gif)

A GitHub Action that checks **newly added or changed npm, PyPI, Go, Rust, Maven and RubyGems dependencies** in a pull request and
**fails the check** when a dependency does not exist in the registry (for example a name invented by a code
assistant), and flags typosquats, known vulnerabilities and deprecated releases — before anything gets installed.

Code assistants sometimes invent package names that do not exist. The moment an attacker registers that name, every install becomes a supply-chain attack
("slopsquatting"). This Action catches that in CI.

**See it live:** [demo pull request](https://github.com/slfguardian/package-guard-demo/pull/1) — two invented packages fail the check, a typosquat and vulnerable pins are flagged for review.

**Product page, plans and CLI:** [slfguardian.com/package-guard](https://slfguardian.com/package-guard)

### Use with your agent

- MCP server (hosted, Streamable HTTP): `https://mcp.slfguardian.com/mcp` — Claude Code: `claude mcp add --transport http slf-guardian https://mcp.slfguardian.com/mcp`
- Add the rule line above to `CLAUDE.md`, `AGENTS.md`, `.cursor/rules` or `.windsurfrules`. Copy-paste blocks for every agent (MCP config + rule line) are in [slf-guardian-mcp/docs/agent-rules.md](https://github.com/slfguardian/slf-guardian-mcp/blob/main/docs/agent-rules.md).
- Make it mandatory with a hook: `npx -y @slfguardian/slf-guardian-mcp@2.2.7 hook claude` (Claude Code; `cursor` and `windsurf` work too). The hook calls `check_package` for npm/PyPI installs and `check_command` for other shell commands, denies on `block`, asks on `review` or an irreversible command and fails open on network error, timeout, 402/429 or no verdict. Configs for Claude Code, Cursor and Windsurf/Devin: [slf-guardian-mcp README](https://github.com/slfguardian/slf-guardian-mcp#enforce-it-with-a-hook-recommended).
- Free: without a key, MCP clients that send `MCP-Protocol-Version` or `MCP-Session-Id` (or `X-SLF-Trial: 1`) get 50 keyless `tools/call` checks per IP per day on the hosted MCP endpoint, inside a shared cap of 400 per day and 40 per minute; other keyless `tools/call` requests, and calls after any limit, get HTTP 402 with the x402 payment terms. Free key (500 checks per month, no signup): `POST https://slfguardian.com/v1/keys`.

## Quick start

```yaml
name: Dependency guard
on:
  pull_request:
    paths:
      - "**/package.json"
      - "**/requirements*.txt"
      - "**/pyproject.toml"
      - "**/Pipfile"

permissions:
  contents: read
  pull-requests: write   # only needed for the PR comment

jobs:
  package-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0        # the Action needs the PR base commit to diff
      - uses: slfguardian/package-guard@v1
        with:
          api-key: ${{ secrets.SLF_GUARDIAN_API_KEY }}
```

Get a free API key (500 checks per month) in seconds at **https://slfguardian.com/package-guard** (or `curl -s -X POST https://slfguardian.com/v1/keys`), then add it as a
repository secret named `SLF_GUARDIAN_API_KEY`.

## What it checks

For every dependency **added or changed** in a PR it calls the Package Guard API and reports a verdict:

- `block` — the package does not exist in the registry (invented name), so installing it would run an unknown package. Fails the job by default.
- `review` — likely typosquat of a popular package (`expresss`, `lodahs`), a pinned version with known vulnerabilities, or a version that does not exist
- `warn` — deprecated releases, advisories on unpinned packages, almost-unused packages
- `pass` — looks fine

Set `fail-on: review` to also fail on typosquats and vulnerable pinned versions.
It reads added lines in `package.json`, `requirements*.txt`, `pyproject.toml`, `Pipfile`, `go.mod`, `Cargo.toml` and `pom.xml`; `Gemfile.lock` is checked through the lockfile scan (on by default).

## Accuracy

Measured on our own corpus (not a guarantee for your repo): the engine flagged **85.7%** of 307 malicious packages (89.2% with `warn` or higher) and produced false positives on **0.33%** of 598 benign packages. The corpus, the harness and every false positive and false negative by name are public: [slfguardian/package-guard-benchmark](https://github.com/slfguardian/package-guard-benchmark).

## Supported ecosystems

npm, PyPI, Go modules (`go.mod`, `go.sum`), Rust crates (`Cargo.toml`, `Cargo.lock`), Maven (`pom.xml`) and RubyGems (`Gemfile.lock`). Direct dependencies are checked from manifest changes; lockfile entries (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `poetry.lock`, `Pipfile.lock`, `uv.lock`, `go.sum`, `Cargo.lock`, `Gemfile.lock`) go through the same `scan-lockfiles` / `max-transitive` flow.

## Lockfiles and transitive dependencies

By default (`scan-lockfiles: true`) it also compares lockfiles between the PR base and head and
checks **only the resolved packages that are new or whose resolved version changed**:

- npm: `package-lock.json` (v1/v2/v3), `yarn.lock` (classic and berry), `pnpm-lock.yaml`
- PyPI: `poetry.lock`, `Pipfile.lock`, `uv.lock`
- Go, Rust and RubyGems: `go.sum`, `Cargo.lock`, `Gemfile.lock`

Transitive packages are sent with exact versions in the same 20-per-call batches; `max-transitive`
(default 200) caps how many are checked per run (extra ones are noted in the PR comment). The PR
comment and step summary add a line like "Also checked 47 new transitive packages from lockfiles: 1 need review"
and mark transitive rows with `(transitive)`. Set `scan-lockfiles: false` to check only direct manifests.

## Pricing

| Plan | Price | Checks |
|---|---|---|
| Free | $0 | 500 checks per month, renews every month, no card |
| **Starter** (individuals, small teams) | **$9 / month** | 2,000 checks per month — [subscribe](https://buy.polar.sh/polar_cl_HrAM4nYxKI1GIO4cCxioS6yPQVaPfHAQ2UNGB4P5xaC) |
| **Team** (private repos, CI at scale) | **$19 / month** | 10,000 checks per month — [subscribe](https://buy.polar.sh/polar_cl_nvGicOsZUjkHvuWJ5ZRe5IHUa8XXsosIMmpL713ZAEc) |

One API key can also be used with the [SLF Guardian Security API and MCP server](https://slfguardian.com/api) for AI agents. Each product has its own monthly quota of checks.

After payment your API key is shown once on the confirmation page. If you already have a free key
registered with the same e-mail, the monthly checks are added to that key instead.

## Inputs

| Input | Default | Description |
|---|---|---|
| `api-key` | `""` | Your SLF Guardian API key. Without a valid key the Action only prints a warning; it never fails your build on billing. |
| `fail-on` | `block` | Lowest verdict that fails the job: `block`, `review`, `warn`, or `never`. |
| `comment` | `true` | Post (and update) one summary comment on the PR (needs `pull-requests: write`). |
| `github-token` | `${{ github.token }}` | Token used for the PR comment. |
| `api-base` | `https://slfguardian.com` | API base URL. |
| `scan-lockfiles` | `true` | Also check new/changed transitive packages from lockfiles. |
| `max-transitive` | `200` | Maximum transitive packages to check per run. |

## Notes

- The Action never fails your build on its own errors (network, out of credits); it only fails on
  dependency verdicts at or above `fail-on`.
- Only dependencies that are **new or changed version** in the PR are checked; existing ones are skipped.
- One batch of up to 20 packages uses 1 check.

## CLI for other CI systems

Use the CLI on GitLab, Bitbucket, Jenkins, CircleCI and pre-commit: [`slf-package-guard` on npm](https://www.npmjs.com/package/slf-package-guard) · [source on GitHub](https://github.com/slfguardian/slf-package-guard).

## Terms, privacy and refunds

SLF Guardian · [slfguardian.com](https://slfguardian.com) · team@slfguardian.com. Paid plans are processed by [Polar](https://polar.sh) as merchant of record. Read the [Terms of Service](https://slfguardian.com/terms), [Privacy Policy](https://slfguardian.com/privacy) and [Refund & Cancellation Policy](https://slfguardian.com/refund) (14-day refund on the first paid charge, cancel any time from the Polar customer portal). Contact: team@slfguardian.com or https://slfguardian.com/contact.

---

Made by [SLF Guardian](https://slfguardian.com). Package Guard checks new and changed dependencies in pull requests before they are installed.
