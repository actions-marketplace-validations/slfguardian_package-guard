# SLF Guardian Package Guard

A GitHub Action that checks **newly added npm and PyPI dependencies** in a pull request and
**blocks the merge** when a dependency is hallucinated, typosquatted, deprecated/yanked, or
carries a known vulnerability — before it ever gets installed.

AI coding assistants (Claude Code, Cursor, Copilot) sometimes invent package names that do not
exist. The moment an attacker registers that name, every install becomes a supply-chain attack
("slopsquatting"). This Action catches that in CI.

## What it checks

For every dependency **added** in a PR it calls the SLF Guardian API and reports a verdict:

- `block` — the package does not exist in the registry (hallucinated / typosquat), or is otherwise unsafe to install
- `review` / `warn` — known vulnerabilities (OSV/CVE), deprecated/yanked releases, suspicious install scripts, maintainer/age anomalies, near-miss of a popular name
- `pass` — looks fine

It reads added lines in `package.json`, `requirements*.txt`, `pyproject.toml` and `Pipfile`.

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
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0        # the Action needs the PR base commit to diff
      - uses: slfguardian/package-guard@v1
        with:
          api-key: ${{ secrets.SLF_GUARDIAN_API_KEY }}
```

Get a free API key (50 calls) in seconds at **https://slfguardian.com/api**, then add it as a
repository secret named `SLF_GUARDIAN_API_KEY`.

## Pricing

| Plan | Price | Checks |
|---|---|---|
| Free | $0 | 50 checks per key, no card |
| **Team** (private repos, CI at scale) | **$29 / month** | 10,000 checks per month — [subscribe](https://buy.polar.sh/polar_cl_nvGicOsZUjkHvuWJ5ZRe5IHUa8XXsosIMmpL713ZAEc) |

After payment your API key is shown once on the confirmation page. If you already have a free key
registered with the same e-mail, the monthly checks are added to that key instead.

## Inputs

| Input | Default | Description |
|---|---|---|
| `api-key` | `""` | Your SLF Guardian API key. Without one, free x402 credits are used and the job never fails on billing. |
| `fail-on` | `block` | Lowest verdict that fails the job: `block`, `review`, `warn`, or `never`. |
| `comment` | `true` | Post a summary comment on the PR (needs `pull-requests: write`). |
| `api-base` | `https://slfguardian.com` | API base URL. |

## Notes

- The Action never fails your build on its own errors (network, out of credits); it only fails on
  dependency verdicts at or above `fail-on`.
- Only **added** dependencies are checked, so existing dependencies do not slow your PRs down.

---

Made by [SLF Guardian](https://slfguardian.com). Security checks an AI agent (or your CI) can call
before it installs a dependency, runs a command or trusts a link.
