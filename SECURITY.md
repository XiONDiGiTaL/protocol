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
- Default PR workflows use `pull_request` **without** checking out or executing pull request code. Automatic runs are limited to branches in the same repository; fork `pull_request` runs get a read-only token and no secrets, so the templates skip automatic fork reviews. Maintainers can review a fork PR through `workflow_dispatch` with the default-branch workflow, write token, and configured secrets.
- The optional automatic fork lane (`templates/protocol-review-target.yml`) uses `pull_request_target` **without** checkout of PR code. Since December 2, 2026, GitHub blocks `pull_request_target` by default in public repositories; an administrator must explicitly allow it for that single workflow file with an Actions event policy. Scope the policy to the workflow file, run the action from the pinned tag `XiONDiGiTaL/protocol@v1` or a commit SHA, and never add PR-head checkout or build steps to these workflows. See [docs/WORKFLOWS.md](docs/WORKFLOWS.md).
- The action never executes repository test scripts, build scripts, or arbitrary code from the pull request.
- Configuration for PR review is loaded from the base commit SHA, not the PR head, so a contributor cannot relax review policy in the PR being reviewed.
- Suggested patches are never committed. Pull requests are never merged or approved automatically unless the repository explicitly enables `policy: approve_when_clean` or `reactions.review_decisions` approval settings and no findings are open. PRØTOCOL never approves its own pull requests.

### Least privilege

Templates set top-level `permissions: {}` and grant only what each job needs:

- Review: `contents: read`, `pull-requests: write`, `issues: write` (for the persistent PR summary comment and PRØTOCOL's own reactions), `checks: write` (which also permits reading existing check runs).
- Issues: `contents: read`, `issues: write` (labels, classification comment, and issue reactions).
- Intelligence: `contents: read`, `pull-requests: read`, `issues: write` (remove `issues: write` when `publish_report: false`).

The token never gets `contents: write`, so PRØTOCOL cannot push code or modify repository contents. Reaction updates only remove reactions authored by PRØTOCOL's own authenticated/bot identity on its own summary comment or the newly opened issue being classified; human-authored reactions are never modified.

### Credentials and secrets

- Secrets are redacted from logs, error messages, AI status details, prompts, and posted review/issue text. Redaction covers the action token, provider keys, per-provider `api_key_env` variables, and the configured custom key env variable.
- Provider keys are read from GitHub Actions secrets or environment variables (`OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, `PROTOCOL_AI_API_KEY`, or a configured `api_key_env`). They are sent only to the selected provider as an Authorization header. The GitHub token is sent only to the GitHub API endpoint and is never forwarded to AI providers.
- Free-only enforcement is mandatory. Paid models are blocked in configuration and provider selection; `allow_paid_models: true` and `free_only: false` are rejected. NVIDIA accepts only its built-in known free-endpoint model list. Remote custom endpoints require explicit `providers.custom.free_confirmed: true`, and unconfirmed endpoints fail closed. Only use endpoints you trust and enable free inference only.
- OSV receives package names, versions, and ecosystems only.
- Sensitive files and directories are excluded from AI context and content sent to the model. Secret findings mask matched values. Repository intelligence sends bounded summaries and issue/PR metadata, not whole repository contents.
- Semgrep runs in a temporary directory with a cleaned environment; provider and GitHub tokens are not passed to it.
- Never commit provider keys to `protocol.yml` or workflow files. Use GitHub secrets and environment variables.

### Untrusted input and prompt injection

- PR diffs, source files, manifests, issue text, comments, linked issues, and repository intelligence summaries are treated as untrusted data.
- Prompts delimit untrusted content and instruct the model to ignore instructions that appear inside repository or issue data.
- AI output is strictly validated: allowed categories and severities, diff-local paths and lines, bounded strings and counts, confidence bounds, label allowlists, and confidence thresholds. Repository intelligence output is bounded, sanitized, and labeled as unconfirmed advisory insight.
- AI findings are labeled as unconfirmed suggestions. They cannot set check conclusions, review events, labels, or workflow outputs directly.
- Model-authored text is sanitized before posting: hidden marker delimiters are escaped, control characters are removed, active script/style/form/iframe tags are stripped, and `@` mentions and `#` issue references generated by the model are broken. GitHub also sanitizes rendered markdown.
- Review state markers are trusted only when authored by the authenticated login or a bot account. Untrusted reviews cannot overwrite PRØTOCOL history.

### History integrity

- Review history is stored in a hidden marker in the review body and validated on read; corrupt or oversized markers are ignored safely.
- Issue classification has defense in depth: workflow trigger, action event guard, maximum issue age, local state file, and an issue comment marker.

## Limitations

- PRØTOCOL runs in the workflow's runner and relies on GitHub's permissions model. Misconfigured workflows that grant `contents: write` or check out PR code in the same job expand the attack surface; follow the templates.
- Free AI providers are third parties. Their logging, retention, and usage policies apply to the selected context sent to them. Do not enable AI providers for repositories whose content cannot be sent to those providers. AI can be disabled with `pull_requests.ai.enabled: false` while keeping deterministic checks. Free quotas, model availability, and rate limits are controlled by the providers, not PRØTOCOL; PRØTOCOL does not bypass limits or automatically select paid models.
- Heuristic secret and pattern scanners can have false positives and false negatives. Semgrep rules and OSV results depend on their upstream data.
- Live free AI inference was verified in GitHub Actions with repository provider secrets and a temporary manual workflow: OpenRouter review succeeded with `openrouter/free` and Groq review succeeded with `openai/gpt-oss-120b` on PR #5; NVIDIA review succeeded with `nvidia/nemotron-3.5-lightning-30b-a3b` on PR #6. AI label assignment, repository intelligence AI insights, Semgrep in CI, and the optional `pull_request_target` fork lane were not live-verified in that check. The provider flow is also covered by local fake OpenAI-compatible servers. No provider key was available during the v1.0.0 release check. See the README for details.

## Push analysis security model

Native push analysis follows the same least-privilege and untrusted-data principles as pull request review.

- **Least privilege:** push workflow jobs grant only `contents: read` and `checks: write`. The token never has `contents: write`, `pull-requests: write`, or `issues: write`.
- **No code execution:** the action never checks out the analyzed commit, never executes analyzed scripts, builds, tests, or dependencies, and never modifies analyzed files. It loads configuration from the pushed commit through the GitHub API and runs static scanners (secret scan, unsafe-pattern scan, Semgrep when installed, OSV dependency queries) on retrieved text.
- **Pre-write validation:** `.github/protocol.yml` is validated from the resulting commit before any check-run write; invalid configuration fails without creating or updating a check run.
- **Untrusted data to AI:** AI prompts wrap commit messages, diffs, file contents, and previous findings as untrusted repository data, keep only bounded diff/context excerpts, omit or mask sensitive paths, redact secrets, and never send the GitHub token. Free-only provider selection and advisory-only classification are reused unchanged; AI findings can never confirm a defect or fail a check.
- **No secret leakage:** tokens and configured secrets are redacted from logs, prompts, check output, and annotations. The check output reports file references and recommendations without echoing raw secret values.
- **No noisy comments:** push analysis writes only its commit check run; it does not post commit comments or modify pull requests or issues.
- **Fork PR restrictions preserved:** no `pull_request_target` workflow is added. Existing fork-PR review restrictions and the optional trusted-lane policy remain unchanged.
- **Bounded analysis:** commit count, changed files, retrieved content, annotations, and history size are bounded and validated. Exceeding a limit marks the analysis incomplete/neutral instead of silently truncating, and original base comparison failures after force pushes fall back to a parent range with an explicit incomplete reason.
- **Trusted state:** history markers are read only from `PRØTOCOL / Push Analysis` check runs at the before commit and are filtered by repository, branch, and analysis version; markers are compressed and size-bounded.
