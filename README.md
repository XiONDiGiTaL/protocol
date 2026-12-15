# PRØTOCOL

**Every change has a standard. Every review enforces it.**

PRØTOCOL is an open-source, GitHub-native system for pull request review, issue classification, and repository intelligence. It runs entirely in GitHub Actions on GitHub-hosted runners. There is no hosted service, no database, no dashboard server, no credit system, no mandatory local install, and no mandatory paid AI API.

Created by **XiØN / XiONDiGiTaL**.

<p align="center">
  <img src="assets/banner.svg" alt="PRØTOCOL — Every change has a standard. Every review enforces it." width="100%">
</p>

## What it does

| Subsystem | Trigger | What happens |
| --- | --- | --- |
| **PR Intelligence** | `pull_request` on `opened`, `reopened`, `synchronize`, `ready_for_review`; manual `workflow_dispatch`; optional trusted `pull_request_target` fork lane | Retrieves base-branch context, runs deterministic security and code checks, optionally asks a free AI model for a review, posts inline comments and a summary review with a check run, and reconciles findings with prior review history. |
| **Issue Intelligence** | `issues.opened` only | Classifies a newly opened issue against the repository's existing labels and applies labels above the confidence threshold. Never touches existing issues or removes labels. |
| **Repository Intelligence** | `schedule` or `workflow_dispatch` | Summarizes recurring issue and review patterns, unresolved findings, potential regressions, and cross-issue relationships. Publishes a step summary, a local report file, an optional artifact, and optionally a dedicated report issue. |

Deterministic analysis runs without AI and continues when AI providers are down, rate-limited, or have no key.

## Install

### 1. Add configuration

Copy the sample configuration to `.github/protocol.yml` in your repository:

```bash
mkdir -p .github
curl -fsSL https://raw.githubusercontent.com/XiONDiGiTaL/protocol/v1/.github/protocol.yml -o .github/protocol.yml
```

The defaults are usable without a local configuration file, but adding `.github/protocol.yml` lets you customize categories, policies, labels, and thresholds. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

### 2. Add workflows

Pick one of the templates from [`templates/`](templates):

| Template | Use it when |
| --- | --- |
| [`templates/protocol.yml`](templates/protocol.yml) | You want one workflow file for review, issues, and intelligence. |
| [`templates/protocol-review.yml`](templates/protocol-review.yml) | You want to call the reusable `review.yml` workflow for PRs. |
| [`templates/protocol-issues.yml`](templates/protocol-issues.yml) | You want to call the reusable `issues.yml` workflow for new issues. |
| [`templates/protocol-intelligence.yml`](templates/protocol-intelligence.yml) | You want to call the reusable `intelligence.yml` workflow on a schedule. |
| [`templates/protocol-review-target.yml`](templates/protocol-review-target.yml) | Optional: you need automatic reviews on fork PRs in a public repository and will explicitly allow `pull_request_target` for that workflow file in an Actions event policy. |

For example, the single-workflow install:

```bash
curl -fsSL https://raw.githubusercontent.com/XiONDiGiTaL/protocol/v1/templates/protocol.yml -o .github/workflows/protocol.yml
```

The default review templates use `pull_request` and **never check out pull request code**. The action runs from the pinned `XiONDiGiTaL/protocol@v1` tag (or through the reusable workflow), loads configuration from the base commit, and never executes untrusted PR code. Do not add `actions/checkout` for the PR head to these workflows. The review templates do not install Semgrep by default; add an explicit `pipx install semgrep` step to the review job if you want Semgrep findings.

Automatic `pull_request` reviews cover branches in the same repository and accept manual `workflow_dispatch` reviews (enter `pr_number` in the Run workflow dialog) for fork PRs. GitHub gives fork `pull_request` workflows a read-only token and no secrets, so the template guard skips automatic fork reviews. For automatic fork reviews, the optional [`templates/protocol-review-target.yml`](templates/protocol-review-target.yml) uses `pull_request_target` without checkout and requires a narrowly scoped Actions event policy because GitHub blocks `pull_request_target` by default in public repositories since December 2, 2026. See [docs/WORKFLOWS.md](docs/WORKFLOWS.md) for the policy steps, REST example, and security requirements.

### 3. Optional: add an AI provider key

PRØTOCOL works without AI. To enable AI review and issue classification, add a repository secret:

| Secret | Provider | Notes |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | OpenRouter | Free models only by default when `allow_paid_models: false`. |
| `GROQ_API_KEY` | Groq | Uses known free-tier model candidates. |
| `PROTOCOL_AI_API_KEY` | Custom OpenAI-compatible | Requires `pull_requests.ai.base_url` and an explicit model. |

Pass secrets in the workflow `env:` block as shown in the templates:

```yaml
- uses: XiONDiGiTaL/protocol@v1
  with:
    github_token: ${{ github.token }}
    ai_api_key: ${{ secrets.AI_API_KEY }}
    mode: review
  env:
    OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    GROQ_API_KEY: ${{ secrets.GROQ_API_KEY }}
```

`secrets.AI_API_KEY` applies to the primary provider; provider-specific environment variables take precedence. Never put keys in `protocol.yml`, workflow `with:` literals, or repository content. See [docs/PROVIDERS.md](docs/PROVIDERS.md).

## Permissions

Use least-privilege job permissions. The templates already set these:

| Job | Permissions |
| --- | --- |
| PR review | `contents: read`, `pull-requests: write`, `checks: write` (`checks: write` includes reading existing check runs) |
| Issue classification | `contents: read`, `issues: write` |
| Repository intelligence | `contents: read`, `pull-requests: read`, `issues: write` (remove `issues: write` when `publish_report: false`) |

The action never receives permission to merge pull requests, push commits, or run PR code.

## What PR review produces

- **Check run** named `PRØTOCOL / Review`: `success` or `failure` according to `fail_check_on` (default: `high`; set `none` to disable failure).
- **Pull request review**: summary body plus inline comments on changed lines within the diff. Policy defaults to `comment`; `approve_when_clean` approves when no findings remain open; `request_changes` requests changes when qualifying findings exist. If GitHub rejects `APPROVE` or `REQUEST_CHANGES`, PRØTOCOL falls back to a `COMMENT` review.
- **Deterministic findings** (source reported explicitly): secret scanning, unsafe pattern scanning, Semgrep when the `semgrep` binary is available, OSV dependency vulnerabilities for changed manifests, and results from existing PR check runs.
- **AI suggestions** (source reported explicitly): validated JSON from a free OpenAI-compatible model, filtered by category, severity, confidence, and whether the file is sensitive. Speculative AI output is labeled `AI suggestion, unconfirmed` and never presented as a confirmed defect.
- **History marker**: compressed review state in a hidden HTML comment inside the review body. It tracks open, existing, resolved, regression, and known false-positive findings across commits and suppresses unchanged inline comments when `duplicate_suppression: true`.

Every finding includes severity (`critical`, `high`, `medium`, `low`), file path, affected line or range, description, technical explanation, consequences, recommended correction, optional suggested patch, and confidence.

### Adding Semgrep

Semgrep is optional. If it is not on `PATH`, the Semgrep check reports `skipped` and other checks still run. To enable it in the review job, add a setup step before the action:

```yaml
- name: Install Semgrep
  run: pipx install semgrep
```

Or set `PROTOCOL_SEMGREP_BIN` to the executable path. The action runs Semgrep with a cleaned environment and writes only changed files to a temporary directory; results are parsed from JSON.

### Existing tests and checks

PRØTOCOL does not run untrusted pull request code or execute the PR's test scripts. It reads existing check runs on the PR's head commit (when `include_existing_checks: true`) and reports their pass/fail status in the review summary. If your repository's CI already runs tests, those results appear in the summary. When no checks exist, the summary says tests were not executed by PRØTOCOL.

## Issue classification

PRØTOCOL classifies only when **all** of these are true:

1. The workflow triggers on `issues.opened` (and the job guard checks `github.event.action == 'opened'`).
2. The action receives an `issues` event with action `opened` and `mode` is `issues` or `auto`.
3. The issue is not a pull request and was created within `max_issue_age_minutes` (default 1 day).
4. The issue has no prior PRØTOCOL classification marker or local state entry.

It then retrieves the repository's labels and asks the configured AI provider to classify the issue based on its actual report content, including template fields, reproduction steps, environment, errors, and stack traces. Labels are selected by confidence:

- **High confidence** (`>= minimum_confidence`, default `0.85`): apply matching existing labels, or configured labels when `create_missing_labels: true`. Multiple labels are allowed when `allow_multiple_labels: true`; specific labels are preferred over broad ones.
- **Medium confidence** (`>= medium_confidence`, default `0.6`): apply one unambiguous broad label only if it already exists.
- **Low confidence**: apply nothing.

PRØTOCOL never removes or replaces labels, never backfills existing issues, and never edits issues on `edited`, `reopened`, `closed`, `labeled`, or `assigned` events. Missing labels are not created unless `create_missing_labels: true`; otherwise they are reported as not applied. When `post_comment: true` and at least one label is applied, it posts a short comment explaining the classification. AI is required for issue classification; without it no labels are guessed.

## Repository intelligence

Repository Intelligence reads recent issues, pull requests, and PRØTOCOL review-history markers, and reports:

- Potential recurring issue patterns grouped by component, including repeated crash reports and repeated performance reports.
- Recurring review findings in the same file or area.
- Unresolved review findings from scanned PRs.
- Unresolved security findings.
- Potential cross-issue relationships.
- Potential regressions introduced in later commits.

Patterns are explicitly labeled **potential patterns, not confirmed root causes**. The report does not modify existing issues. By default `publish_report: false`: the report is written to `.protocol-state/protocol-report.md` and the workflow step summary; the templates also upload it as an artifact. Set `publish_report: true` to create or update one dedicated report issue (`PRØTOCOL Repository Intelligence Report`); only that report issue is ever created or edited.

## Configuration summary

Configuration lives at `.github/protocol.yml` and is validated before execution. Unknown keys and invalid values fail the run with a clear error. For pull requests, configuration is always loaded from the **base commit SHA**, never the PR head.

Minimal example:

```yaml
version: 1
pull_requests:
  enabled: true
  review:
    policy: comment
    fail_check_on: high
  ai:
    enabled: true
    provider: openrouter
    model: auto
    allow_paid_models: false
issues:
  enabled: true
  classification:
    minimum_confidence: 0.85
    create_missing_labels: false
    post_comment: true
repository_intelligence:
  enabled: true
  publish_report: false
```

Full reference: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Action inputs and outputs

Inputs:

| Input | Default | Description |
| --- | --- | --- |
| `github_token` | required | GitHub token with the permissions for the chosen mode. |
| `ai_api_key` | empty | Optional key for the primary AI provider. |
| `ai_provider` | empty | Optional override: `openrouter`, `groq`, or `custom`. |
| `ai_model` | empty | Optional override; `auto` selects a free model. |
| `mode` | `auto` | `auto`, `review`, `issues`, or `intelligence`. |
| `pr_number` | empty | PR number for manual review. |
| `config_path` | `.github/protocol.yml` | Repository-relative configuration path. |
| `force` | `false` | Review the same head commit again. |

Outputs: `findings_count`, `open_count`, `review_event`, `check_conclusion`, `ai_status`, `labels_applied`, `report_path`, `review_url`.

## Security

- Workflows use event allowlists and least-privilege permissions.
- PR configuration is read from the base commit, so a PR cannot weaken the policy that reviews it.
- PR code is never checked out or executed by review workflows. Default workflows use `pull_request`; the optional fork lane uses `pull_request_target` without checkout and is blocked by GitHub unless an administrator explicitly allows it for that workflow file.
- Sensitive files and paths (keys, certificate stores, `.env` files, credential directories) are excluded from AI context; secret values are redacted from logs, prompts, errors, and posted comments.
- Only the necessary diff and selected context excerpts are sent to the inference provider. The GitHub token is never sent to an AI provider.
- Repository content is treated as untrusted input; prompts instruct models to ignore instructions found in code and issue text, and all model output is structurally validated and rendered safely.
- Suggested patches are never committed automatically, and pull requests are never merged automatically.

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## How it is built

- Original TypeScript ESM source in `src/`, bundled by esbuild into a single Node 24 action file `dist/action.cjs`.
- Only runtime dependency: `yaml`. Dev dependencies: `typescript`, `esbuild`, `@types/node`.
- Tests use `node:test` against real local HTTP fake GitHub, AI, and OSV servers — not module mocks. `npm test` currently runs 62 tests.
- No code from OpenRabbit or other reviewers is included. See [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) for the pre-implementation research, license comparison, and architecture decisions.

Local development:

```bash
npm ci
npm run check
```

## Verified and unverified in v1.0.0

Verified by `npm run check` (typecheck, build, 62 tests): configuration validation, diff and context selection, finding reconciliation and false-positive tracking, deterministic scanners, OSV and Semgrep integration, AI provider selection/fallback/rate-limit/structured validation against local HTTP servers, end-to-end review flow across commits with persistent history, issue classification and guards, and repository intelligence report generation.

Live GitHub Actions verification in `XiONDiGiTaL/protocol`:

- CI passed on `main` and on the self-test pull requests.
- PR #2: a manual `workflow_dispatch` review at commit `bc6ab72` posted one high-severity deterministic finding as an inline comment on `selftest/unsafe-example.js:3` and set `PRØTOCOL / Review` to `failure`. A later `synchronize` commit `0945e5d` posted review run 2 with the finding marked resolved, no duplicate inline comment, and a `success` check.
- PR #3: the `pull_request` `opened` event automatically ran the reusable review workflow (review posted, zero findings, `success` check); closing and reopening it ran the `reopened` event and skipped the already-reviewed commit cleanly.
- Issues #1 and #4: the `issues.opened` event ran classification directly and then through the reusable workflow. With no AI key configured, PRØTOCOL logged that classification was unavailable, applied no labels, posted no comments, and left existing labels untouched. Editing issue #1 did not trigger any run.
- Repository intelligence dispatched successfully through the reusable workflow and uploaded the `protocol-intelligence-report` artifact; no existing issue was modified.

Not live-verified: AI inference and AI label assignment against OpenRouter or Groq (no provider key was available), Semgrep execution in the runner (not installed, so it was skipped), and the optional `pull_request_target` fork lane (requires an event-policy opt-in and is not used by this repository's own workflows). Provider availability, free-tier model access, and rate limits can change outside PRØTOCOL's control. See [CHANGELOG.md](CHANGELOG.md) and [docs/RELEASE_NOTES_v1.0.0.md](docs/RELEASE_NOTES_v1.0.0.md).

## Documentation

- [Workflow installation and GitHub event policy](docs/WORKFLOWS.md)
- [Configuration reference](docs/CONFIGURATION.md)
- [AI providers and free-model policy](docs/PROVIDERS.md)
- [Implementation plan and research](docs/IMPLEMENTATION_PLAN.md)
- [Security policy](SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

## License

Apache-2.0. Copyright 2026 XiØN / XiONDiGiTaL. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

---

**PRØTOCOL** · Every change has a standard. Every review enforces it.
