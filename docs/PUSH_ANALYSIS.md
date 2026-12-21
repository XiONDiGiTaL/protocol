# Native Push Analysis

PRØTOCOL has a dedicated `push` analysis mode. It analyzes an eligible branch push through the GitHub API, runs the configured deterministic and advisory scanners, and reports one commit check run named `PRØTOCOL / Push Analysis`. It never checks out or executes analyzed code, scripts, dependencies, builds, or tests.

## Eligibility and routing

The action routes push analysis only when all of these are true:

- The GitHub event is `push` to a branch ref (`refs/heads/*`). Tag pushes, branch deletions, missing SHAs, and non-SHA results are skipped without writes.
- `push_analysis.enabled` and `general.enabled` are true.
- The repository is listed in `push_analysis.repositories`. The default is `XiONDiGiTaL/EmblemWeave` only; other repositories must opt in explicitly.
- The branch is listed in `push_analysis.branches`. The default is `main`.

Manual `workflow_dispatch` push analysis is rejected. Pull request review uses its separate trusted, API-only `pull_request_target` lane for all pull requests; no `pull_request_target` job is added for push analysis.

## Workflow installation

Copy [`templates/protocol-push.yml`](../templates/protocol-push.yml) to `.github/workflows/protocol-push.yml`, or use the push job in the combined [`templates/protocol.yml`](../templates/protocol.yml). Both templates use:

- `on.push.branches: [main]` (narrow it to the branches you intend to analyze);
- a separate `protocol-push-${{ github.ref }}` concurrency group and job permissions limited to `contents: read` and `checks: write`;
- no `actions/checkout` step and no repository scripts or builds;
- `mode: push` and optional free-provider AI secrets.

Pin the action to a commit SHA instead of `@v1` when immutable pins are required.

## Configuration

Add a top-level `push_analysis` block to `.github/protocol.yml`. The file is loaded from the resulting commit SHA of the push. Unknown keys and invalid values fail before any check write.

| Key | Default | Validation / behavior |
| --- | --- | --- |
| `enabled` | `true` | Boolean master switch. |
| `repositories` | `[XiONDiGiTaL/EmblemWeave]` | Non-empty `owner/name` entries; automatic opt-in list. |
| `branches` | `[main]` | Non-empty branch names; exact match. |
| `minimum_severity` | `low` | `critical`, `high`, `medium`, or `low`. |
| `fail_check_on` | `high` | Severity threshold for failing on open confirmed findings; also accepts `none`. |
| `ai.enabled` | `true` | Enables advisory AI analysis for push mode; the `push` AI operation must also be enabled. |
| `max_changed_files` | `300` | Maximum changed files analyzed; exceeding it marks the run incomplete. |
| `max_retrieved_content` | `2000000` | Maximum retrieved text characters; exceeding it marks the run incomplete. |
| `max_commit_range` | `250` | Maximum commits in one push range; a larger range aborts analysis with a neutral check. |
| `duplicate_suppression` | `true` | Suppresses repeated annotations for already-open findings. |
| `check_annotation_limit` | `50` | Maximum annotations attached to the push check run (`0`–`50`). |
| `reanalysis` | `version_change` | `version_change`, `never`, or `always`. |

`pull_requests.ai.operations.push` controls per-operation provider settings (timeout, retries, model override, enablement) for push AI analysis. Free-only AI rules are unchanged: AI findings are advisory and unconfirmed, and the GitHub token is never sent to a provider.

## Range collection and completeness

- Multi-commit pushes use the compare API with commit pagination.
- When compare returns the 300-file page, changed files are supplemented from per-commit diffs; every commit's file pages are consumed.
- Initial pushes (zero or missing `before`) walk first-parent history within `max_commit_range` and analyze the full resulting tree.
- Force pushes whose original base cannot be compared fall back to the resulting commit's parent range and mark the analysis incomplete.
- Empty ranges (`before == after`) create a successful complete check with zero files.
- Deleted files are reported but not content-scanned. Binary files and oversized or sensitive files are skipped with notes.
- Nothing is silently truncated: commit count, file count, content budget, compare truncation, retrieval failures, disabled-but-incomplete tools, and AI unavailability all produce `complete: false`, an incomplete-analysis section, and a `neutral` conclusion unless confirmed findings meet the failure threshold (then `failure`).

## Check contract

- Name: `PRØTOCOL / Push Analysis`.
- Conclusions: `success` (complete, no failing confirmed findings and no advisory-only open findings), `failure` (an open confirmed finding meets `fail_check_on`), or `neutral` (incomplete analysis or advisory-only open findings).
- External ID: first 32 hex characters of SHA-256 over `repository|branch|after|analysisVersion`, lowercase repository.
- Summary: range, repository and branch, commit count, files analyzed / total, severity counts, confirmed vs advisory counts, AI availability, completeness, conclusion, analysis version, history run number.
- Check text: deterministic vs advisory explanation, severity table, incomplete reasons, notes and limits, AI summary (advisory), open findings with file:line and recommendations, resolved findings, commits, changed files, tool statuses, and recommended actions.
- Annotations: only valid non-removed changed files and line numbers, ordered by severity then source/path/line, bounded by `check_annotation_limit`; AI findings use `notice` level and advisory titles. `duplicate_suppression` omits annotations for already-open recurring findings.
- No commit comments or issue/PR comments are created by push analysis.

## History, duplicates, and reanalysis

History is stored on GitHub in a compressed marker inside the push check run's output text:

`<!-- protocol:push:v1:<base64url-deflated-json> -->`

Each record is keyed by repository, branch, commit SHA, and analysis version (`push-analysis-v1`). The next push reads the history marker from check runs at its `before` SHA. Untouched-file findings are carried forward instead of being falsely resolved. Reconciliation tracks new, recurring/existing, resolved, and regression findings using the existing fingerprint logic.

- By default (`reanalysis: version_change`), an existing check run with the same external ID is not duplicated and the analysis is skipped.
- `force: true`, a changed `analysisVersion` external ID, or `reanalysis: always` updates the existing check run in place with PATCH instead of creating duplicate check runs.
- `reanalysis: never` suppresses an existing version of the push check run even when the external ID differs.
- Updating a check run does not duplicate annotations when the prior run already had annotations.
- Concurrency is controlled by the workflow concurrency group (`protocol-push-${ref}`) and by updating the existing check run keyed by external ID; no local state files are used.

## Security model

- The push job needs only `contents: read` and `checks: write`; it never receives `contents: write`, `pull-requests: write`, or `issues: write`.
- The action uses the GitHub API only. It never checks out the analyzed commit, runs analyzed scripts/builds/tests/dependencies, or modifies repository files.
- Configuration comes from the pushed commit; invalid configuration throws before any check run write.
- Secrets and tokens are redacted from logs, prompts, and posted text. Sensitive paths are omitted or masked in AI prompts. AI providers receive only bounded diff/context excerpts and never the GitHub token.
- Pull request review uses its separate trusted, API-only `pull_request_target` lane for all pull requests; push analysis does not use `pull_request_target` and never checks out or executes the pushed commit.

## Limitations

- Push checks are static analysis; a neutral check never means the push is clean.
- GitHub caps compare responses (300 files) and paginates commits; PRØTOCOL supplements and marks limits, but very large pushes can still be incomplete by design.
- AI provider quotas, model availability, and account policies remain provider-controlled.
- Semgrep runs only when the `semgrep` binary or `PROTOCOL_SEMGREP_BIN` is available in the job; otherwise it is reported as incomplete/neutral.
- History markers are bounded by GitHub check-run output size and keep up to 100 findings.
