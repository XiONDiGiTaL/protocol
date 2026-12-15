# Changelog

All notable changes to PRØTOCOL are documented in this file.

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
