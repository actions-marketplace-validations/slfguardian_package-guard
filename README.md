# SLF Guardian Package Guard

A GitHub Action that checks **newly added npm and PyPI dependencies** in a pull request and
**fails the check** when a dependency does not exist in the registry (hallucinated by an AI
assistant), and flags typosquats, known vulnerabilities and deprecated releases — before anything gets installed.

AI coding assistants (Claude Code, Cursor, Copilot) sometimes invent package names that do not
exist. The moment an attacker registers that name, every install becomes a supply-chain attack
("slopsquatting"). This Action catches that in CI.


**See it live:** [demo pull request](https://github.com/slfguardian/package-guard-demo/pull/1) — two invented packages fail the check, a typosquat and vulnerable pins are flagged for review.

## What it checks

For every dependency **added** in a PR it calls the SLF Guardian API and reports a verdict:

- `block` — the package does not exist in the registry (hallucinated name). Fails the job by default.
- `review` — likely typosquat of a popular package (`expresss`, `lodahs`), a pinned version with known vulnerabilities, or a version that does not exist
- `warn` — deprecated releases, advisories on unpinned packages, almost-unused packages
- `pass` — looks fine

Set `fail-on: review` to also fail on typosquats and vulnerable pinned versions.
It reads added lines in `package.json`, `requirements*.txt`, `pyproject.toml` and `Pipfile`.

## Lockfiles and transitive dependencies

By default (`scan-lockfiles: true`) it also compares lockfiles between the PR base and head and
checks **only the resolved packages that are new or whose resolved version changed**:

- npm: `package-lock.json` (v1/v2/v3), `yarn.lock` (classic and berry), `pnpm-lock.yaml`
- PyPI: `poetry.lock`, `Pipfile.lock`, `uv.lock`

Transitive packages are sent with exact versions in the same 20-per-call batches; `max-transitive`
(default 200) caps how many are checked per run (extra ones are noted in the PR comment). The PR
comment and step summary add a line like "Also checked 47 new transitive packages from lockfiles: 1 need review"
and mark transitive rows with `(transitive)`. Set `scan-lockfiles: false` to check only direct manifests.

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

Get a free API key (500 checks per month) in seconds at **https://slfguardian.com/api**, then add it as a
repository secret named `SLF_GUARDIAN_API_KEY`.

## Pricing

| Plan | Price | Checks |
|---|---|---|
| Free | $0 | 500 checks per month, renews every month, no card |
| **Starter** (individuals, small teams) | **$9 / month** | 2,000 checks per month — [subscribe](https://buy.polar.sh/polar_cl_HrAM4nYxKI1GIO4cCxioS6yPQVaPfHAQ2UNGB4P5xaC) |
| **Team** (private repos, CI at scale) | **$19 / month** | 10,000 checks per month — [order by e-mail](mailto:team@slfguardian.com?subject=Package%20Guard%20Team%20plan) (card checkout opens soon) |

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

## Terms, privacy and refunds

SLF Guardian is an individual seller; there is no registered company behind it. Paid plans are processed by [Polar](https://polar.sh) as merchant of record. Read the [Terms of Service](https://slfguardian.com/terms), [Privacy Policy](https://slfguardian.com/privacy) and [Refund & Cancellation Policy](https://slfguardian.com/refund) (14-day refund on the first paid charge, cancel any time from the Polar customer portal). Contact: team@slfguardian.com or https://slfguardian.com/contact.

---

Made by [SLF Guardian](https://slfguardian.com). Security checks an AI agent (or your CI) can call
before it installs a dependency, runs a command or trusts a link.


## Supported ecosystems (Task 8)

The action now also scans **Go modules** (`go.mod`, `go.sum`), **Rust crates** (`Cargo.toml`, `Cargo.lock`), **Maven** (`pom.xml`) and **RubyGems** (`Gemfile.lock`) in addition to npm and PyPI. Direct dependencies are checked from manifest changes; lockfile entries (`go.sum`, `Cargo.lock`, `Gemfile.lock`) go through the same `scan-lockfiles` / `max-transitive` flow as npm/PyPI lockfiles.
