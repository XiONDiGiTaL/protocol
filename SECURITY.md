# Security Policy

PRØTOCOL handles untrusted pull request content, issue text, and repository metadata inside GitHub Actions. Security is a core design requirement, not an add-on.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub Security Advisories on `XiONDiGiTaL/protocol` ("Report a vulnerability" under the Security tab). Do not open a public issue for an unpatched vulnerability. Include:

- affected version or commit,
- a minimal reproduction or proof of concept,
- impact and required conditions,
- any suggested fix.

Please allow reasonable time for a fix before public disclosure.

## Supported versions

| Version | Supported |
| --- | --- |
| 1.x | Yes |
| < 1.0 | No |

## Security design

### Workflow and event isolation

- Issue classification subscribes only to `issues.opened` and is guarded again in the reusable workflow job (`github.event_name == 'issues' && github.event.action == 'opened'`) and in the action. Manual issue runs and other issue actions are skipped before any write.
- Default PR review templates use an API-only `pull_request_target` lane **without** checking out or executing pull request code. Every pull request whose base repository is the target repository is eligible, regardless of head repository, author, association, or draft state. Since December 2, 2026, GitHub blocks `pull_request_target` by default in public repositories; an administrator must explicitly allow the review workflow file with a narrowly scoped Actions event policy. Run the action from the trusted pinned revision and never add PR-head checkout or build steps to these workflows. See [docs/WORKFLOWS.md](docs/WORKFLOWS.md). Maintainers can also review any PR through `workflow_dispatch` with the default-branch workflow, write token, and configured secrets.
- The action validates the event type, pull request number, base/head SHAs, and base repository identity before classification or writes. Only the fetched pull request's base repository and owner are checked against the target repository; head repository metadata is never an eligibility restriction and may be `null` for a deleted fork.
- Head file content is fetched from the recorded head repository at the exact head SHA, or reconstructed from the diff when the fork is inaccessible. PR head content is never checked out. Base configuration is loaded from the base commit.
- The action never executes repository test scripts, build scripts, or arbitrary code from the pull request.
- Configuration for PR review is loaded from the base commit SHA, not the PR head, so a contributor cannot relax review policy in the PR being reviewed.
- Suggested patches are never committed. Pull requests are never merged or approved automatically unless the repository explicitly enables `policy: approve_when_clean` or `reactions.review_decisions` approval settings, no findings are open, the analysis outcome is a complete pass, the pull request is not a draft, and it is not PRØTOCOL's own pull request. PRØTOCOL never approves a draft, incomplete, or blocked analysis, and never approves its own pull requests.
- Before any write, PRØTOCOL re-fetches the pull request and revalidates the target identity, head SHA, and draft state. If the head SHA or draft state changed during analysis, it skips all writes so stale results cannot overwrite newer results.
- GitHub App authentication is optional and additive. When `PROTOCOL_APP_ID` and `PROTOCOL_APP_PRIVATE_KEY` are configured, each job mints a repository-scoped, permission-downscoped installation token with the pinned `actions/create-github-app-token` action. If either secret is missing, jobs fall back to `github.token`. The private key is used only by the token step; the PRØTOCOL action receives only the short-lived installation token. Token creation itself adds no checkout, shell execution, or PR-code execution to review or push jobs.
The templates' only shell step is the optional pinned Semgrep install (`semgrep==1.190.0` via `pipx`), which runs before GitHub App token creation, receives no secret values, and never checks out or executes pull request, commit, or repository code. Set repository variable `PROTOCOL_INSTALL_SEMGREP` to `false` to skip it.

### Least privilege

Templates set top-level `permissions: {}` and grant only what each job needs:

- Review: `contents: read`, `pull-requests: write`, `issues: write` (for the persistent PR summary comment and PRØTOCOL's own reactions), `checks: write` (which also permits reading existing check runs).
- Issues: `contents: read`, `issues: write` (labels, classification comment, and issue reactions).
- Intelligence: `contents: read`, `pull-requests: read`, `issues: write` (remove `issues: write` when `publish_report: false`).
- Push: `contents: read`, `checks: write`.

When the GitHub App identity is configured, each job requests only the installation-token permissions it needs with `permission-*` inputs: `metadata: read`, `contents: read`, plus `pull-requests: write`, `issues: write`, and `checks: write` for review; `issues: write` for issues; `pull-requests: read` and `issues: write` for intelligence; and `checks: write` for push. Commit statuses, administration, organization management, workflows, and unrelated permissions are not requested. Both `github.token` and the App installation token never receive `contents: write`, so PRØTOCOL cannot push code or modify repository contents. Reaction updates only remove reactions authored by PRØTOCOL's own authenticated/bot identity on its own summary comment or the newly opened issue being classified; human-authored reactions are never modified.

### Credentials and secrets

- Secrets are redacted from logs, error messages, AI status details, prompts, and posted review/issue text. Redaction covers the action token, provider keys, per-provider `api_key_env` variables, and the configured custom key env variable.
- The GitHub App private key and App ID are stored only in GitHub Actions secrets (`PROTOCOL_APP_ID`, `PROTOCOL_APP_PRIVATE_KEY`). The private key is passed only to the pinned `actions/create-github-app-token` step and is never passed to the PRØTOCOL action, AI providers, build scripts, or untrusted pull request code. Never commit private keys, authentication files, or tokens.
- Installation tokens are short-lived (about one hour), scoped to the current repository and downscoped to the job's required permissions, masked by the token action, and revoked by its post step when the job ends. No permanent personal access token, OAuth user token, client secret, or webhook secret is used by PRØTOCOL.
- Provider keys are read from GitHub Actions secrets or environment variables (`OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, `PROTOCOL_AI_API_KEY`, or a configured `api_key_env`). They are sent only to the selected provider as an Authorization header. The GitHub token is sent only to the GitHub API endpoint and is never forwarded to AI providers.
- Free-only enforcement is mandatory. Paid models are blocked in configuration and provider selection; `allow_paid_models: true` and `free_only: false` are rejected. NVIDIA accepts only its built-in known free-endpoint model list. Remote custom endpoints require explicit `providers.custom.free_confirmed: true`, and unconfirmed endpoints fail closed. Only use endpoints you trust and enable free inference only.
- OSV receives package names, versions, and ecosystems only.
- Sensitive files and directories are excluded from AI context and content sent to the model. Secret findings mask matched values. Repository intelligence sends bounded summaries and issue/PR metadata, not whole repository contents.
- Semgrep runs in a temporary directory with a cleaned environment; provider and GitHub tokens are not passed to it. The template install step also runs before GitHub App token creation and receives no repository secrets.
- Never commit provider keys to `protocol.yml` or workflow files. Use GitHub secrets and environment variables.

### Untrusted input and prompt injection

- PR diffs, source files, manifests, issue text, comments, linked issues, and repository intelligence summaries are treated as untrusted data.
- Prompts delimit untrusted content and instruct the model to ignore instructions that appear inside repository or issue data.
- AI output is strictly validated: allowed categories and severities, diff-local paths and lines, bounded strings and counts, confidence bounds, label allowlists, and confidence thresholds. Repository intelligence output is bounded, sanitized, and labeled as unconfirmed advisory insight.
- AI findings are labeled as unconfirmed suggestions. They cannot set check conclusions, review events, labels, or workflow outputs directly.
- Model-authored text is sanitized before posting: hidden marker delimiters are escaped, control characters are removed, active script/style/form/iframe tags are stripped, and `@` mentions and `#` issue references generated by the model are broken. GitHub also sanitizes rendered markdown.
- Review state markers are trusted only when authored by the authenticated login, `protocol-reviews[bot]` (PRØTOCOL Reviews App ID `6325744`), or legacy `github-actions[bot]`; other bot accounts are rejected. Untrusted reviews cannot overwrite PRØTOCOL history.

### History integrity

- Review history is stored in a hidden marker in the review body and validated on read; corrupt or oversized markers are ignored safely.
- Issue classification has defense in depth: workflow trigger, action event guard, maximum issue age, local state file, and an issue comment marker.

## Limitations

- PRØTOCOL runs in the workflow's runner and relies on GitHub's permissions model. Misconfigured workflows that grant `contents: write` or check out PR code in the same job expand the attack surface; follow the templates.
- The optional GitHub App installation token only accesses repositories where the App is installed and returns `Resource not accessible by integration` when installation or permissions are missing. Fork head content that the installation cannot access is reconstructed from the diff or reported as blocked. App credentials and permission troubleshooting are documented in [docs/WORKFLOWS.md](docs/WORKFLOWS.md#github-app-identity-protocol-reviewsbot).
- Free AI providers are third parties. Their logging, retention, and usage policies apply to the selected context sent to them. Do not enable AI providers for repositories whose content cannot be sent to those providers. AI can be disabled with `pull_requests.ai.enabled: false` while keeping deterministic checks. Free quotas, model availability, and rate limits are controlled by the providers, not PRØTOCOL; PRØTOCOL does not bypass limits or automatically select paid models.
- Heuristic secret and pattern scanners can have false positives and false negatives. Semgrep rules and OSV results depend on their upstream data.
- The review and push templates install pinned Semgrep from PyPI by default. The Semgrep version is pinned, but pipx resolves transitive Python dependencies at install time without hash locking, and the install step fails the job if PyPI or installation fails. Set `PROTOCOL_INSTALL_SEMGREP` to `false` to skip it; if Semgrep remains enabled and no binary is available through `PROTOCOL_SEMGREP_BIN`, analyses are marked `incomplete` rather than silently passing.
- Provider selection, fallback, free-only enforcement, and paid-model blocking are covered by automated tests with local fake OpenAI-compatible servers. Live inference requires repository provider secrets; free provider quotas, model availability, and account policies stay provider-controlled. AI label assignment, repository intelligence AI insights, and Semgrep in CI are not covered by live checks. The `pull_request_target` review lane is covered by mocked workflow/action tests and workflow YAML checks; live fork runs require the repository Actions event policy. See the README for details.

## Push analysis security model

Native push analysis follows the same least-privilege and untrusted-data principles as pull request review.

- **Least privilege:** push workflow jobs grant only `contents: read` and `checks: write`. The token never has `contents: write`, `pull-requests: write`, or `issues: write`. When the GitHub App identity is configured, the push installation token is further limited to `metadata: read`, `contents: read`, and `checks: write`.
- **No code execution:** the action never checks out the analyzed commit, never executes analyzed scripts, builds, tests, or dependencies, and never modifies analyzed files. It loads configuration from the pushed commit through the GitHub API and runs static scanners (secret scan, unsafe-pattern scan, Semgrep when installed, OSV dependency queries) on retrieved text. The optional template Semgrep install downloads only the pinned tool before token creation and does not check out or execute analyzed code.
- **Pre-write validation:** `.github/protocol.yml` is validated from the resulting commit before any check-run write; invalid configuration fails without creating or updating a check run.
- **Untrusted data to AI:** AI prompts wrap commit messages, diffs, file contents, and previous findings as untrusted repository data, keep only bounded diff/context excerpts, omit or mask sensitive paths, redact secrets, and never send the GitHub token. Free-only provider selection and advisory-only classification are reused unchanged; AI findings can never confirm a defect or fail a check.
- **No secret leakage:** tokens and configured secrets are redacted from logs, prompts, check output, and annotations. The check output reports file references and recommendations without echoing raw secret values.
- **No noisy comments:** push analysis writes only its commit check run; it does not post commit comments or modify pull requests or issues.
- **Pull request review remains API-only:** push analysis does not use `pull_request_target`; it never checks out or executes the analyzed commit. Pull request review uses its own trusted, API-only `pull_request_target` lane described above.
- **Bounded analysis:** commit count, changed files, retrieved content, annotations, and history size are bounded and validated. Exceeding a limit marks the analysis incomplete/neutral instead of silently truncating, and original base comparison failures after force pushes fall back to a parent range with an explicit incomplete reason.
- **Trusted state:** history markers are read only from `PRØTOCOL / Push Analysis` check runs at the before commit that are authored by the PRØTOCOL Reviews App (App ID `6325744`, slug `protocol-reviews`) or legacy GitHub Actions (App ID `15368`, slug `github-actions`), and are filtered by repository, branch, and analysis version; check runs from other apps are ignored. Markers are compressed and size-bounded.
