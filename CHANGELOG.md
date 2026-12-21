# Changelog

All notable changes to PRØTOCOL are documented in this file.

## [Unreleased]

### Added

- **Pinned optional Semgrep setup for templates** (`templates/protocol.yml`, `templates/protocol-push.yml`, `templates/protocol-review.yml`, `templates/protocol-review-target.yml`, `.github/workflows/review.yml`, `.github/workflows/self-review.yml`, `test/workflows.test.ts`)
  - Review and push jobs install pinned Semgrep `1.190.0` via `pipx` before the PRØTOCOL action and before GitHub App token creation, so enabled Semgrep no longer marks analysis `incomplete` merely because the runner lacks the binary.
  - Set repository variable `PROTOCOL_INSTALL_SEMGREP` to `false` to skip the install; direct reusable-workflow callers can pass `install_semgrep: false`. Skipping the install leaves Semgrep enabled by default and causes `incomplete` unless Semgrep is disabled in configuration or provided through `PROTOCOL_SEMGREP_BIN`.
  - Updated workflow safety tests to allow only the exact pinned Semgrep install command in review jobs while still rejecting arbitrary shell steps, checkout, and other run commands. Documented security, runtime, and supply-chain trade-offs in README, `docs/WORKFLOWS.md`, `docs/CONFIGURATION.md`, and `SECURITY.md`.

- **History trust hardening** (`src/reporting.ts`, `src/reactions.ts`, `src/review.ts`, `src/push-report.ts`, `test/helpers/fake-github.ts`, `test/helpers/push-mock.ts`, `test/history-trust.test.ts`)
  - Review history, PR summary comments, and review-decision checks trust only `protocol-reviews[bot]` (PRØTOCOL Reviews App ID `6325744`), legacy `github-actions[bot]`, or the exact authenticated human login; other bots are rejected even if `/user` returns them.
  - Push history and duplicate check-run lookup trust only check runs from the PRØTOCOL Reviews App (App ID `6325744`, slug `protocol-reviews`) or legacy GitHub Actions (App ID `15368`, slug `github-actions`); check runs from other apps are ignored.
  - Added `test/history-trust.test.ts` tests that reject other bots and apps while confirming trusted App and legacy `github-actions[bot]` history remain readable.

- **GitHub App identity support** (`action.yml`, `.github/workflows/review.yml`, `.github/workflows/issues.yml`, `.github/workflows/intelligence.yml`, `templates/protocol.yml`, `templates/protocol-push.yml`, `test/workflows.test.ts`)
  - Workflows and templates can mint short-lived, repository-scoped PRØTOCOL GitHub App installation tokens with `actions/create-github-app-token` when `PROTOCOL_APP_ID` and `PROTOCOL_APP_PRIVATE_KEY` repository secrets exist. The App token is used for PR reviews, comments, reactions, labels, issue comments, and check runs, so attribution appears under the App's bot identity instead of `github-actions[bot]`.
  - Each job requests only its required App permissions: metadata read; contents read; pull-requests write or read; issues write; checks write. Commit statuses, administration, organization, workflow, and contents write permissions are not requested.
  - Existing installations remain compatible: missing App secrets skip token minting and fall back to `github.token`. Private keys stay in Actions secrets and are passed only to the official pinned token action; the PRØTOCOL action receives only the short-lived installation token. No action source or Git commit-author behavior changes.
  - Added a GitHub App section to README and updated docs/WORKFLOWS.md, SECURITY.md, and workflow YAML tests with GitHub App setup, permission rationale, authentication flow, troubleshooting, and credential-security guidance.

- **Universal pull request eligibility and hardened fork review** (`src/pull.ts`, `src/action.ts`, `src/review.ts`, `src/context.ts`, `src/reporting.ts`, `src/types.ts`, `src/findings.ts`, `src/github.ts`)
  - Eligibility is based only on the fetched pull request's base repository and owner. Internal branches, personal and organization forks, first-time contributors, contributors without write access, external head repositories, drafts, reopened pull requests, updated commits, force pushes, and deleted or inaccessible forks all use the same review pipeline. Head repository metadata never restricts eligibility and may be `null`.
  - Validates the pull request event envelope (action, PR number, base/head SHAs, optional repository/base identity) before API calls or writes, and validates the fetched API snapshot against the target repository before analysis. Review configuration is loaded from the validated base commit.
  - Fetches changed file content from the recorded head repository at the exact head SHA, with bounded diff-patch reconstruction when a fork is inaccessible or a fetch fails. Does not check out or execute head code. Malicious paths and oversized/unsafe content are rejected or skipped, binary files are reported, and security-sensitive changes (workflows, actions, PRØTOCOL configuration, dependency manifests) are listed for human attention.
  - Re-fetches and revalidates target identity, head SHA, and draft state immediately before writes. If the head SHA or draft state changed during analysis, all writes are skipped so stale results cannot overwrite newer commits.
  - Adds `passed`, `failed`, `blocked`, and `incomplete` review outcomes and `analysis_outcome` / `analysis_complete` action outputs. Blocked/incomplete analyses use a neutral check conclusion with explicit reasons; `analysis_complete` stays `false` whenever blocked or incomplete inputs remain, even if a finding also fails the check. Draft pull requests are never approved, and approval additionally requires a complete pass. History records draft state so `converted_to_draft` and `ready_for_review` trigger fresh evaluation while duplicate events stay suppressed.
  - Handles GitHub API and context read limitations without crashing or silently passing: changed-file list failures produce a blocked, neutral analysis; review-history, commit-context, existing-check, and base-tree read failures mark analysis incomplete; publication is skipped if the pull request cannot be revalidated or its state changes during processing.
  - Expands review triggers to `opened`, `reopened`, `synchronize`, `ready_for_review`, `converted_to_draft`, and `review_requested`, removes same-repository head guards from review templates/reusable workflows, switches default review templates to the safe API-only `pull_request_target` lane, adds job concurrency, and pins third-party actions (`actions/checkout`, `actions/setup-node`, `actions/upload-artifact`) to immutable commit SHAs.
  - Adds regression tests for internal, personal-fork, organization-fork, first-time-contributor, external no-write, draft, reopened, synchronize, force-push, deleted-fork, workflow-modifying, prompt-injection, PRØTOCOL-tampering, and stale-head scenarios, plus workflow YAML validation tests.

- **Native push analysis mode** (`src/push.ts`, `src/push-report.ts`, `src/ai/push.ts`, `src/action.ts`, `src/config.ts`, `src/github.ts`)
  - Adds a dedicated `push` mode scoped by default to `XiONDiGiTaL/EmblemWeave` branch `main`; other repositories must configure `push_analysis.repositories`.
  - Analyzes complete push ranges through the GitHub API with compare pagination, 300-file per-commit supplementation, initial-push tree analysis, force-push parent fallback, empty-range handling, deletions, renames, binary files, and explicit incomplete reporting for commit/file/content/AI/tool limits. Never checks out or executes analyzed code.
  - Reuses secret scanning, unsafe-pattern scanning, Semgrep, OSV dependency scanning, finding fingerprints, reconciliation, and the free-only AI provider manager with advisory-only AI findings.
  - Publishes one `PRØTOCOL / Push Analysis` commit check (`success`, `failure`, or `neutral`) with range, commit/file counts, severity and confirmed/advisory counts, AI availability, completeness, file:line recommendations, valid bounded annotations, and no commit comments.
  - Stores compressed history in the check-run output keyed by repository, branch, commit SHA, and analysis version; tracks new, recurring, resolved, and regression findings, suppresses duplicates, supports forced/version/always reanalysis by updating the existing check run, and relies on a dedicated push concurrency group.
  - Adds validated `push_analysis` configuration, `push` AI operation settings, action outputs, `templates/protocol-push.yml`, `docs/PUSH_ANALYSIS.md`, mocked GitHub/AI/OSV push flow tests, and rebuilds `dist/action.cjs`.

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

- `npm run check`: typecheck, build, and automated tests pass. Coverage includes local fake GitHub reaction routes for idempotency, human-reaction preservation, ownership checks, review-decision guards, issue reactions, and reaction-failure non-blocking behavior, plus mocked AI provider tests for free-only model selection, fallback, rate limits, invalid/missing keys, unavailable/paid models, NVIDIA free-endpoint checks, timeouts, malformed output, secret redaction, provider health, caching, concurrency, per-operation settings, config validation, and intelligence AI availability.
- Provider calls, fallback, and free-only enforcement are tested with local fake OpenAI-compatible servers. Live provider inference requires repository secrets and available free models; live issue classification, repository intelligence AI insights, and real GitHub reaction updates are not part of the default automated checks.
- GitHub's Reactions API supports only `+1`, `-1`, `laugh`, `confused`, `heart`, `hooray`, `rocket`, and `eyes`; literal ✅/❌/⚠️ reactions are not possible, so PRØTOCOL uses documented aliases and summary badges. Free provider quotas, model availability, and account policies remain provider-controlled.

## [1.0.0] - 2026-12-15

First production release.

### Added

- **Pull request intelligence** (`src/review.ts`)
  - Reviews `opened`, `reopened`, `synchronize`, and `ready_for_review` events, plus manual `workflow_dispatch` reviews.
  - Retrieves relevant base-branch context within a character and file budget: changed files, manifests, nearby source and tests, documentation, CI workflows, linked issues, commits, and prior review findings.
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
- Live GitHub Actions verified the deterministic PR review lifecycle (a high-severity finding, resolution on a later commit without a duplicate inline comment, and a passed check), the reusable review workflow, issue-opened classification guards with no AI key, and repository intelligence report upload.
- Not live-verified: AI inference and AI label assignment (no provider key), Semgrep in the hosted runner (not installed; skipped), and the optional `pull_request_target` fork lane (requires an explicit event policy; not used by this repository's own workflows).

### Known limitations

- No live AI provider key was available during release verification. Provider behavior is covered by local HTTP tests; live free-model availability depends on provider accounts and policies.
- Semgrep requires the `semgrep` binary (for example installed with `pipx install semgrep` or a setup step) or a custom `PROTOCOL_SEMGREP_BIN`; it is skipped cleanly when absent.
- GitHub-native review history stores compressed state in the review body and is bounded by GitHub comment size limits.
- Repository intelligence reports patterns only; it does not establish root causes.
