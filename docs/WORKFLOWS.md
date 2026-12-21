# Workflow Installation and GitHub Event Policy

PRØTOCOL installs as GitHub Actions workflows. There is no hosted service or local installation for users.

## Recommended install (all pull requests)

Use [`templates/protocol.yml`](../templates/protocol.yml) for a single workflow, or the reusable callers:

- [`templates/protocol-review.yml`](../templates/protocol-review.yml)
- [`templates/protocol-issues.yml`](../templates/protocol-issues.yml)
- [`templates/protocol-intelligence.yml`](../templates/protocol-intelligence.yml)

These templates:

- subscribe the review job to `pull_request_target` (`opened`, `reopened`, `synchronize`, `ready_for_review`, `converted_to_draft`, `review_requested`), plus `push` to `main` (single workflow template), `issues.opened`, `schedule`, and `workflow_dispatch` as appropriate;
- never check out or execute pull request code;
- run `XiONDiGiTaL/protocol@v1` directly or through the reusable workflows in this repository;
- grant least-privilege job permissions;
- run the same review pipeline for every pull request whose base repository is the target repository, regardless of its head repository, fork owner, author, contributor association, or draft status.

Eligibility is based only on the pull request's destination (base repository). Hidden branch checks, head-repository guards, author allowlists, and contributor-association filters are intentionally not used. Draft pull requests are inspected and reported, but they are never approved. A new head commit triggers a fresh evaluation; stale in-flight analyses skip publication after revalidating the head SHA.

## GitHub Actions policy requirement for `pull_request_target`

> **GitHub platform change:** Starting December 2, 2026, GitHub blocks `pull_request_target` by default in all public repositories. Runs fail before any job starts with a `startup_failure` and no logs unless an applicable Actions event policy explicitly allows the event. See GitHub's changelog: <https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2/>.

For a public repository, a repository administrator must create a narrowly scoped Actions policy for **only** the review workflow file. For example, `.github/workflows/protocol-review.yml` (or `.github/workflows/protocol.yml` for the single-workflow install):

1. Go to **Settings → Actions → Policies** (or the organization equivalent).
2. Create a policy with enforcement **Active**.
3. Target the review workflow path, such as `.github/workflows/protocol-review.yml`.
4. Under restrict events, allow `pull_request_target`.
5. Save and check **Policy insights**.

Or create the policy through the REST API. The endpoint requires repository Administration write permission (the `gh` CLI logged in as an administrator works):

```bash
cat > protocol-policy.json <<'EOF'
{
  "name": "Allow pull_request_target for PRØTOCOL review",
  "enforcement": "active",
  "conditions": {
    "workflow_path": {
      "include": [".github/workflows/protocol-review.yml"],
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

If your policy combines several events for the same workflow file, list every event that file uses in `allowed_events`. Scope the policy to the single review workflow file so other workflows in the repository remain protected by the default block.

If your repository cannot use `pull_request_target`, maintainers can review any pull request manually through `workflow_dispatch`:

1. Open **Actions → PRØTOCOL Review (or PRØTOCOL Self Review) → Run workflow**.
2. Enter the pull request number as `pr_number`.
3. Optionally enable `force` to review the same commit again.

With a single `protocol.yml` workflow, run:

```bash
gh workflow run protocol.yml --repo OWNER/REPO \
  -f mode=review -f pr_number=123 -f force=false
```

Manual runs use the default-branch workflow, write token, and configured secrets, while the action still reads head content only through the GitHub API and never checks out or executes it.

**Security requirements for the review lane:**

- Run the action from the pinned tag `XiONDiGiTaL/protocol@v1` (or a commit SHA) and do not check out pull request code.
- Do not add `actions/checkout` for the PR head, do not run PR build/test scripts, and do not pass repository secrets to steps other than the action.
- PRØTOCOL loads `.github/protocol.yml` from the base commit and sends only bounded, redacted diff/context excerpts to AI providers. The GitHub token is never sent to AI providers.
- Treat workflow files, PRØTOCOL configuration, dependency manifests, and scripts changed by the PR as untrusted content. PRØTOCOL lists security-sensitive changes in the summary for human review.
- If you cannot meet these requirements, use manual `workflow_dispatch` reviews for fork pull requests.

The explicit [`templates/protocol-review-target.yml`](../templates/protocol-review-target.yml) caller is available when you want the Actions policy scoped to a dedicated filename. Do not copy it together with `templates/protocol-review.yml`; both subscribe to the same review events.

## Event behavior

| Event | Workflow | Behavior |
| --- | --- | --- |
| `pull_request_target` `opened`, `reopened`, `synchronize`, `ready_for_review`, `converted_to_draft`, `review_requested` | Review | Runs when the fetched pull request's base repository is the target repository, regardless of head repository, author, or draft state. Public repositories require the Actions event policy above. Unsupported actions (for example `closed`) are skipped by the action even if subscribed. |
| `push` to `main` | Push | Analyzes the pushed `before..after` range through the GitHub API and writes one `PRØTOCOL / Push Analysis` check run. Never checks out or executes the pushed commit. |
| `workflow_dispatch` | Review | Requires `pr_number`; optional `force` re-reviews the same commit. |
| `issues.opened` | Issues | Classifies only the newly opened issue. Editing, reopening, labeling, assigning, or closing never triggers classification. |
| `schedule`, `workflow_dispatch` | Intelligence | Generates the repository report. |

## Review outcomes and checks

PRØTOCOL reports one of four analysis outcomes:

- `passed` — all configured required checks ran and no finding met the failure threshold. A green check does not mean PRØTOCOL approved the pull request or that unexecuted repository tests passed.
- `failed` — at least one confirmed finding met `fail_check_on`; the check conclusion is `failure`.
- `blocked` — an environmental or permission limitation prevented required head content or analysis; the check conclusion is `neutral` and the summary explains what was blocked.
- `incomplete` — analysis limits, tool failures, or an unavailable enabled AI provider left analysis incomplete; the check conclusion is `neutral` and the summary explains what was not verified.

Draft pull requests use the same analysis and reporting but are marked as drafts, never receive `APPROVE`, and can be re-reviewed when their draft state changes. Review state records the draft flag so `converted_to_draft` and `ready_for_review` events can run a fresh evaluation while ordinary duplicate events remain suppressed. A new head SHA always triggers a fresh evaluation. PRØTOCOL re-fetches and validates the pull request before any write; if the head SHA or draft state changed during analysis, no stale results are published.

## AI provider secrets

The workflow templates pass optional free-provider secrets to the action through environment variables: `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, and `PROTOCOL_AI_API_KEY`, plus an optional `AI_API_KEY` input for the first provider. Add them as repository or organization secrets. PRØTOCOL never commits keys, never sends the GitHub token to AI providers, and uses free-only provider selection. Free quotas and model availability are controlled by the providers. Pull request code never receives these secrets; only the trusted pinned action process reads them for approved AI calls. See [PROVIDERS.md](PROVIDERS.md) for key setup, provider priority, free-model rules, and failure behavior.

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
- Third-party Actions in this repository's workflows and templates (`actions/checkout`, `actions/setup-node`, and `actions/upload-artifact`) are pinned to immutable commit SHAs.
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
- Push analysis does not use `pull_request_target`; it is triggered by pushes to the canonical repository.
- A successful or complete push check is not a replacement for normal CI tests; a neutral check means analysis was incomplete or advisory-only.

Push check annotations are attached directly to the check run (limited by `push_analysis.check_annotation_limit`); no PR or commit comments are posted. History is stored on GitHub in a compressed marker inside the check-run output text, keyed by repository, branch, commit SHA, and analysis version.
