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
