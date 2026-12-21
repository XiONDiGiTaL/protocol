# PRØTOCOL v1.0.0

**Every change has a standard. Every review enforces it.**

First production release of PRØTOCOL: an independent, Apache-2.0, GitHub-native system for pull request review, issue classification, and repository intelligence. It runs entirely in GitHub Actions with no hosted service, database, credit system, or mandatory paid AI.

## Highlights

- **PR Intelligence**: deterministic secret, pattern, Semgrep (optional), OSV dependency, and existing-check analysis; optional free-model AI review with strict JSON validation; inline comments, summary review, `PRØTOCOL / Review` check run, policies, duplicate suppression, compressed review history in the review body, regression and resolved tracking, and configurable false-positive fingerprints.
- **Issue Intelligence**: classifies only `issues.opened`; discovers existing labels; applies labels by confidence; supports specific and multiple labels; never removes labels, never modifies existing issues, never silently creates labels; optional concise comment. Enforced in workflows and code.
- **Repository Intelligence**: potential recurring issue patterns, repeated crash and performance reports, recurring and unresolved review findings, unresolved security findings, cross-issue relationships, and potential regressions. Never claims confirmed root causes and never edits existing issues. Optional dedicated report issue (`publish_report`, default false).
- **Security**: least-privilege permissions, no PR code checkout or execution, base-commit configuration for PRs, provider secrets never sent to GitHub/AI incorrectly, secret redaction, sensitive file exclusion from AI context, prompt-injection defenses, sanitized model output, and trusted history markers.
- **Providers**: OpenRouter free models, Groq free-tier candidates, and custom OpenAI-compatible endpoints; paid models blocked unless explicitly allowed; provider fallback, retries, timeouts, rate-limit handling and detailed status reporting. Deterministic checks always continue without AI.
- **Packaging and docs**: single Node 24 action (`dist/action.cjs`), validated `.github/protocol.yml`, single-workflow and reusable workflow templates, full configuration and provider docs, security policy, third-party notices (`NOTICE`), changelog, and banner.

## Verification

- `npm run check` passes: TypeScript typecheck, esbuild build, and 62 automated tests using real local HTTP fake GitHub, AI, and OSV servers.
- Live GitHub Actions verified the deterministic PR review lifecycle (a high-severity finding, resolution on a later commit without a duplicate inline comment, and a passed check), the reusable review workflow, issue-opened classification guards with no AI key, and repository intelligence report upload.
- Not live-verified: AI inference and AI label assignment against OpenRouter or Groq (no provider key available), Semgrep in the hosted runner (not installed; skipped), and the optional `pull_request_target` fork lane (requires an Actions event-policy opt-in).

## Requirements and limitations

- GitHub Actions with a `node24` runner (GitHub-hosted `ubuntu-latest`); no local installation is required for users.
- At v1.0.0, default review workflows used `pull_request` for same-repository branches and `workflow_dispatch` for maintainer reviews. Current Unreleased behavior: all review templates use the API-only `pull_request_target` lane and accept every pull request targeting the repository regardless of its head repository, with a narrowly scoped Actions event policy required in public repositories since December 2, 2026. See `CHANGELOG.md`.
- Semgrep is optional and runs only if the `semgrep` binary is installed in the review job.
- Review history is stored in a compressed hidden marker in the review body, bounded by comment size limits.
- Free provider availability, rate limits, and model access are controlled by the providers, not PRØTOCOL.
- AI findings are unconfirmed suggestions; deterministic findings are confirmed matches from tools or rules.

See [CHANGELOG.md](../CHANGELOG.md), [README.md](../README.md), [docs/WORKFLOWS.md](WORKFLOWS.md), [docs/CONFIGURATION.md](CONFIGURATION.md), and [docs/PROVIDERS.md](PROVIDERS.md).
