# Changelog

All notable changes to PRØTOCOL are documented in this file.

## [Unreleased]

### Added

- **Native push analysis mode** (`src/push.ts`, `src/push-report.ts`, `src/ai/push.ts`, `src/action.ts`, `src/config.ts`, `src/github.ts`)
  - Adds a dedicated `push` mode scoped by default to `XiONDiGiTaL/EmblemWeave` branch `main`; other repositories must configure `push_analysis.repositories`.
  - Analyzes complete push ranges through the GitHub API with compare pagination, 300-file per-commit supplementation, initial-push tree analysis, force-push parent fallback, empty-range handling, deletions, renames, binary files, and explicit incomplete reporting for commit/file/content/AI/tool limits. Never checks out or executes analyzed code.
  - Reuses secret scanning, unsafe-pattern scanning, Semgrep, OSV dependency scanning, finding fingerprints, reconciliation, and the free-only AI provider manager with advisory-only AI findings.
  - Publishes one `PRØTOCOL / Push Analysis` commit check (`success`, `failure`, or `neutral`) with range, commit/file counts, severity and confirmed/advisory counts, AI availability, completeness, file:line recommendations, valid bounded annotations, and no commit comments.
  - Stores compressed history in the check-run output keyed by repository, branch, commit SHA, and analysis version; tracks new, recurring, resolved, and regression findings, suppresses duplicates, supports forced/version/always reanalysis by updating the existing check run, and relies on a dedicated push concurrency group.
  - Adds validated `push_analysis` configuration, `push` AI operation settings, action outputs, `templates/protocol-push.yml`, `docs/PUSH_ANALYSIS.md`, mocked GitHub/AI/OSV push flow tests, and rebuilds `dist/action.cjs`.
  - Validated in GitHub Actions on the feature branch: typecheck, build, and 95/95 tests pass.

- **Free AI inference engine** (`src/ai/provider.ts`, `src/ai/intelligence.ts`, `src/config.ts`)
  - Central `AIProviderManager` routes PR review, inline finding explanations, issue classification, and repository intelligence insights through one provider interface.
  - OpenRouter is the primary provider with `openrouter/free`, free-model discovery, and explicit free model checks; Groq is the secondary provider with explicit known free-tier candidates; custom OpenAI-compatible endpoints require an explicit model and confirmation that remote endpoints are free.
  - Free-only enforcement is mandatory: `free_only: false` and `allow_paid_models: true` are rejected, paid or unverified models fail closed, and provider selection can never move to a paid model.
  - Added provider priority, provider-specific models and settings, per-operation settings (`review`, `issues`, `intelligence`), fallback behavior, bounded retries with exponential backoff, Retry-After support, timeouts, prompt context limits, max concurrency, per-run provider health, validated result caching, and secret-safe status reporting.
  - Repository intelligence adds optional, clearly labeled unconfirmed AI insights; deterministic report sections and review checks continue when AI is unavailable.
  - Added mocked tests for provider success and fallback, rate limits, invalid/missing keys, unavailable/paid models, timeouts, malformed output, free-only enforcement, secret redaction, concurrency, caching, custom endpoint confirmation, config validation, and intelligence AI availability.
- **NVIDIA free-endpoint provider** (`src/ai/provider.ts`, `src/config.ts`)
  - Added `nvidia` as a built-in OpenAI-compatible provider using `NVIDIA_API_KEY` and `https://integrate.api.nvidia.com/v1`.
  - `model: auto` selects only the first available model from PRØTOCOL's known NVIDIA free-endpoint list. Explicit NVIDIA models must be in that list and available; unverified or unavailable models fail closed.
  - Added `NVIDIA_API_KEY` to action secret redaction and workflow/template environments, and updated configuration validation, docs, and tests.
  - Provider chat requests use an ASCII `User-Agent` header so NVIDIA's gateway accepts them.
- **Pull request reaction lifecycle and persistent summary comment** (`src/reactions.ts`, `src/review.ts`, `src/github.ts`)
  - Creates or identifies one PRØTOCOL summary comment marked with `<!-- protocol:pr-summary:v1 -->`, adds an in-progress 👀 reaction, and updates the same comment across commits.
  - Clean reviews get a ✅ summary badge and completion reaction; changes-required reviews get ❌ with a severity table and link to the detailed review; warning-only reviews get ⚠️ and clearly distinguish non-blocking warnings.
  - Removes only PRØTOCOL's own previous status reactions before applying the final reaction. Human reactions are never modified, and repeated runs do not duplicate reactions or comments.
  - New commits refresh the summary, reaction, and resolved findings. A skipped commit leaves the existing reaction state unchanged.
  - Reaction failures are caught and logged without blocking review, inline comments, or the check run.
- **Configurable native review decisions** (`reactions.review_decisions`)
  - Supports `comment_only` (default), `approve_when_clean`, and `request_changes`, plus `approve_when_clean` and `request_changes_on_high_severity` flags and the legacy `pull_requests.review.policy`.
  - Never approves PRØTOCOL's own pull requests and avoids duplicate `APPROVE`/`REQUEST_CHANGES` reviews for the same commit by falling back to `COMMENT` when a trusted decision already exists.
  - The default comment-only configuration does not approve or request changes without an explicit policy.
- **Issue reactions** (`src/issues.ts`)
  - Independently configurable reactions on newly opened issues only: 👀 during analysis, ✅ when classification succeeds, and ⚠️ when classification is uncertain or AI is unavailable. Never uses ❌ or a negative vote to reject a bug report; never modifies existing issue reactions or backfills history.
  - Reaction failures do not block label classification or the classification comment.
- **Reaction configuration and permissions**
  - Added the `reactions` configuration block with validation for GitHub-supported reaction contents and semantic aliases (`white_check_mark`, `x`, `warning`, `mag`). GitHub has no native checkmark/X/warning reaction, so aliases resolve to supported contents while the exact emoji is shown in the PR summary badge. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md#reactions).
  - Added `issues: write` to review jobs/templates for PR summary comments and reactions. Only the existing required permissions are granted: `contents: read`, `pull-requests: write`, `issues: write`, `checks: write`.

### Verification

- `npm run check`: typecheck, build, and 79/79 tests passed, including local fake GitHub reaction routes for idempotency, human-reaction preservation, ownership checks, review-decision guards, issue reactions, and reaction-failure non-blocking behavior, plus mocked AI provider tests for free-only model selection, fallback, rate limits, invalid/missing keys, unavailable/paid models, NVIDIA free-endpoint checks, timeouts, malformed output, secret redaction, provider health, caching, concurrency, per-operation settings, config validation, and intelligence AI availability.
- Live-verified in GitHub Actions with repository provider secrets and a temporary manual workflow on PR #5:
  - OpenRouter run [49607864692](https://github.com/XiONDiGiTaL/protocol/actions/runs/49607864692) used `openrouter/free` through the free model router. The review reported `AI: available (openrouter / openrouter/free)` and provider outcome `success`.
  - Groq run [49608028653](https://github.com/XiONDiGiTaL/protocol/actions/runs/49608028653) used `openai/gpt-oss-120b` from the known free-tier candidate list. The review reported `AI: available (groq / openai/gpt-oss-120b)`, provider outcome `success`, and posted validated AI suggestions.
  - NVIDIA run [49610576040](https://github.com/XiONDiGiTaL/protocol/actions/runs/49610576040) on PR #6 used `nvidia/nemotron-3.5-lightning-30b-a3b` from the known free-endpoint candidate list. The review reported `AI: available (nvidia / nvidia/nemotron-3.5-lightning-30b-a3b)` and provider outcome `success`.
  - All runs used the new local action from main without checking out PR code. No key values were printed.
- Not live-verified in this check: issue classification and repository intelligence with live provider calls, and real GitHub reaction updates against github.com. Local fake GitHub and fake OpenAI-compatible provider servers also validate the full request flow. GitHub's Reactions API supports only `+1`, `-1`, `laugh`, `confused`, `heart`, `hooray`, `rocket`, and `eyes`; literal ✅/❌/⚠️ reactions are not possible, so PRØTOCOL uses documented aliases and summary badges. Free provider quotas, model availability, and account policies remain provider-controlled.

## [1.0.0] - 2026-12-15

First production release.

### Added

- **Pull request intelligence** (`src/review.ts`)
  - Reviews `opened`, `reopened`, `synchronize`, and `ready_for_review` events, plus manual `workflow_dispatch` reviews.
  - Retrieves relevant base-branch context within a character and file budget: changed files, manifests, nearby source and tests, documentation, CI workflows, linked issues, and prior review findings.
  - Deterministic analysis: secret scanning, unsafe pattern scanning, Semgrep (when available), OSV dependency queries for changed manifests, and reading existing PR check runs. No untrusted pull request code is executed.
  - Optional OpenAI-compatible AI review with strict JSON validation, provider fallback, retries, timeouts, free-model selection, and explicit paid-model blocking by default.
  - GitHub inline comments, review summary with observed code evidence, check run, and configurable policies (`comment`, `approve_when_clean`, `request_changes`, `fail_check_on`).
  - Compressed review history stored in a hidden marker in the review body; tracks open, resolved, existing, regression, and known false-positive findings; suppresses duplicate inline comments.
  - False-positive tracking through `false_positive_fingerprints`.
  - Secret redaction in logs, prompts, errors, and posted text; sensitive files are omitted from AI context.
  - Graceful fallback when GitHub rejects an `APPROVE` or `REQUEST_CHANGES` review event.
- **Issue intelligence** (`src/issues.ts`)
  - Classifies only `issues.opened` events. The workflow trigger, action event check, new-issue age window, state file, and marker enforce that existing issues are never edited, relabeled, backfilled, or reclassified.
  - Discovers existing repository labels and prefers them; optionally creates configured missing labels only when `create_missing_labels` is explicitly enabled.
  - Confidence thresholds with high-confidence multi-label assignment and medium-confidence broad-label fallback; low-confidence issues receive no labels.
  - Never removes or replaces labels, and optionally posts a concise classification comment.
- **Repository intelligence** (`src/intelligence.ts`)
  - Scans recent issues, PRs, and stored review states to report recurring issue components, repeated crash and performance reports, recurring review findings, unresolved review and security findings, cross-issue relationships, and potential regressions.
  - Clearly labels patterns as potential, not confirmed root causes. Does not modify existing issues.
  - Optional dedicated report issue when `publish_report: true`; default posts a workflow step summary and writes `.protocol-state/protocol-report.md`.
- **Action and configuration**
  - Single Node 24 JavaScript action (`dist/action.cjs`) with validated `.github/protocol.yml` configuration loaded from the base commit for PRs.
  - Least-privilege workflow templates for review, issues, and intelligence, plus a single-workflow install and reusable workflow callers. Default review workflows use `pull_request` for same-repository branches and `workflow_dispatch` for maintainer reviews; an optional `pull_request_target` fork lane template documents the narrowly scoped Actions event policy required since GitHub's December 2, 2026 public-repository default block.
  - Node 24 action runtime and official GitHub Actions v7 in the repository workflows.
  - Open-source CI (`npm run check`) with 62 automated tests using local fake GitHub, AI, and OSV HTTP servers.

### Verification

- `npm run check`: typecheck, build, and 62/62 tests passed.
- Live GitHub Actions on `XiONDiGiTaL/protocol`: CI passed on `main` and test PRs; manual `workflow_dispatch` review posted an inline high-severity deterministic finding and a failing `PRØTOCOL / Review` check; a later `synchronize` commit resolved the finding with no duplicate inline comment and a successful check; a new PR's `opened` event ran the reusable review workflow successfully; a reopen event skipped the already-reviewed commit; newly opened issues #1 and #4 ran classification through the direct and reusable workflows and, with no AI key, applied no labels and left existing issues untouched; editing issue #1 triggered no run; repository intelligence ran through the reusable workflow and uploaded the report artifact.
- Not live-verified: AI inference and AI label assignment (no provider key), Semgrep in the hosted runner (not installed; skipped), and the optional `pull_request_target` fork lane (requires an explicit event policy; not used by this repository's own workflows).

### Known limitations

- No live AI provider key was available during release verification. Provider behavior is covered by local HTTP tests; live free-model availability depends on provider accounts and policies.
- Semgrep requires the `semgrep` binary (for example installed with `pipx install semgrep` or a setup step) or a custom `PROTOCOL_SEMGREP_BIN`; it is skipped cleanly when absent.
- GitHub-native review history stores compressed state in the review body and is bounded by GitHub comment size limits.
- Repository intelligence reports patterns only; it does not establish root causes.
