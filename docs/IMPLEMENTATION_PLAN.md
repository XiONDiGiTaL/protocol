# Implementation Plan and Research

This document records the pre-implementation research and decisions for PRØTOCOL v1.0.0. It is written to be accurate: items marked implemented are present in `src/` and covered by tests where noted; the final section restates what was not live-verified.

## 1. Pre-implementation research

### 1.1 OpenRabbit inspection

OpenRabbit was inspected as the closest inspiration for a GitHub-native AI reviewer.

Findings from inspection at planning time:

- It is published as a TypeScript-based GitHub Action with provider adapters and a multi-stage context and review pipeline.
- Its `README` states an MIT license, while the repository's `LICENSE` file is Apache-2.0. That inconsistency means the README alone cannot be relied on for license terms.
- It relies on a composite action with setup and external tooling and a larger dependency surface.

Decision: **do not reuse OpenRabbit code**. PRØTOCOL is an original implementation with an Apache-2.0 license. Reusing code with conflicting license signals would add legal ambiguity for no benefit; the core design (GitHub Action + provider abstraction + diff-aware context) is straightforward to implement directly and more tightly under our own security and test requirements. See `NOTICE`.

### 1.2 Open-source reviewer comparison

Other open-source reviewers considered during planning included Robin, Argus, Juror, and OpenQodex. They were evaluated for reusable architecture rather than copied:

| Project type | Useful idea | Why PRØTOCOL did not reuse code |
| --- | --- | --- |
| General AI PR reviewers (Robin, Argus, Juror, OpenQodex) | Diff-aware prompting, summary plus inline comments, provider abstraction | Different delivery models, dependency stacks, and licenses; none provided the exact combination of free-model enforcement, GitHub-native history, strict issue-opened-only classification, and zero external infrastructure. |
| OpenRabbit | Two-stage review, provider fallback | License inconsistency; larger composite action footprint; no issue classification or repository intelligence subsystem. |

PRØTOCOL does not vendor third-party reviewer source. Runtime code is our own; only the `yaml` npm package is bundled into `dist/action.cjs` (ISC), with build-time TypeScript (Apache-2.0) and esbuild (MIT).

### 1.3 Freebuff development conventions

The project was developed inside a Freebuff workspace while remaining independent:

- TypeScript ESM source, Node 20+ locally with a Node 24 action runtime, strict compiler settings.
- Tests use Node's built-in `node:test` runner and real local HTTP servers rather than module mocks.
- esbuild bundles to a single committed `dist/action.cjs` for GitHub Actions (`node24` runtime).
- No external services or credentials are needed to build, test, or run deterministic checks.
- Commits and repository metadata use the `XiONDiGiTaL` identity.

## 2. Requirements synthesis

Non-negotiable constraints that shaped the design:

1. Runs only in GitHub Actions on GitHub-hosted runners; no VPS, dashboard server, database, or mandatory local install.
2. PR events: `opened`, `reopened`, `synchronize`, `ready_for_review`. Issue event: only `issues.opened`.
3. Existing issues are never edited, relabeled, backfilled, or reclassified; this is enforced in workflows and in code, not only in prompts.
4. No mandatory paid AI, credit system, review quotas, or telemetry; free providers by default and no silent paid selection.
5. Deterministic checks continue without AI.
6. Never execute untrusted PR code with privileged credentials; avoid unsafe `pull_request_target` patterns.
7. PR review history persists using GitHub-native storage with deduplication, resolved findings, false positives, regressions, and commit association.
8. Clear separation between confirmed deterministic findings and unconfirmed AI suggestions.
9. Repository intelligence identifies patterns without claiming confirmed root causes and without modifying existing issues.
10. Minimal infrastructure and the smallest dependency footprint compatible with the requirements.

## 3. Architecture decisions

### 3.1 Action packaging

- **Choice**: a plain JavaScript action (`using: node24`, `main: dist/action.cjs`) bundled with esbuild.
- **Reason**: no `npm install` at runtime, no composite shell portability issues, fast startup, single runtime dependency (`yaml`). TypeScript sources remain readable in `src/`.

### 3.2 Event planning and configuration loading (`src/action.ts`)

- Resolve the event and mode first (`auto`, `review`, `issues`, `intelligence`), rejecting manual or non-`opened` issue classification before any write.
- For PRs, load `.github/protocol.yml` from the **base commit SHA**; for issues and intelligence, load from the default branch head.
- Validate config strictly: unknown keys and invalid values fail with a specific path. Security and issue safety flags are locked to secure values.
- Validate action inputs (mode, positive integer PR number, path normalization without `..`, provider/model character sets).

### 3.2.1 Workflow triggers and GitHub's December 2026 event policy

- The action accepts both `pull_request` and `pull_request_target` events, plus `issues.opened`, `schedule`, and `workflow_dispatch` for their respective modes.
- During v1.0.0 verification, live `pull_request_target` runs on the public repository failed before job creation with `startup_failure` and no logs. GitHub's November 2, 2026 changelog states that starting December 2, 2026, `pull_request_target` is blocked by default in all public repositories unless an applicable Actions event policy explicitly allows it. This was a platform policy change, not a YAML defect: the same workflow succeeded on `workflow_dispatch`, and later on `pull_request`.
- Decision: default templates and self workflows use `pull_request` for `opened`, `reopened`, `synchronize`, and `ready_for_review`, with no PR checkout. Automatic runs are guarded to same-repository branches; fork `pull_request` runs get a read-only token and no secrets. Maintainers can review fork PRs through `workflow_dispatch` with the default-branch workflow and write token.
- Optional automatic fork reviews use `templates/protocol-review-target.yml` with `pull_request_target` and **no PR checkout**. Repository administrators must create an Actions policy scoped to that workflow file that allows `pull_request_target`. The action still loads configuration from the base commit and runs from the pinned tag. This keeps the safe workflow available where needed without weakening the repository-wide default.
- Reusable workflows (`review.yml`, `issues.yml`, `intelligence.yml`) are called by the repository's self workflows and verified live.

### 3.3 GitHub client (`src/github.ts`)

- Small REST client using `fetch` with the action token; no Octokit dependency.
- Read endpoints for contents, trees, PRs, reviews, comments, labels, issues, checks, and search; write endpoints only for reviews, check runs, labels, and issue comments/creation as needed for the mode.
- API base URL overridable via `PROTOCOL_GITHUB_API_URL`/`GITHUB_API_URL` for local tests; production uses `https://api.github.com`.
- Handles 403/404 for optional endpoints gracefully and exposes rate-limit/HTTP details in errors.

### 3.4 PR review pipeline (`src/review.ts`, `src/context.ts`, `src/diff.ts`)

1. Fetch PR metadata and files; parse unified diffs into added lines with line numbers and positions; omit binary/oversized files from AI context and truncate displayed patches and context within per-file and total budgets.
2. Read latest PRØTOCOL review state from the review body hidden marker, trusting only the authenticated login or bot author.
3. Skip unchanged head SHA unless `force: true` (incremental behavior).
4. Run deterministic analysis:
   - secret scan across added lines,
   - heuristic unsafe-pattern scan,
   - Semgrep on changed files in an isolated temp directory with cleaned env,
   - OSV batch query from parsed changed manifests (npm, requirements, Cargo, Go, Ruby, Composer, Maven/Gradle),
   - existing check-run statuses on the head commit.
5. Retrieve bounded repository context: changed files, manifests, related source/test files from the repository tree within `max_context_files`, CI workflow files, README/architecture docs, linked issues, prior findings. Sensitive files are excluded from AI context.
6. If AI is enabled, request structured findings from providers in order; validate and filter to diff-local paths/lines and allowed categories; mark them as unconfirmed AI suggestions.
7. Reconcile with previous state using stable fingerprints (path + normalized title/category + matched line content; line numbers not part of identity). Findings not seen in a complete run are marked resolved; reappearing resolved findings in later commits become regressions; analysis that did not run does not resolve anything; known false positives are tracked separately.
8. Compute review and check policy in code. Post inline comments (deduplicated for existing findings), then a summary review with history marker, then the check run; if GitHub rejects `APPROVE`/`REQUEST_CHANGES`, fall back to `COMMENT`.
9. Isolate tool and AI failures so deterministic results still post with explicit failed/skipped/unavailable statuses. If GitHub rejects policy events or inline anchors (403/422), retry as a `COMMENT` review, then without inline comments if needed. If creating the check run fails, log a warning; the review still stands. Fatal errors (for example a failed review POST after fallback) surface through `src/main.ts`, which redacts secrets before writing the error and exits non-zero.

### 3.5 AI provider abstraction (`src/ai/provider.ts`, `src/ai/review.ts`, `src/ai/classify.ts`)

- Provider specs built from primary + fallback; keys resolved per provider; fallback providers never borrow the primary's `ai_api_key` input.
- OpenRouter: `openrouter/free` router or `/models` pricing check + `:free` suffix; paid models are always blocked in free-only mode; unavailable model list blocks unverified non-`:free` models.
- Groq: `/models` intersection with known free-tier candidates for `auto`.
- Custom: explicit model and HTTPS `base_url` required (HTTP only for localhost).
- Timeouts with AbortController, bounded retries with exponential backoff, Retry-After honored only within local cap, structured validation retries, provider fallback, and a structured status list explaining each provider's outcome and cause.
- Output parsers validate schema, length, enums, and confidence; prompts mark untrusted content and forbid following instructions inside it.

### 3.6 Issue classification (`src/issues.ts`, `src/ai/classify.ts`)

- Guards: mode/event check, issue type check (not a PR), max issue age window, local state file, prior issue marker.
- Fetch existing labels; classify issue text and available template fields; select labels deterministically:
  - high confidence: existing or configured labels; specific labels preferred over broad;
  - medium confidence: only one unambiguous broad existing label;
  - low confidence: none;
  - missing labels are never created unless `create_missing_labels: true`; configured labels can be created at high confidence;
  - never remove labels; only add selected labels not already applied.
- Optional concise comment with marker; local state is persisted best-effort for duplicate guard in the same job workspace. GitHub marker on the issue is the durable guard across runs.
- Issue classification is independent of PR review; requiring AI, it refuses to guess when no provider is available.

### 3.7 Review history storage (`src/reporting.ts`, `src/findings.ts`)

- Compressed, size-capped state encoded as base64url deflate-raw inside a hidden HTML comment in the latest PRØTOCOL review body:
  `<!-- protocol:state:v2:<base64url> -->`
- State includes version, head SHA, per-finding fingerprint, category, severity, source, path, line, title, description, confidence, status (`open`, `resolved`, `false_positive`), first/last seen commit, regression flag, and resolution commit.
- Latest review lookup uses the GitHub reviews API, checks author trust, parses the marker, and falls back safely if missing/corrupt.
- Issue classification marker: `<!-- protocol:issue:v1:<base64url> -->`.
- Why not artifacts or a database? PR review comments are durable, visible to maintainers, survive workflow re-runs, and need no storage service. The marker is bounded and not rendered by GitHub.
- False-positive fingerprints are configurable; matching findings are retained in state as `false_positive` and excluded from open counts, policy, and new/regression counts. Removing a fingerprint reopens the finding without inventing a regression.

### 3.8 Repository intelligence (`src/intelligence.ts`)

- Reads recent issues (within `lookback_days`, excluding its own dedicated report issue), open/closed PRs, PRØTOCOL state markers, and issue markers.
- Detects:
  - potential recurring issue patterns by issue marker component and label, including repeated crash reports and repeated performance reports;
  - recurring review findings by path/category across PR states;
  - unresolved review findings across scanned PRs;
  - unresolved security findings;
  - potential cross-issue relationships by token similarity and shared components;
  - potential regressions from state entries marked `regression`.
- Every pattern is described as potential, not a confirmed root cause.
- Output: `.protocol-state/protocol-report.md`, workflow step summary, and optional dedicated issue when `publish_report: true`. Existing issues are never edited.

### 3.9 Known dormant code and limitations

- `src/intelligence.ts` re-exports `INTELLIGENCE_MARKER` for tests even though the marker constant lives in `src/reporting.ts`; `test/helpers/reporting-bridge.ts` contains a dormant helper. These are harmless but are not product features.
- The local `.protocol-state` directory in CI is ephemeral; durable issue deduplication uses the issue comment marker, and durable review history uses the review body marker.
- Review history size is bounded; very large repositories with hundreds of open findings are capped when encoded (oldest/lowest-priority entries dropped).

## 4. Security model

- Least-privilege job permissions; default templates use `pull_request` with no PR checkout and run the action from a pinned tag. The optional fork lane uses `pull_request_target` with no checkout and requires an explicit Actions event policy scoped to its workflow file.
- Base-branch configuration; secrets never sent to AI providers; redaction in logs and output; sensitive files excluded from context.
- Strict config and action input validation; schema validation of AI output; sanitization of model prose before posting (hidden marker delimiters escaped, active script/style/form tags stripped, model-generated `@` mentions and `#` issue references broken).
- Semgrep isolated with clean env and temp files; OSV gets only package metadata.
- Issue safety enforced at four layers (workflow trigger, job if, action event guard, age/state/marker checks).
- Token cannot write repository contents, merge PRs, or execute PR code under the provided templates.

Details in [SECURITY.md](../SECURITY.md).

## 5. Testing strategy

- `node:test` suites compile with `tsconfig.test.json` to `dist-test/` and run with `node --test`.
- Local fake servers (not module mocks):
  - `test/helpers/fake-github.ts`: stateful GitHub REST API covering `/user`, contents, git tree, pulls, reviews, labels, issues, comments, check-runs, and search.
  - `test/helpers/fake-ai.ts`: OpenAI-compatible `/models` and `/chat/completions`.
  - Local OSV server per test.
- Coverage areas:
  - config defaults/validation/unknown keys/locked flags/labels;
  - diff parsing, patch reconstruction, sensitive path handling;
  - finding reconciliation, dedupe, regressions, incomplete-run resolution, false positives;
  - secret scanner, pattern scanner, dependency parsers, OSV, Semgrep;
  - AI provider: free-model selection, paid blocking, key precedence, fallback, 429/Retry-After, 5xx/timeout retries, structured-output retries, no-key/missing-key, custom provider;
  - end-to-end PR flow across three commits with persistent history (new finding, existing suppressed, resolved, regression), provider outage, policy variations, skip events;
  - end-to-end issue flow: classification thresholds, existing labels, missing label behavior, create_missing_labels opt-in, multi-label, marker/state/age/action guards, AI outage, comment optional;
  - intelligence: recurring issue patterns, repeated crashes/performance, recurring review findings, unresolved findings, security findings, relationships, regressions, report issue publishing/exclusion, disabled mode;
  - action routing: all event modes, manual dispatch, invalid inputs, config ref selection.

At the latest run: **62 tests passing**, `npx tsc --noEmit` clean, and `npm run build` succeeded.

## 6. Acceptance status at v1.0.0

The release environment is a local Windows workspace without an AI provider key, with live verification on the published public repository `XiONDiGiTaL/protocol`.

| Area | Criterion | Status |
| --- | --- | --- |
| PR | Automatic review on opened PR and on subsequent commits; context retrieval; static analysis; inline comments; dedup; history; provider outage resilience | Live-verified in GitHub Actions: PR #3 `opened` posted a clean review; PR #2 `workflow_dispatch` at `bc6ab72` posted one high deterministic inline finding and failed `PRØTOCOL / Review`; `synchronize` at `0945e5d` marked it resolved with no duplicate inline and a passing check; `reopened` skipped the already-reviewed commit. Provider-outage behavior, context retrieval breadth, and commit regressions are covered by local end-to-end HTTP tests. |
| PR | AI inference with a supported free provider | Not live-verified: no provider key was available. Free-model selection, paid blocking, fallback, rate limits, retries, and validation are covered by local tests against a real local OpenAI-compatible HTTP server. |
| Issues | New issue classified; existing labels applied; multi-label; existing labels preserved; existing issues untouched; edited/reopened not reclassified; low confidence no labels; missing labels not silently created; independent of PR review | Live-verified triggers and guards: newly opened issues #1 and #4 ran classification directly and via the reusable workflow; with no AI key, no labels or comments were applied; editing issue #1 triggered no run. Label selection thresholds, multi-label, existing-label preference, missing-label behavior, label creation opt-in, and AI classification are covered by local end-to-end tests with fake GitHub and AI servers. Live AI label assignment was not tested. |
| Repository intelligence | Recurring issues identified; related findings connected; historical patterns retrieved; not confirmed root causes; existing issues untouched | Live smoke test ran through the reusable workflow and uploaded the report artifact; no existing issues were modified. Pattern detection, repeated crashes and performance reports, relationships, regressions, and report issue publishing are covered by local tests. |
| General | Restricted permissions; secrets protected; graceful failures; complete docs; automated tests; real test PR and new test issue processed | CI, all three self workflows (including reusable callers), manual review, PR opened/synchronize/reopened, issue opened/edit-no-trigger, and intelligence dispatch were exercised on GitHub-hosted runners. Node 24 runtime and official actions v7 are in use. `pull_request_target` is blocked by default in public repos since December 2, 2026; default templates use `pull_request`, with a documented optional fork lane. |

## 7. Roadmap alignment

The requested roadmap stages were implemented in one original codebase and released as v1.0.0:

- v0.1.0 core foundation: reusable action, event handling, PR detection, basic review, AI provider integration.
- v0.2.0 advanced reviews: inline comments, severity, static analysis, security scanning, summaries, policies, history.
- v0.3.0 issue intelligence: opened-only detection, label discovery, classification, confidence thresholds, existing-issue protection.
- v0.4.0 repository intelligence: review history, deduplication, recurring patterns, cross-issue analysis, repository report.
- v1.0.0: tests, security review, documentation, templates, release artifacts.

There is no separate branch history for those intermediate versions; the changelog documents the v1.0.0 feature set as a single release.

## Push analysis architecture

Native push analysis is implemented as a parallel pipeline to pull request review so existing review behavior stays intact.

### Modules

| Module | Responsibility |
| --- | --- |
| `src/action.ts` | Parses push events (`refs/heads/*`, valid resulting SHA, deletion/tag guards), loads `.github/protocol.yml` from the resulting SHA, routes `mode: push`, writes push outputs and step summary, and rejects manual push dispatch. |
| `src/push.ts` | Orchestrates eligibility guards, range collection, content retrieval and limits, deterministic scanners, AI push analysis, reconciliation/history merge, annotation building, duplicate/reanalysis handling, and check creation/update. |
| `src/github.ts` | API additions: paginated compare commits, commit summary/details with file pagination, paginated check-run listing, check-run update (PATCH), and check-run creation with annotations/external ID. |
| `src/push-report.ts` | Push check formatting, summary/text contract, external ID hashing, trusted annotation builder, compressed history encode/parse, and prior-state lookup from check runs. |
| `src/ai/push.ts` | Push AI prompt with untrusted-data boundaries, bounded diff excerpts, free-only `AIProviderManager` operation `push`, output validation, and advisory classification. |
| `src/config.ts` | Validated `push_analysis` defaults/settings and `pull_requests.ai.operations.push`. |
| `src/types.ts` | Push/check/compare types, classification fields, annotations, and `PushAnalysisState`. |

### Range and completeness

- Compare API pagination collects all commits and supplements the 300-file compare page with per-commit diffs (paginated).
- Initial pushes walk first-parent history within `max_commit_range` and enumerate the full resulting tree.
- Force pushes with an uncomparable original base fall back to the resulting commit's parent range and mark the run incomplete.
- Empty ranges (`before == after`) produce a complete successful check with zero files.
- Deleted files are reported without content scans; binary files, missing content, retrieval failures, file/content limits, compare truncation, disabled/failed tools, and AI unavailability all feed `complete` and `incompleteReasons`. A neutral conclusion is used for incomplete or advisory-only runs; confirmed findings meeting `fail_check_on` yield failure.

### History and concurrency

Each push check output contains a compressed marker `<!-- protocol:push:v1:... -->` holding `PushAnalysisState` keyed by repository, branch, commit SHA, and `push-analysis-v1`. The next push reads the marker from check runs at its `before` SHA, carries forward findings for untouched files, and reconciles changed-file findings with existing fingerprint logic to classify new, recurring/existing, resolved, and regression findings. Incomplete ranges suppress resolution. Existing check runs with the same external ID are skipped by default; forced/version/always reanalysis PATCHes the existing check run rather than creating duplicates, and prior annotations are not duplicated. Workflow concurrency is handled by `protocol-push-${{ github.ref }}`.
