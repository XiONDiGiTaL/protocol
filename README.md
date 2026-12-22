<p align="center">
  <img src="assets/protocol-logo.svg?v=2" alt="PRØTOCOL wordmark" width="640">
</p>

<h1 align="center">PRØTOCOL</h1>

<p align="center"><em>Every change has a standard. Every review enforces it.</em></p>

<p align="center">
  An open-source, GitHub-native repository intelligence platform providing automated pull request reviews, issue classification, and repository health analysis through GitHub Actions.
</p>

<p align="center">
  <a href="https://github.com/XiONDiGiTaL/protocol/releases/latest"><img src="https://img.shields.io/github/v/release/XiONDiGiTaL/protocol?style=flat-square&amp;label=release&amp;color=3f80ff" alt="Release version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/XiONDiGiTaL/protocol?style=flat-square&amp;color=3f80ff" alt="License: Apache-2.0"></a>
  <a href="https://github.com/XiONDiGiTaL/protocol/actions/workflows/ci.yml"><img src="https://github.com/XiONDiGiTaL/protocol/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="https://github.com/XiONDiGiTaL/protocol/releases/latest"><img src="https://img.shields.io/github/release-date/XiONDiGiTaL/protocol?style=flat-square&amp;label=latest%20release&amp;color=3f80ff" alt="Latest release date"></a>
  <a href="https://github.com/XiONDiGiTaL/protocol/commits/main"><img src="https://img.shields.io/github/last-commit/XiONDiGiTaL/protocol?style=flat-square&amp;label=last%20commit&amp;color=3f80ff" alt="Last commit"></a>
</p>

---

## Introduction

PRØTOCOL reviews pull requests, classifies newly opened issues, and turns review history into repository-level insight. It runs where the work already happens: in GitHub Actions on GitHub-hosted runners.

There is no hosted service, database, dashboard server, local installation, credit balance, or mandatory paid AI subscription. PRØTOCOL uses GitHub-native APIs for pull requests, reviews, check runs, labels, issues, and comments.

It addresses four common maintenance problems:

- **Review coverage:** pull requests receive deterministic security and code checks, optional AI review, actionable inline findings, and a review check that can enforce a severity policy.
- **Issue classification:** newly opened issues are classified against the repository's own labels, without touching existing issues or removing maintainer-applied labels.
- **Issue triage:** issues can be investigated by a read-only workflow that retrieves repository context, evaluates proposed fixes, verifies references, selects an explicit outcome, and writes an evidence-based report without modifying the issue.
- **Repository awareness:** recurring defects, repeated findings, unresolved risks, and related issues and pull requests are summarized into a periodic intelligence report.

Deterministic analysis always runs, even when AI is unavailable. AI review is optional. Issue classification requires AI; when no provider is available, PRØTOCOL applies no labels and does not guess.

Free inference options are supported through OpenRouter free models, Groq free-tier candidates, and custom OpenAI-compatible endpoints. Free providers control their own availability, rate limits, model access, and usage policies. PRØTOCOL does not impose a credit system and does not promise unlimited free inference from third parties.

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Installation](#installation)
- [GitHub App](#github-app)
- [Configuration](#configuration)
- [AI providers](#ai-providers)
- [Security](#security)
- [Development and contributing](#development-and-contributing)
- [Project structure](#project-structure)
- [Roadmap](#roadmap)
- [License](#license)
- [Credits](#credits)

## Features

**Status key:** **Included** is implemented in v1.0.0. **Optional** is shipped in v1.0.0 but needs opt-in configuration or setup. **Planned** is not in v1.0.0; see [Roadmap](#roadmap).

### PR Intelligence

- **Automated pull request reviews** — Included. Reviews `opened`, `reopened`, `synchronize`, `ready_for_review`, `converted_to_draft`, and `review_requested` events for every pull request targeting the repository, regardless of its head repository, fork owner, author, or draft status, plus manual `workflow_dispatch` reviews. Unsupported actions are skipped before any write.
- **Inline review comments** — Included. Findings are anchored to validated lines in the pull request diff and posted with a summary review and a `PRØTOCOL / Review` check run.
- **Severity classification** — Included. Findings use `critical`, `high`, `medium`, or `low`, with configurable `minimum_severity`, `fail_check_on`, `request_changes_on`, and review policy.
- **Security analysis** — Included. Scans added lines for secrets and unsafe code patterns, and queries OSV for vulnerabilities in changed dependency manifests. Semgrep runs when installed (**Optional**); the templates install a pinned release by default and can skip it with the PROTOCOL_INSTALL_SEMGREP repository variable.
- **Static analysis independent of AI** — Included. Secret scanning, pattern scanning, dependency scanning, existing check reporting, and configured static tools run without an AI provider.
- **Relevant repository context** — Included. Retrieves bounded context from changed files, manifests, related source and test files, documentation, CI workflows, linked issues, commits, and previous findings.
- **Review history** — Included. Stores compressed state in a hidden marker in the review body so findings persist across commits without an external database.
- **Finding deduplication** — Included. Previously reported open findings are not reposted as duplicate inline comments when `duplicate_suppression: true`.
- **Resolution tracking and regressions** — Included. Resolved findings are recorded when a complete analysis no longer reports them; a resolved finding that returns in a later commit is marked as a regression.
- **Review policies** — Included. Supports `comment`, `approve_when_clean`, and `request_changes`, with a safe fallback to `COMMENT` if GitHub rejects a policy event. `reactions.review_decisions` adds explicit comment-only, approve-when-clean, and high-severity request-changes controls without duplicating decisions for the same commit or approving PRØTOCOL's own PRs.
- **Review reactions and persistent summary** — Included. Keeps one PRØTOCOL summary comment with a ✅/❌/⚠️ status badge, adds an in-progress 👀 reaction, then replaces only PRØTOCOL's own previous reaction with the final status. Human reactions are never modified. GitHub's API has only eight native reaction contents, so semantic aliases map to supported reactions as documented in [docs/CONFIGURATION.md](docs/CONFIGURATION.md#reactions).
- **AI review suggestions**: Optional (`pull_requests.ai.enabled`). AI findings are clearly labeled as unconfirmed suggestions, require evidence, and are validated against changed file paths and line bounds before posting. AI review never approves or merges a pull request.
- **Free AI inference engine**: Included. A central provider manager routes PR review, inline finding explanations, push analysis, issue classification, issue triage, and repository intelligence through free hosted providers. OpenRouter (`openrouter/free` or discovered free models), Groq (known free-tier candidates), NVIDIA NIM (known Free Endpoint candidates, default `nvidia/nemotron-3.5-lightning-30b-a3b`), and confirmed custom endpoints are supported, with strict free-only enforcement, provider priority, provider-specific and per-operation models, bounded retries and backoff, timeouts, provider health tracking, safe result caching, and bounded concurrency. Paid and partner-only models are blocked and no GitHub Models dependency exists.
- **Transparent AI status**: Included. Reports distinguish `completed with findings`, `completed with no findings`, `skipped`, `disabled`, `unavailable`, and `failed`, show provider and model identity, and count verified deterministic findings separately from unverified AI suggestions. Zero changed files, failed diff retrieval, unsupported files, and missing credentials are never reported as a successful review.
- **False-positive fingerprints** — Optional. Suppress known findings through `false_positive_fingerprints` without removing their history.
- **Existing checks** — Included. Reads existing check runs on the pull request commit and reports their status. PRØTOCOL does not execute repository test scripts or other untrusted PR code.

### Issue Intelligence

- **Read-only issue triage**: Optional (`issues.triage.enabled` and `pull_requests.ai.operations.triage.enabled`). Runs the seven stages: intake, classification, repository investigation (tree, ranked source files, comments, related issues and pull requests, recent commits), AI evaluation, independent verification, outcome selection, and reporting. It evaluates contributor-proposed fixes, checks whether functionality already exists, labels AI reasoning as unverified, validates file and line references, and produces one of nine outcomes plus a Markdown report. It never closes, relabels, edits, or comments on an issue, and it never claims tests or builds were run.
- **Classification of newly opened issues only** — Included. The workflow subscribes only to `issues.opened`, and the action enforces the event, action, issue age, and duplicate guards again before any write.
- **Repository-aware label discovery** — Included. Reads the repository's existing labels and prefers exact existing labels. Configured labels guide eligibility and descriptions.
- **Confidence-based classification** — Included. High-confidence matches apply labels; medium confidence can apply one unambiguous broad existing label; low confidence applies nothing.
- **Multiple relevant labels** — Included. Multiple labels are applied only when each is independently supported (`allow_multiple_labels: true`).
- **Specific labels preferred** — Included. Specific classifications are chosen over generic ones at equal confidence.
- **Existing issue protection** — Included. Existing issues are never edited, relabeled, backfilled, or reclassified. Editing, reopening, labeling, closing, or assigning an issue does not trigger classification. PRØTOCOL never removes or replaces labels.
- **No automatic historical backfilling** — Included. Issues that existed before PRØTOCOL was installed are never scanned, classified, or relabeled.
- **Missing label handling** — Included. Missing labels are reported and not applied by default. Creating configured missing labels requires explicit `create_missing_labels: true` and a high-confidence match.
- **Classification comment** — Optional (`post_comment`). Posts a short explanation when labels are applied. It does not claim the issue is diagnosed or resolved.
- **AI requirement**: Included behavior. Issue classification uses AI and applies no labels when no provider is available. Read-only triage uses the same provider manager; when AI is unavailable it reports the unavailable status and still lists retrieved deterministic context without inventing an outcome.
- **Issue reactions** — Optional (`reactions.issues.enabled`). Newly opened issues get an in-progress 👀 reaction and then ✅ or ⚠️ for classified or uncertain outcomes. PRØTOCOL never uses ❌ to reject a bug report and never modifies existing issue reactions.

### Repository Intelligence

- **Repository health analysis** — Included. Summarizes recent issue and pull request history into a repository report and workflow step summary.
- **Recurring issue detection** — Included. Groups classified issues by component and label to highlight potential patterns, including repeated crash reports and repeated performance reports.
- **Review finding correlation** — Included. Groups repeated review findings by file and category and lists unresolved review and security findings.
- **Historical analysis** — Included. Scans issues, pull requests, and PRØTOCOL review history within a configurable lookback window.
- **Issue and pull request relationships** — Included. Connects issues and pull requests through references, shared components, and token similarity.
- **Regression visibility** — Included. Reports regressions recorded in PRØTOCOL review history.
- **Downloadable intelligence reports** — Included. Writes `.protocol-state/protocol-report.md` and a step summary. The workflow templates upload it as the `protocol-intelligence-report` artifact.
- **Dedicated report issue** — Optional (`publish_report: true`). Creates or updates one dedicated report issue. No other existing issue is modified.
- **AI insights** — Optional (routed through the free AI provider manager when `pull_requests.ai.enabled` and `operations.intelligence.enabled` are true). Adds clearly labeled, unconfirmed advisory insights to the report; deterministic intelligence remains complete when AI is unavailable.
- **Evidence boundary** — Included behavior. Patterns are labeled as potential patterns, not confirmed root causes.

## Architecture

```mermaid
flowchart LR
    EV["GitHub Events<br/>pull_request · issues.opened<br/>schedule · workflow_dispatch"] --> ACT["PRØTOCOL GitHub Action<br/>dist/action.cjs · Node 24"]
    ACT --> PRI["PR Intelligence"]
    ACT --> ISS["Issue Intelligence"]
    ACT --> TRI["Issue Triage (read-only)"]
    ACT --> RPI["Repository Intelligence"]

    PRI --> API["GitHub APIs"]
    ISS --> API
    TRI --> API
    RPI --> API

    API --> OUT["Review comments, reactions and check runs<br/>Issue labels<br/>Repository reports"]

    PRI --> DET["Deterministic checks<br/>secrets · patterns · Semgrep · OSV"]
    PRI -.->|optional free AI review| AI["Free AI Provider Manager<br/>NVIDIA NIM · OpenRouter · Groq · confirmed custom"]
    ISS -.->|required for labels| AI
    TRI -.->|optional read-only AI investigation| AI
    RPI -.->|optional free AI insights| AI
```

The four subsystems are independent:

- **PR Intelligence** (`src/review.ts`) evaluates changed files, runs deterministic checks, optionally requests AI review with repository guidance and retrieved context, reconciles findings with stored history, and posts inline comments, a review summary, and a check run.
- **Issue Intelligence** (`src/issues.ts`) handles only newly opened issues, selects labels deterministically from validated AI suggestions, and optionally adds labels and a classification comment.
- **Issue Triage** (`src/triage.ts`) performs read-only issue investigation, retrieves targeted repository context, calls `src/ai/triage.ts`, independently verifies references, and writes `triage-report.md` and a step summary. It has no write path.
- **Repository Intelligence** (`src/intelligence.ts`) reads recent repository data and PRØTOCOL markers, then writes a report without modifying existing issues.

Key design points:

- Pull request configuration is always loaded from the **base commit**, never the pull request head, so a PR cannot change the policy that reviews it.
- Review state lives in a compressed hidden marker in the latest PRØTOCOL review body. PRØTOCOL keeps a persistent PR summary comment marked with `<!-- protocol:pr-summary:v1 -->` for its status reaction and summary; issue classification uses a hidden marker in its comment plus a best-effort local state file.
- Reactions are best-effort visual indicators: PRØTOCOL only adds or removes its own reactions, human reactions are untouched, and reaction failures do not block reviews or issue classification.
- All AI-assisted operations go through one provider manager. Free-only enforcement is always on: paid models and unverified models fail closed, provider quota and model availability are controlled by providers, and static analysis never depends on AI.
- PR workflows never check out or execute pull request code. The action reads repository data through GitHub APIs.
- The default review templates use an API-only `pull_request_target` lane that never checks out or executes head code. Every pull request is eligible when its base repository is the target repository, including forks, external repositories, first-time contributors, drafts, reopened pull requests, and updated commits. Public repositories need a narrowly scoped Actions event policy; see [Workflow installation and GitHub event policy](docs/WORKFLOWS.md).
- Review outcomes distinguish `passed`, `failed`, `blocked` (environment or permission limitation), and `incomplete` (analysis limits or unavailable optional tools). `passed` means the checks that actually ran passed; it never means unexecuted tests passed, and PRØTOCOL does not approve merely because processing succeeded.

## Installation

PRØTOCOL is installed into a repository with GitHub Actions. No local installation or hosted service is needed.

### Prerequisites

- A GitHub repository with Actions enabled.
- Optional: an API key from a supported AI provider for AI review and issue classification.
- Semgrep (included by default in the templates): the review and push templates install pinned Semgrep `1.190.0` on `ubuntu-latest`. For self-hosted runners or custom setups, install `semgrep` yourself and set `PROTOCOL_SEMGREP_BIN`, or disable Semgrep in configuration. Set repository variable `PROTOCOL_INSTALL_SEMGREP` to `false` to skip the template install.
- Optional: a custom OpenAI-compatible inference endpoint.

### 1. Add configuration

Copy the sample configuration from this repository into `.github/protocol.yml`:

```bash
mkdir -p .github
curl -fsSL https://raw.githubusercontent.com/XiONDiGiTaL/protocol/v1/.github/protocol.yml -o .github/protocol.yml
```

The action uses built-in defaults when the file is absent, but adding `.github/protocol.yml` lets you control review policy, categories, labels, and thresholds. The file is validated before execution; invalid keys or values fail before any review or label write. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for every option.

### 2. Add workflows

Use one workflow for everything, or use the separate reusable workflow callers. All templates are in [`templates/`](templates) and call `XiONDiGiTaL/protocol@v1` or its reusable workflows. Pin a commit SHA instead of `@v1` if your organization requires immutable action references.

**Single workflow**

```bash
mkdir -p .github/workflows
curl -fsSL https://raw.githubusercontent.com/XiONDiGiTaL/protocol/v1/templates/protocol.yml -o .github/workflows/protocol.yml
```

[`templates/protocol.yml`](templates/protocol.yml) sets up:

- review on `pull_request_target` (`opened`, `reopened`, `synchronize`, `ready_for_review`, `converted_to_draft`, `review_requested`) for every PR targeting this repository, and manual review through `workflow_dispatch` (`mode: review`, `pr_number`, optional `force`);
- issue classification on `issues.opened` only;
- repository intelligence on a weekly schedule and manual `workflow_dispatch` (`mode: intelligence`);
- a step that uploads the intelligence report artifact.

It uses top-level `permissions: {}` and grants permissions only at job level. It does not check out pull request code.

**Separate reusable callers**

| Template | Copy to | Purpose |
| --- | --- | --- |
| [`templates/protocol-review.yml`](templates/protocol-review.yml) | `.github/workflows/protocol-review.yml` | Calls reusable [`review.yml`](.github/workflows/review.yml) for PR review events and manual reviews. |
| [`templates/protocol-issues.yml`](templates/protocol-issues.yml) | `.github/workflows/protocol-issues.yml` | Calls reusable [`issues.yml`](.github/workflows/issues.yml) for `issues.opened` only. |
| [`templates/protocol-intelligence.yml`](templates/protocol-intelligence.yml) | `.github/workflows/protocol-intelligence.yml` | Calls reusable [`intelligence.yml`](.github/workflows/intelligence.yml) on a weekly schedule and manual dispatch. |
| [`templates/protocol-review-target.yml`](templates/protocol-review-target.yml) | `.github/workflows/protocol-review-target.yml` | Explicit `pull_request_target` caller for an Actions event policy scoped to a dedicated workflow filename. Do not use it together with `protocol-review.yml`. |

All review templates use `pull_request_target` without checkout, so every pull request targeting this repository enters the same review pipeline, including internal branches, personal and organization forks, first-time contributors, contributors without write access, and external head repositories. Eligibility never depends on the head repository. Maintainers can still run a manual review with `workflow_dispatch`; see [Run a manual review](#5-run-a-manual-review).

**GitHub Actions policy requirement**

GitHub blocks `pull_request_target` by default in public repositories since December 2, 2026. A repository administrator must create a narrowly scoped Actions event policy that allows `pull_request_target` for the review workflow file (for example `.github/workflows/protocol.yml` or `.github/workflows/protocol-review.yml`). The policy steps, REST example, and security requirements are in [docs/WORKFLOWS.md](docs/WORKFLOWS.md). Never add pull request checkout or build steps to that workflow; PRØTOCOL inspects head content through the GitHub API only. The templates' only shell step is the optional pinned Semgrep install, which never reads pull request content and runs before the App token step.

### 3. Confirm GitHub Actions permissions

The templates already set least-privilege permissions. Keep these permissions if you adapt the workflows:

| Job | Required permissions |
| --- | --- |
| PR review | `contents: read`, `pull-requests: write`, `issues: write`, `checks: write` |
| Issue classification | `contents: read`, `issues: write` |
| Repository intelligence | `contents: read`, `pull-requests: read`, `issues: write` |

`checks: write` also allows reading existing check runs. The review job grants `issues: write` so it can create or update its persistent PR summary comment and manage its own reactions; `issues: write` on the issue job also covers issue reactions. The intelligence job grants `issues: write` so it can create or update its dedicated report issue when `publish_report: true`. Remove `issues: write` from that job if you keep `publish_report: false`.

No job receives `contents: write`. The action cannot push commits or merge pull requests.

### 4. Optional: configure an AI provider

PRØTOCOL works without AI for deterministic review checks. To enable AI review and issue classification, add a repository secret under **Settings → Secrets and variables → Actions** and pass it to the workflow.

| Secret | Used for |
| --- | --- |
| `OPENROUTER_API_KEY` | OpenRouter primary or fallback provider. |
| `GROQ_API_KEY` | Groq primary or fallback provider. |
| `PROTOCOL_AI_API_KEY` | Custom OpenAI-compatible provider when `api_key_env` is not set. |
| `AI_API_KEY` | Optional action input that applies to the primary provider. Provider-specific environment variables take precedence. |

The templates map the secrets to the action's environment:

```yaml
- uses: XiONDiGiTaL/protocol@v1
  with:
    github_token: ${{ github.token }}
    ai_api_key: ${{ secrets.AI_API_KEY }}
    mode: review
  env:
    OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    GROQ_API_KEY: ${{ secrets.GROQ_API_KEY }}
    PROTOCOL_AI_API_KEY: ${{ secrets.PROTOCOL_AI_API_KEY }}
```

Never put API keys in `.github/protocol.yml`, workflow `with:` literals, or repository files. See [AI providers](#ai-providers) and [docs/PROVIDERS.md](docs/PROVIDERS.md) for provider setup, free-model rules, fallback, and failure behavior.

### 5. Run a manual review

- **Single workflow:** open **Actions → PRØTOCOL → Run workflow**, choose `mode: review`, enter the pull request number in `pr_number`, and optionally enable `force`.
- **Separate review workflow:** open **Actions → PRØTOCOL Review → Run workflow**, enter `pr_number`, and optionally enable `force`.

A manual review runs from the default branch workflow with the repository's write token and configured secrets. It is useful for fork PRs and for re-checking a pull request without a new commit. `force: true` re-reviews the same head commit even when PRØTOCOL history already contains a review for it.

### 6. Enable repository intelligence

Repository intelligence is enabled by default in `.github/protocol.yml`. To configure it:

```yaml
repository_intelligence:
  enabled: true
  recurring_issue_detection: true
  recurring_review_detection: true
  publish_report: false
```

The templates run repository intelligence weekly (`cron: '17 6 * * 1'`) and on manual `workflow_dispatch`. Each run:

- writes `.protocol-state/protocol-report.md`;
- adds the report to the workflow step summary;
- uploads the `protocol-intelligence-report` artifact through the template's `actions/upload-artifact` step.

Set `publish_report: true` to create or update one dedicated report issue. PRØTOCOL does not modify any other existing issue. Adjust the schedule or remove the `schedule:` trigger in your copied workflow if you prefer manual runs only.

### 7. Semgrep setup and trade-off

The review and push templates install a pinned Semgrep release (`1.190.0`) on the hosted `ubuntu-latest` runner before the PRØTOCOL action runs. This keeps Semgrep enabled by default and prevents reviews from ending `incomplete` because the `semgrep` binary is missing. The install uses `pipx` in a user-owned environment and does not check out or execute repository or pull request code. It runs before the PRØTOCOL GitHub App token step, so no App token exists while packages are downloaded.

**Setup switch:** To skip the install, create a repository variable named `PROTOCOL_INSTALL_SEMGREP` with the value `false` under **Settings → Secrets and variables → Actions → Variables**. Any other value, or leaving it unset, keeps the install enabled. The separate reusable callers pass this switch to the reusable review workflow; `.github/workflows/review.yml` also exposes an `install_semgrep` boolean input for direct callers (default `true`).

**Trade-off:** The install adds network access to PyPI and runner setup time to each review and push job. Semgrep is pinned to avoid silent engine or rule changes, but its transitive Python dependencies are resolved at install time and are not hash-locked; update the pinned version in the templates deliberately. If the install fails, the job fails before analysis.

If you skip the install (or use a self-hosted runner without `pipx`), Semgrep remains enabled by default. When the binary is absent, PRØTOCOL reports `skipped` and marks an analysis with enabled Semgrep as `incomplete` (neutral check) instead of silently passing. Choose one of these alternatives:
- disable Semgrep in `.github/protocol.yml` (`pull_requests.review.semgrep.enabled: false`) when you do not want the check; or
- provide your own Semgrep installation before the action and set `PROTOCOL_SEMGREP_BIN` to its executable path.

The config key remains `pull_requests.review.semgrep`; push analysis reuses that Semgrep setting.

## GitHub App

PRØTOCOL can authenticate as its own GitHub App named **PRØTOCOL Reviews** instead of the workflow's default `GITHUB_TOKEN`. GitHub Actions remains the execution environment.

When repository secrets `PROTOCOL_APP_ID` and `PROTOCOL_APP_PRIVATE_KEY` are set, workflows mint a short-lived installation token with the pinned `actions/create-github-app-token` action. Reviews, review comments, issue comments, labels, reactions, and check runs then appear under the bot handle `protocol-reviews[bot]` instead of `github-actions[bot]`.

If either secret is missing, token creation is skipped and PRØTOCOL falls back to `github.token`. Existing installations stay compatible.

- **App name:** `PRØTOCOL Reviews`
- **Bot handle:** `protocol-reviews[bot]`
- **Repository permissions:** Metadata read, Contents read, Pull requests write, Issues write, Checks write
- **Required secrets:** `PROTOCOL_APP_ID`, `PROTOCOL_APP_PRIVATE_KEY`

Grant only these permissions, leave webhooks off, and install the App only on repositories that need it. Keep the private key in Actions secrets. Never commit it or pass it to the PRØTOCOL action.

See [docs/WORKFLOWS.md](docs/WORKFLOWS.md#github-app-identity-protocol-reviewsbot) for setup steps, per-job token permissions, verification, and troubleshooting.

## Configuration

Configuration lives at `.github/protocol.yml`. PRØTOCOL validates it before execution: unknown keys and invalid values produce a clear error. For pull requests, the file is loaded from the base commit SHA. For issue classification and repository intelligence, it is loaded from the default branch head.

All fields are optional. This example is valid against the configuration schema:

```yaml
version: 1

general:
  enabled: true
  log_level: info

pull_requests:
  enabled: true
  review:
    categories:
      - correctness
      - security
      - performance
      - maintainability
      - testing
    minimum_severity: low
    duplicate_suppression: true
    policy: comment              # comment | approve_when_clean | request_changes
    fail_check_on: high          # critical | high | medium | low | none
  ai:
    enabled: true
    provider: openrouter         # openrouter | groq | custom
    model: auto
    free_only: true
    priority: [openrouter, groq, nvidia]
    providers:
      openrouter:
        enabled: true
        model: openrouter/free
      groq:
        enabled: true
        model: auto
      nvidia:
        enabled: true
        model: auto
    fallback: [groq, nvidia]
    fallback_behavior: next_provider  # next_provider | fail
    timeout_ms: 45000
    max_retries: 2
    max_retry_delay_ms: 5000
    structured_retries: 1
    max_output_tokens: 4000
    max_context_chars: 60000
    max_concurrency: 2
    cache:
      enabled: true
      ttl_ms: 300000
      max_entries: 50
    operations:
      review:
        enabled: true
      issues:
        enabled: true
      intelligence:
        enabled: true

issues:
  enabled: true
  classification:
    minimum_confidence: 0.85
    medium_confidence: 0.6
    allow_multiple_labels: true
    create_missing_labels: false
    post_comment: true
  labels:
    crash:
      description: Application crashes or terminates unexpectedly
    launch-failure:
      description: Application or game fails to launch
    bug:
      description: Functional defect

reactions:
  enabled: true
  pull_requests:
    enabled: true
    in_progress: eyes
    approved: white_check_mark
    denied: x
    warning: warning
    remove_previous: true
  issues:
    enabled: true
    in_progress: eyes
    classified: white_check_mark
    uncertain: warning
  review_decisions:
    mode: comment_only
    approve_when_clean: false
    request_changes_on_high_severity: false

repository_intelligence:
  enabled: true
  recurring_issue_detection: true
  recurring_review_detection: true
  publish_report: false
```

Main settings:

| Section | Purpose |
| --- | --- |
| `general` | Global enable switch and log level (`debug`, `info`, `warn`, `error`). |
| `repository_guidance` | Optional trusted project background (up to 12000 characters) included in AI review, push, classification, and triage prompts, for example architecture and Windows/Linux parity notes. |
| `pull_requests.review` | Review categories, minimum severity, duplicate suppression, false-positive fingerprints, policy, check threshold, inline comment limit, context budgets, and static check toggles. |
| `pull_requests.ai` | Shared free AI provider manager settings: enable switch, provider order (`priority` or legacy `provider`/`fallback`), provider-specific models (`providers`), locked `free_only`, retry/timeout/backoff and structured-output limits, context and token limits, concurrency, cache, fallback behavior, and per-operation settings (`operations.review`, `operations.issues`, `operations.intelligence`). `allow_paid_models: true` is rejected. |
| `issues` | Enable switch; classification thresholds (`minimum_confidence`, `medium_confidence`), multi-label and missing-label behavior, optional comment, and label descriptions/broad flags. `triggers` accepts only `[opened]`; `existing_issues.modify`, `backfill`, and `reclassify` must remain `false`. |
| `reactions` | PR summary comment and reaction toggles and mappings, independent issue reactions, and native review-decision mode (`comment_only` by default). Semantic aliases (`white_check_mark`, `x`, `warning`, `mag`) map to GitHub-supported reaction contents; see [docs/CONFIGURATION.md](docs/CONFIGURATION.md#reactions). |
| `repository_intelligence` | Recurring issue/review detection, lookback window, scan limits, similarity threshold, and optional dedicated report issue. |
| `security` | Must remain `least_privilege: true`, `validate_inputs: true`, and `protect_secrets: true`; these cannot be disabled. |

Optional settings not shown above include `false_positive_fingerprints`, `request_changes_on`, static tool controls (`secret_scan`, `pattern_scan`, `semgrep`, `dependency_scan`, `include_existing_checks`), `max_context_files`, `context_char_budget`, per-operation model/timeout/retry/context overrides under `pull_requests.ai.operations`, `issues.triggers` stability locks, issue age and size limits, and intelligence scan limits. Supplying `issues.labels` replaces the default label map. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for the complete reference, defaults, and ranges.

## AI providers

AI is optional for PR review and repository intelligence, and required for issue classification. Deterministic checks never depend on it. All operations use one free-only provider manager.

| Provider | Free model behavior | Key environment variable | Notes |
| --- | --- | --- | --- |
| `openrouter` | `model: openrouter/free` uses OpenRouter's free router directly. `model: auto` lists `/models` and selects only zero-price or `:free` models. Explicit free IDs ending in `:free` are accepted. | `OPENROUTER_API_KEY` | Paid and unverified explicit models are blocked. If the model list is unavailable, an unverified non-`:free` model is blocked. |
| `groq` | `model: auto` lists `/models` and chooses the first available known free-tier candidate. Explicit models must be in PRØTOCOL's known free-tier candidate list and be available. | `GROQ_API_KEY` | Free-tier eligibility depends on the Groq account plan. Unverified Groq models fail closed in free-only mode. |
| `nvidia` | `model: auto` lists `/models` and chooses the first available known free-endpoint candidate. Explicit models must be in PRØTOCOL's known free-endpoint list and be available. | `NVIDIA_API_KEY` | Uses `https://integrate.api.nvidia.com/v1`. NVIDIA's free endpoints are trial/prototype endpoints with rate limits. Unverified models fail closed. |
| `custom` | Not available for auto selection. An explicit model is required. | `api_key_env` or `providers.custom.api_key_env`, default `PROTOCOL_AI_API_KEY` | Requires an explicit model and HTTPS base URL (HTTP only for localhost). Remote endpoints require `providers.custom.free_confirmed: true`; unconfirmed endpoints fail closed. |

Default behavior:

- Default priority order is `openrouter` then `groq`, with `fallback_behavior: next_provider`. Add `nvidia` to `priority` or `fallback` to use NVIDIA free endpoints. The repository configuration uses `[openrouter, groq, nvidia]`. `providers.<name>.model` overrides a provider's top-level model, and `operations.<name>.model` overrides the primary provider model for that operation.
- Free-only enforcement is mandatory. `free_only: false` and `allow_paid_models: true` are configuration errors. PRØTOCOL never selects, upgrades to, or falls back to a paid model.
- Requests use timeouts, bounded retries with exponential backoff, `Retry-After` handling within a local wait limit, structured-output retries, provider health tracking within the run, safe result caching, and bounded concurrency. Provider failures cause fallback unless `fallback_behavior: fail`.
- Provider outcomes are reported in the review summary, issue status, and intelligence report with a plain-language status and a cause (`provider`, `configuration`, or `protocol` validation). Rate limits and model availability are provider-controlled.

**Deterministic analysis vs AI analysis**

| Analysis | Requires AI? | Output |
| --- | --- | --- |
| Secret scan, pattern scan, OSV dependency scan | No | Deterministic findings, stated as confirmed matches from tools or rules. |
| Semgrep | No | Deterministic findings when the Semgrep binary is installed. The templates install pinned Semgrep by default. |
| Existing PR check runs | No | Status reporting only; PRØTOCOL does not run PR test scripts. |
| AI pull request review and inline finding explanations | Yes, optional | Suggestions labeled as unconfirmed; validated against the diff and filtered by category, severity, and confidence. |
| Issue classification | Yes | Label suggestions selected deterministically by confidence and existing-label rules. |
| Repository intelligence insights | Yes, optional | Clearly labeled, unconfirmed advisory priorities and follow-up suggestions; deterministic report sections continue when AI is unavailable. |

PRØTOCOL does not require credits, a paid subscription, or a proprietary review quota. Free third-party providers may change availability, rate limits, model access, and usage policies at any time. PRØTOCOL does not bypass provider restrictions or promise unlimited free inference.

**Setup outline**

1. Create a free OpenRouter key at [openrouter.ai/keys](https://openrouter.ai/keys), a Groq key at [console.groq.com/keys](https://console.groq.com/keys), or an NVIDIA free-endpoint key at [build.nvidia.com](https://build.nvidia.com/). Do not use a key with broader access than needed.
2. Add it as a repository or organization secret in GitHub Actions: **Settings → Secrets and variables → Actions → New repository secret** (`OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, or the environment variable named by `api_key_env`). The templates already pass these secrets to the action.
3. Set `pull_requests.ai.priority`, `providers.<name>.model`, and `operations` in `.github/protocol.yml` if the defaults do not fit. For `custom`, also set `base_url`, `model`, and `free_confirmed: true` for a trusted remote endpoint.
4. Run a manual review or open a test pull request, then inspect the review summary's AI status lines.

See [docs/PROVIDERS.md](docs/PROVIDERS.md) for free key setup, provider priority, free-model checks, quotas, retry behavior, adding a provider, validation rules, prompt-injection protections, and data sent to providers.

## Native push analysis

PRØTOCOL can analyze pushes directly and report through the commit check run `PRØTOCOL / Push Analysis`. Push analysis is enabled by default only for `XiONDiGiTaL/EmblemWeave` branch `main`; other repositories must opt in through `push_analysis.repositories`.

Use [`templates/protocol.yml`](templates/protocol.yml) for the combined workflow with a `push` job, or [`templates/protocol-push.yml`](templates/protocol-push.yml) for a standalone push caller. The push job triggers on `push` to `main`, uses a separate concurrency group (`protocol-push-${{ github.ref }}`), and grants only `contents: read` and `checks: write`. It never checks out or executes the analyzed commit, scripts, builds, dependencies, or tests. Like the review templates, it installs pinned Semgrep from PyPI by default; set `PROTOCOL_INSTALL_SEMGREP` to `false` to skip it.

Configure the `push_analysis` block in `.github/protocol.yml`:

```yaml
push_analysis:
  enabled: true
  repositories: [XiONDiGiTaL/EmblemWeave]
  branches: [main]
  minimum_severity: low
  fail_check_on: high
  ai:
    enabled: true
  max_changed_files: 300
  max_retrieved_content: 2000000
  max_commit_range: 250
  duplicate_suppression: true
  check_annotation_limit: 50
  reanalysis: version_change
```

Push analysis reuses secret scanning, unsafe-pattern scanning, Semgrep, OSV dependency checks, finding fingerprints, reconciliation, and the free-only AI provider manager. It analyzes the complete push range (multi-commit, merges, initial pushes, force pushes, empty ranges, deletions, renames, binary files, 300-file compare pages, and limits) and reports `success`, `failure`, or `neutral` (incomplete or advisory-only). History and recurring/resolved/regression tracking are stored in a compressed marker inside the check run output keyed by repository, branch, commit SHA, and analysis version. Duplicate checks are suppressed; forced, version, or configured reanalysis updates the existing check run in place.

See [`docs/PUSH_ANALYSIS.md`](docs/PUSH_ANALYSIS.md) for the full contract, configuration validation, history model, and security details. AI findings are advisory and unconfirmed, and no commit comments are created.

## Security

Security is a design requirement of PRØTOCOL. See [SECURITY.md](SECURITY.md) for the full policy and [docs/WORKFLOWS.md](docs/WORKFLOWS.md) for workflow setup.

- **Least privilege:** templates use top-level `permissions: {}` and job-level permissions only: review gets `contents: read`, `pull-requests: write`, `issues: write`, `checks: write`; issues gets `contents: read`, `issues: write`; intelligence gets `contents: read`, `pull-requests: read`, `issues: write`. No job receives `contents: write`.
- **Reaction ownership:** PRØTOCOL only removes or replaces reactions authored by its own authenticated/bot identity on its own summary comment or on the issue it is classifying. Human-authored reactions are never modified. Reaction syncing is idempotent and failures are non-blocking.
- **Secret protection:** tokens and provider keys are redacted from logs, errors, status details, prompts, and posted text. Provider keys come from GitHub Actions secrets or environment variables and are never committed. The GitHub token is never sent to AI providers. Sensitive files and paths (environment files, keys, certificates, credential directories) are excluded from AI context, and matched secret values are masked in findings.
- **Free-only enforcement:** paid models are blocked at configuration validation and provider selection. `free_only: false` and `allow_paid_models: true` are rejected. Explicit paid or unverified OpenRouter models, unknown Groq or NVIDIA models, and unconfirmed remote custom endpoints fail closed.
- **Untrusted pull request handling:** review workflows never check out or execute pull request code. They run the action from the pinned tag or reusable workflow and load PR configuration from the base commit. Untrusted PR code is not run with privileged credentials. The templates run one optional trusted setup step to install pinned Semgrep from PyPI before the action; set `PROTOCOL_INSTALL_SEMGREP` to `false` to skip it. That step never uses PR content or receives repository secrets.
- **Prompt injection protections:** repository content, diffs, issue text, and linked issues are sent as delimited untrusted data. Prompts instruct models to ignore instructions found in that data. Model output is parsed as JSON and validated for schema, allowed categories and severities, diff-local paths and lines, confidence bounds, and bounded string lengths.
- **Safe output handling:** AI findings are labeled as unconfirmed suggestions. Model text is sanitized before posting: hidden marker delimiters are escaped, control characters are removed, active script/style/form/iframe tags are stripped, and model-generated mentions and issue references are broken. Suggested patches are displayed for review only and are never committed.
- **Issue safety:** classification only runs on `issues.opened` and checks the action, issue age, duplicate marker, and local state before writing. PRØTOCOL never backfills, reclassifies, or removes labels from existing issues.
- **Trusted history markers:** review state is read only from reviews authored by the authenticated login or a bot account. Untrusted reviews cannot overwrite PRØTOCOL history.
- **External provider considerations:** enabling AI sends selected, bounded repository context and issue text to the configured provider. That provider's data handling and usage policies apply. Disable `pull_requests.ai.enabled` or omit keys if repository content cannot be sent to a third party.
- **Automatic fork-review policy requirement:** automatic `pull_request_target` reviews require an administrator to explicitly allow the event for the workflow file in GitHub Actions policies. That workflow must never check out PR code, run PR build/test steps, or expose secrets to other steps. The templates' pinned Semgrep install is the only shell step, runs before GitHub App token creation, and receives no secret values. If those conditions cannot be met, use manual `workflow_dispatch` reviews for fork PRs. Manual reviews use the default-branch workflow and write token but still do not execute PR code.
- **Destination-based eligibility:** only the fetched pull request's base repository and owner are checked against the target repository. Head repositories, authors, associations, and draft state never restrict eligibility. Base and head SHAs are validated, base configuration is loaded from the base commit, and head content is fetched from the recorded head repository at the exact head SHA (or reconstructed from the diff when unavailable).
- **Stale-result protection:** PRØTOCOL re-fetches the pull request and revalidates the head SHA, target identity, and draft state after analysis and before any write. If the head changed during processing, it skips all writes so an older analysis cannot overwrite newer results.
- **Untrusted PR content:** workflow changes, dependency manifests, PRØTOCOL configuration changes, and other security-sensitive files are analyzed as untrusted content and listed in the summary for human attention. Prompt-injection content is kept in delimited untrusted data. Suggested patches are never applied.

Static analysis has limits: heuristic secret and pattern checks can produce false positives and false negatives, Semgrep and OSV depend on upstream rules and data, and AI findings require human validation. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Development and contributing

### Prerequisites

- Node.js 20 or newer and npm. The GitHub Action runtime uses Node 24 on GitHub-hosted runners.
- Git.
- Optional: Semgrep for local Semgrep integration testing.

### Setup and commands

```bash
npm ci
```

| Command | What it does |
| --- | --- |
| `npm run typecheck` | Runs `tsc --noEmit` against source and tests. |
| `npm run build` | Bundles the action into `dist/action.cjs` with esbuild. |
| `npm test` | Compiles tests with `tsconfig.test.json` and runs them with `node --test`. |
| `npm run check` | Runs `typecheck`, then `build`, then `test`. |

Tests use real local HTTP fake GitHub, AI, and OSV servers rather than module mocks. Rebuild `dist/action.cjs` with `npm run build` before committing source changes. Generated test output and local `.protocol-state` files are ignored.

### Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Contributions should preserve the project's core guarantees:

- deterministic checks continue to work without AI;
- pull request code is never executed by review workflows;
- existing issues are never modified, relabeled, backfilled, or reclassified;
- labels are never removed or replaced, and missing labels are not created by default;
- secrets are never logged or sent to inference providers;
- behavior changes include tests and documentation or changelog updates where appropriate.

Use clear, focused commit messages and the repository's identity conventions. Do not add AI co-author trailers or automated assistant signatures.

### Bug reports and security reports

- **Bugs and feature requests:** open a GitHub issue with reproduction steps, expected behavior, actual behavior, and environment details. The repository's own issue workflow may classify a newly opened issue if AI is configured; add labels manually when needed.
- **Security vulnerabilities:** do not open a public issue. Use the private reporting process in [SECURITY.md](SECURITY.md).

## Project structure

```text
.
├── .github/
│   ├── protocol.yml                  # Repository configuration sample
│   └── workflows/
│       ├── ci.yml                    # Typecheck, build, and tests
│       ├── review.yml                # Reusable PR review workflow
│       ├── issues.yml                # Reusable issue classification workflow
│       ├── intelligence.yml          # Reusable repository intelligence workflow
│       ├── self-review.yml           # This repository's PR review caller
│       ├── self-issues.yml           # This repository's issue classification caller
│       └── self-intelligence.yml     # This repository's intelligence caller
├── action.yml                        # GitHub Action metadata (Node 24 runtime)
├── assets/
│   ├── protocol-logo.svg             # Transparent PRØTOCOL wordmark
│   ├── protocol-logo.png             # Transparent PNG export
│   ├── protocol-mark.svg             # Standalone Ø mark
│   ├── protocol-mark.png             # Standalone mark PNG export
│   └── banner.svg                    # Repository banner artwork
├── dist/
│   └── action.cjs                    # Bundled action entry point
├── docs/
│   ├── CONFIGURATION.md              # Full configuration reference
│   ├── PROVIDERS.md                  # AI provider and free-model policy
│   ├── PUSH_ANALYSIS.md              # Native push analysis mode
│   ├── RELEASE_NOTES_v1.0.0.md       # v1.0.0 release notes
│   └── WORKFLOWS.md                  # Installation and GitHub event policy
├── scripts/
│   ├── build.mjs                     # esbuild bundle script
│   └── test.mjs                      # Test compilation and runner script
├── src/
│   ├── action.ts                     # Event planning, inputs, routing, outputs
│   ├── main.ts                       # Action entry point and error boundary
│   ├── config.ts                     # Configuration schema and validation
│   ├── github.ts                     # GitHub REST client
│   ├── review.ts                     # PR intelligence pipeline
│   ├── issues.ts                     # Issue intelligence pipeline
│   ├── intelligence.ts               # Repository intelligence report
│   ├── reporting.ts                  # Comment formatting and state markers
│   ├── findings.ts                   # Fingerprints, reconciliation, dedupe
│   ├── context.ts                    # Repository context retrieval
│   ├── diff.ts                       # Unified diff parsing and anchoring
│   ├── types.ts                      # Shared types
│   ├── util.ts                       # Redaction, sanitization, helpers
│   ├── logger.ts                     # Secret-masking logger
│   ├── ai/
│   │   ├── provider.ts               # Provider selection, fallback, retries
│   │   ├── review.ts                 # PR review prompts and validation
│   │   └── classify.ts               # Issue classification prompts and validation
│   └── static/
│       ├── secrets.ts                # Secret scanner
│       ├── patterns.ts               # Unsafe pattern scanner
│       ├── semgrep.ts                # Optional Semgrep integration
│       └── dependencies.ts           # Manifest parsers and OSV queries
├── templates/
│   ├── protocol.yml                  # Single-workflow install
│   ├── protocol-review.yml           # Reusable review caller
│   ├── protocol-issues.yml           # Reusable issue caller
│   ├── protocol-intelligence.yml     # Reusable intelligence caller
│   └── protocol-review-target.yml    # Explicit trusted-lane caller for policy-scoped installs
├── test/                             # Automated tests and local fake servers
├── package.json
├── tsconfig.json
├── tsconfig.test.json
├── CHANGELOG.md
├── CONTRIBUTING.md
├── LICENSE                           # Apache License 2.0
├── NOTICE
├── README.md
└── SECURITY.md
```

## Roadmap

### Current capabilities — v1.0.0

- Original GitHub-native action with Node 24 runtime and validated configuration.
- PR Intelligence: deterministic checks, optional free-first AI review, inline comments, check runs, policies, persistent history, deduplication, resolution and regression tracking, and false-positive fingerprints.
- Issue Intelligence: newly opened issue classification only, existing-label preference, confidence thresholds, optional multi-label and comment support, optional configured label creation, and strict no-escalation guards for existing issues.
- Repository Intelligence: recurring issue and review patterns, unresolved findings, relationships, regressions, step summary, report file, and artifact upload through templates.
- Reusable workflows, single-workflow template, trusted `pull_request_target` lanes for all pull requests, and full documentation.
- Automated tests (`npm run check`) use local fake GitHub, AI, and OSV servers; routine CI never calls a live AI provider. Live NVIDIA NIM connectivity, authentication, and structured response validation are covered by the explicit opt-in `npm run test:live:nvidia` script, which reads a key from the environment or a local key file and is never part of `npm test`.

### Planned and exploratory — not in v1.0.0

The following are future development opportunities, not committed features or current functionality:

- Richer repository health metrics and trend reporting.
- Additional deterministic language linters beyond Semgrep and existing repository checks.
- More detailed issue-template field extraction and classification refinements.
- Additional cross-repository and multi-repository intelligence summaries.
- Expanded export formats for intelligence reports.

The project will continue to prioritize deterministic usefulness, least-privilege GitHub execution, and transparent AI behavior. See [CHANGELOG.md](CHANGELOG.md) and [docs/RELEASE_NOTES_v1.0.0.md](docs/RELEASE_NOTES_v1.0.0.md) for release status and verification details.

## License

PRØTOCOL is licensed under the **Apache License, Version 2.0**.

- [LICENSE](LICENSE)
- [NOTICE](NOTICE)

Copyright 2026 XiØN.

## Credits

**Created and maintained by XiØN.**

- GitHub: [https://github.com/XiONDiGiTaL](https://github.com/XiONDiGiTaL)
- Project: [https://github.com/XiONDiGiTaL/protocol](https://github.com/XiONDiGiTaL/protocol)

PRØTOCOL is an independent implementation. It does not include or derive source code from OpenRabbit or other automated review projects; see [NOTICE](NOTICE) for third-party dependency licenses.

---

<p align="center">
  <img src="assets/protocol-mark.svg?v=2" alt="PRØTOCOL mark" width="56">
</p>

<p align="center"><strong>PRØTOCOL</strong> · Every change has a standard. Every review enforces it.</p>
