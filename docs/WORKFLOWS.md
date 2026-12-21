# Workflow Installation and GitHub Event Policy

PRØTOCOL installs as GitHub Actions workflows. There is no hosted service or local installation for users.

## Recommended install (same-repository PRs and maintainer reviews)

Use [`templates/protocol.yml`](../templates/protocol.yml) for a single workflow, or the three reusable callers:

- [`templates/protocol-review.yml`](../templates/protocol-review.yml)
- [`templates/protocol-issues.yml`](../templates/protocol-issues.yml)
- [`templates/protocol-intelligence.yml`](../templates/protocol-intelligence.yml)

These templates:

- subscribe to `pull_request` (`opened`, `reopened`, `synchronize`, `ready_for_review`), `push` to `main` (single workflow template), `issues.opened`, `schedule`, and `workflow_dispatch` as appropriate;
- never check out or execute repository code;
- run `XiONDiGiTaL/protocol@v1` directly or through the reusable workflows in this repository;
- grant least-privilege job permissions;
- run automatic PR reviews for branches in the same repository and accept manual `workflow_dispatch` reviews with a `pr_number` input.

Automatic reviews on `pull_request` from forks are skipped by the template guard because GitHub gives fork PR workflows a read-only `GITHUB_TOKEN` and no secrets. Maintainers can still review a fork PR manually:

1. Open **Actions → PRØTOCOL Review (or PRØTOCOL Self Review) → Run workflow**.
2. Enter the fork PR number as `pr_number`.
3. Optionally enable `force` to review the same commit again.

The manual run uses the default branch workflow with the repository's write token and configured secrets, while the action still reads only data through the GitHub API and never checks out the fork's code. With a single `protocol.yml` workflow, run:

```bash
gh workflow run protocol.yml --repo OWNER/REPO \
  -f mode=review -f pr_number=123 -f force=false
```

## Optional automatic reviews for fork PRs

If a public repository needs automatic PRØTOCOL reviews (with write access and AI secrets) on PRs from forks, copy [`templates/protocol-review-target.yml`](../templates/protocol-review-target.yml).

> **GitHub platform change:** Starting December 2, 2026, GitHub blocks `pull_request_target` by default in all public repositories. Runs fail before any job starts with a `startup_failure` and no logs unless an applicable Actions event policy explicitly allows the event. See GitHub's changelog: <https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2/>.

To allow the optional trusted fork lane, a repository administrator must create a narrowly scoped Actions policy for **only** `.github/workflows/protocol-review-target.yml`:

1. Go to **Settings → Actions → Policies** (or the organization equivalent).
2. Create a policy with enforcement **Active**.
3. Target workflow path `.github/workflows/protocol-review-target.yml`.
4. Under restrict events, allow `pull_request_target`.
5. Save and check **Policy insights**.

Or create the policy through the REST API. The endpoint requires repository Administration write permission (the `gh` CLI logged in as an administrator works):

```bash
cat > protocol-policy.json <<'EOF'
{
  "name": "Allow pull_request_target for PRØTOCOL trusted fork lane",
  "enforcement": "active",
  "conditions": {
    "workflow_path": {
      "include": [".github/workflows/protocol-review-target.yml"],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": { "allowed_events": ["pull_request_target"] }
    }
  ]
}
EOF

gh api -X POST repos/OWNER/REPO/actions/policies \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2026-03-10" \
  --input protocol-policy.json
```

If your policy combines several events for the same workflow file, list every event that file uses in `allowed_events`. Scope the policy to the single workflow file so other workflows in the repository remain protected by the default block.

**Security requirements for the fork lane:**

- The workflow must run the action from the pinned tag `XiONDiGiTaL/protocol@v1` (or a commit SHA) and must not check out pull request code.
- Do not add `actions/checkout` for the PR head, do not run PR build/test scripts, and do not pass repository secrets to steps other than the action.
- PRØTOCOL loads `.github/protocol.yml` from the base commit and sends only bounded diff/context excerpts to AI providers. The GitHub token is never sent to AI providers.
- If you cannot meet these requirements, keep the default block and use manual `workflow_dispatch` reviews for fork PRs.

## Event behavior

| Event | Workflow | Behavior |
| --- | --- | --- |
| `pull_request` `opened`, `reopened`, `synchronize`, `ready_for_review` | Review | Runs for same-repository branches via the template guard. Unsupported actions (for example `closed`) are skipped by the action even if subscribed. |
| `pull_request_target` `opened`, `reopened`, `synchronize`, `ready_for_review` | Optional trusted fork lane | Runs for fork and same-repository PRs only when an Actions event policy allows the event for that workflow file. |
| `push` to `main` | Push | Analyzes the pushed `before..after` range through the GitHub API and writes one `PRØTOCOL / Push Analysis` check run. Never checks out or executes the pushed commit. |
| `workflow_dispatch` | Review | Requires `pr_number`; optional `force` re-reviews the same commit. |
| `issues.opened` | Issues | Classifies only the newly opened issue. Editing, reopening, labeling, assigning, or closing never triggers classification. |
| `schedule`, `workflow_dispatch` | Intelligence | Generates the repository report. |

## AI provider secrets

The workflow templates pass optional free-provider secrets to the action through environment variables: `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, and `PROTOCOL_AI_API_KEY`, plus an optional `AI_API_KEY` input for the first provider. Add them as repository or organization secrets. PRØTOCOL never commits keys, never sends the GitHub token to AI providers, and uses free-only provider selection. Free quotas and model availability are controlled by the providers. Fork runs do not receive these secrets. See [PROVIDERS.md](PROVIDERS.md) for key setup, provider priority, free-model rules, and failure behavior.

## Permissions

| Job | Permissions |
| --- | --- |
| Review | `contents: read`, `pull-requests: write`, `issues: write`, `checks: write` |
| Issues | `contents: read`, `issues: write` |
| Intelligence | `contents: read`, `pull-requests: read`, `issues: write` (remove `issues: write` when `publish_report: false`) |
| Push | `contents: read`, `checks: write` |

`issues: write` lets the review job create or update its persistent PR summary comment and manage PRØTOCOL's own reactions on that comment and on newly opened issues. `checks: write` also allows reading existing check runs, which PRØTOCOL uses for the review summary. The token never gets `contents: write`, so the action cannot push code. Removing `issues: write` from the review job disables summary comments and PR reactions, but reaction failures are non-blocking.

## Action references

- `XiONDiGiTaL/protocol@v1` follows the latest 1.x release. Pin a full commit SHA instead if your organization requires immutable action pins.
- Reusable workflows are referenced as `XiONDiGiTaL/protocol/.github/workflows/<name>.yml@v1`.
- The action targets the `node24` runtime; GitHub-hosted `ubuntu-latest` runners provide it.

## Push analysis workflow

Use [`templates/protocol.yml`](../templates/protocol.yml) for the combined single workflow, which includes a `push` job, or [`templates/protocol-push.yml`](../templates/protocol-push.yml) as a standalone push workflow when push analysis needs separate permissions or concurrency.

```yaml
name: PRØTOCOL Push Analysis
on:
  push:
    branches: [main]
permissions: {}
concurrency:
  group: protocol-push-${{ github.ref }}
  cancel-in-progress: false
jobs:
  push:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      checks: write
    steps:
      - name: PRØTOCOL push analysis
        uses: XiONDiGiTaL/protocol@v1
        with:
          github_token: ${{ github.token }}
          ai_api_key: ${{ secrets.AI_API_KEY }}
          mode: push
        env:
          OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
          GROQ_API_KEY: ${{ secrets.GROQ_API_KEY }}
          NVIDIA_API_KEY: ${{ secrets.NVIDIA_API_KEY }}
          PROTOCOL_AI_API_KEY: ${{ secrets.PROTOCOL_AI_API_KEY }}
```

Key properties:

- Automatic runs are scoped by `push_analysis.repositories` (default `XiONDiGiTaL/EmblemWeave`) and `push_analysis.branches` (default `main`). Tag pushes, branch deletions, non-branch refs, and manual `workflow_dispatch` push requests are skipped.
- The push job has only `contents: read` and `checks: write`; it cannot push code, comment on commits, or modify pull requests/issues.
- There is no `actions/checkout` step. The action reads commits, diffs, contents, and check runs through the GitHub API and writes one check run named `PRØTOCOL / Push Analysis`.
- A dedicated `protocol-push-${{ github.ref }}` concurrency group serializes pushes on the same ref without cancelling in-progress analysis; duplicate check runs are suppressed by external ID and in-place PATCH updates.
- Existing `pull_request`, `pull_request_target` fork restrictions, issue, and intelligence workflows are unchanged. Push analysis does not use `pull_request_target`.
- A successful or complete push check is not a replacement for normal CI tests; a neutral check means analysis was incomplete or advisory-only.

Push check annotations are attached directly to the check run (limited by `push_analysis.check_annotation_limit`); no PR or commit comments are posted. History is stored on GitHub in a compressed marker inside the check-run output text, keyed by repository, branch, commit SHA, and analysis version.

## Troubleshooting and diagnostics

Use the workflow run event, jobs, and logs before changing configuration:

```bash
# List recent pull-request or push runs and their conclusions.
gh run list --repo OWNER/REPO --workflow protocol.yml --event pull_request
gh run list --repo OWNER/REPO --workflow protocol.yml --event push
# Inspect jobs, steps, and logs for a run.
gh run view RUN_ID --repo OWNER/REPO --log
# Read the push check run and its output on a commit.
gh api repos/OWNER/REPO/commits/COMMIT_SHA/check-runs
```

Diagnose the common cases:

- **No workflow run exists for a pull request:** the trigger types or paths do not match, the pull request has a merge conflict (GitHub cannot create the `pull_request` merge ref for conflicting PRs), or the pull request is from a fork that needs maintainer approval. A fork PR can also be skipped intentionally by the `review` job guard; use the manual `workflow_dispatch` review command above.
- **The run is `action_required` or has no jobs:** GitHub is waiting for maintainer approval for a fork pull-request workflow. Approve the workflow if other CI should run, or skip it and use the manual review command; review a fork pull request before merging it. Do not switch to `pull_request_target` unless the repository has an explicit narrow Actions event policy and the workflow meets the security requirements above.
- **Review or check run is skipped:** inspect the job log and `gh run view --log`. A commit already reviewed is skipped unless `force` is used; pull requests with `head.repo.full_name != github.repository` are skipped by the automatic guard. For issues, only `issues.opened` is classified.
- **HTTP 403 or `checks: write` error:** grant the documented job permission and confirm repository Actions settings allow the workflow token to write checks, pull requests, or issues. The action reports the failing API method and path without logging tokens.
- **Push analysis is missing or neutral:** confirm the push targets a branch, the repository is listed in `push_analysis.repositories`, the branch is listed in `push_analysis.branches`, and the pushed commit contains a valid `.github/protocol.yml`. A neutral conclusion can mean incomplete analysis, missing optional tools, or advisory-only AI findings; the check-run output lists the incomplete reasons. Explicit push reanalysis uses the action's `force: true` input in a push-triggered caller, or `reanalysis: always` in configuration. Manual `workflow_dispatch` push requests are skipped because a dispatch event has no `before`/`after` commit range; re-run the push workflow run or add `force: true` to a custom push caller when a new run is needed.
- **Invalid configuration:** the action fails before writes with the configuration key path, such as `push_analysis.max_changed_files` or `pull_requests.ai.enabled`.
