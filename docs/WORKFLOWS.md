# Workflow Installation and GitHub Event Policy

PRØTOCOL installs as GitHub Actions workflows. There is no hosted service or local installation for users.

## Recommended install (all pull requests)

Use [`templates/protocol.yml`](../templates/protocol.yml) for a single workflow with review, classification, read-only triage, intelligence, and push jobs, or the reusable callers:

- [`templates/protocol-review.yml`](../templates/protocol-review.yml)
- [`templates/protocol-issues.yml`](../templates/protocol-issues.yml)
- [`templates/protocol-intelligence.yml`](../templates/protocol-intelligence.yml)

The single workflow template includes a read-only triage job with `workflow_dispatch` inputs `mode: triage`, `issue_number`, and optional `ai_provider` and `ai_model` overrides. These templates:

- subscribe the review job to `pull_request_target` (`opened`, `reopened`, `synchronize`, `ready_for_review`, `converted_to_draft`, `review_requested`), plus `push` to `main` (single workflow template), `issues.opened`, `schedule`, and `workflow_dispatch` as appropriate;
- never check out or execute pull request code;
- install pinned Semgrep (`1.190.0`) in review and push jobs by default (opt out with repository variable `PROTOCOL_INSTALL_SEMGREP=false`);
- run `XiONDiGiTaL/protocol@v1` directly or through the reusable workflows in this repository;
- grant least-privilege job permissions;
- run the same review pipeline for every pull request whose base repository is the target repository, regardless of its head repository, fork owner, author, contributor association, or draft status.

Eligibility is based only on the pull request's destination (base repository). Hidden branch checks, head-repository guards, author allowlists, and contributor-association filters are intentionally not used. Draft pull requests are inspected and reported, but they are never approved. A new head commit triggers a fresh evaluation; stale in-flight analyses skip publication after revalidating the head SHA.

## Semgrep installation and trade-off

The review and push templates (`templates/protocol.yml`, `templates/protocol-push.yml`, and the reusable `.github/workflows/review.yml` used by `templates/protocol-review.yml` and `templates/protocol-review-target.yml`) include an optional pinned Semgrep install step. The step runs `pipx install --force "semgrep==1.190.0"` in a user-owned pipx directory, adds the binary directory to `GITHUB_PATH`, and checks the installed version. It runs before the PRØTOCOL GitHub App token step and receives no repository secrets, checkout, or PR content.

**Switch:** Set repository variable `PROTOCOL_INSTALL_SEMGREP` to `false` (Settings → Secrets and variables → Actions → Variables) to skip the install in the single-workflow and push templates and in the separate review callers. Unset or any other value keeps the install enabled. Direct callers of the reusable review workflow can also set `install_semgrep: false`; the separate templates map `install_semgrep: ${{ vars.PROTOCOL_INSTALL_SEMGREP != 'false' }}`.

**Trade-off and requirements:**
- Hosted `ubuntu-latest` runners include `pipx`; self-hosted runners must provide Python, `pipx`, and network access to PyPI, or skip the step and provide their own binary.
- Each review or push job spends extra time downloading and installing Semgrep. The install fails the job if PyPI is unreachable or installation fails.
- The Semgrep version is pinned to `1.190.0` for stable results, but pipx resolves transitive Python dependencies at install time and does not verify hashes. Update the pin in the templates deliberately.
- If Semgrep is enabled in `.github/protocol.yml` (default) and the install is skipped or the binary is missing, PRØTOCOL reports the Semgrep status as `skipped` and marks the review or push analysis `incomplete` (neutral check). To skip Semgrep without an incomplete result, set `pull_requests.review.semgrep.enabled: false`; otherwise provide the binary with your own install and set `PROTOCOL_SEMGREP_BIN`.
- The install step downloads only the pinned Semgrep package. It does not check out or execute pull request, commit, or repository code, and no secret values are passed to it.

**Troubleshooting:** If a review or push check reports Semgrep `skipped` because it is not installed, confirm `PROTOCOL_INSTALL_SEMGREP` is not `false`, inspect the **Install Semgrep (optional)** step, and verify `pipx` is available on the runner. Self-hosted runners can skip the step and set `PROTOCOL_SEMGREP_BIN`.

## GitHub App identity (protocol-reviews[bot])

PRØTOCOL can authenticate as its own GitHub App instead of the workflow's default `GITHUB_TOKEN`. GitHub Actions remains the execution environment. The App only provides a short-lived installation token for GitHub API calls, so reviews, review comments, issue comments, labels, reactions, and check runs appear under the App's bot account (`protocol-reviews[bot]`) instead of `github-actions[bot]`. The App is named `PRØTOCOL Reviews` with the slug `protocol-reviews`; GitHub reserves the name `PRØTOCOL` for the `@protocol` account.

The App is optional for existing installations. If `PROTOCOL_APP_ID` and `PROTOCOL_APP_PRIVATE_KEY` are both configured, workflows mint an installation token with the official `actions/create-github-app-token` action. If either secret is missing, token creation is skipped and the action uses `github.token`, preserving existing behavior. No webhooks, callback URLs, OAuth user tokens, or permanent personal access tokens are required. PRØTOCOL never commits code, so Git commit author metadata is unchanged; only GitHub API attribution changes.

### App permissions

Grant only these repository permissions when registering the App:

| Permission | Access | Why PRØTOCOL needs it |
| --- | --- | --- |
| Metadata | Read-only | Required for repository identity and basic API calls. GitHub grants this automatically. |
| Contents | Read-only | Reads `.github/protocol.yml`, commit/compare data, changed files, trees, and PR head content through the API. No write access is needed. |
| Pull requests | Read and write | Creates reviews and inline review comments, and reads pull request metadata. |
| Issues | Read and write | Creates/updates PR summary comments and classification comments, applies labels, and manages reactions. GitHub handles pull request comments and reactions through the issues API. |
| Checks | Read and write | Creates PR review and push analysis check runs and reads existing check runs. |

Do not grant commit statuses (PRØTOCOL uses check runs, not commit statuses), contents write, administration, organization management, workflows, actions, or unrelated permissions. All other permissions should remain "No access".

### Create and install the App (App owner)

1. In GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App**. Use the name `PRØTOCOL Reviews` (not `PRØTOCOL`, which GitHub reserves for the `@protocol` account; the resulting slug is `protocol-reviews` and the bot handle is `protocol-reviews[bot]`), description "An automated pull request review and repository quality assurance bot.", homepage `https://github.com/XiONDiGiTaL/protocol`, webhook **inactive**, and installation scope **Only on this account** (private/unlisted). Select only the permissions in the table above; leave webhook events empty.
2. Create the App. On the App settings page under **Display information**, upload the square blue Ø mark from [`assets/protocol-mark.png`](../assets/protocol-mark.png) as the App logo (GitHub accepts PNG, JPG, or GIF under 1 MB; 200×200 is recommended).
3. Record the numeric **App ID** from the App's general settings.
4. Install the App only on the repositories that need it (initially `XiONDiGiTaL/protocol`; add another repository only when that repository opts in, such as a repository using push analysis). Do not select all repositories.
5. Under **Private keys**, generate a private key and download the PEM file. Treat it as a password. Store it directly in GitHub Actions secrets and delete local copies when finished.
6. Add repository or organization secrets under **Settings → Secrets and variables → Actions**:
   - `PROTOCOL_APP_ID`: the numeric App ID.
   - `PROTOCOL_APP_PRIVATE_KEY`: the full PEM private key, including the `-----BEGIN ... PRIVATE KEY-----` and `-----END ... PRIVATE KEY-----` lines.

Never commit the private key, App client secret, installation tokens, or authentication files. The private key is passed only to the pinned `actions/create-github-app-token` step in each job; it is not passed to the PRØTOCOL action or to AI providers.

### Configure callers and secrets

- `.github/workflows/review.yml`, `.github/workflows/issues.yml`, and `.github/workflows/intelligence.yml` declare `PROTOCOL_APP_ID` and `PROTOCOL_APP_PRIVATE_KEY` as optional reusable-workflow secrets.
- The repository's own caller workflows use `secrets: inherit`, so repository secrets are forwarded automatically.
- Separate reusable callers (`templates/protocol-review.yml`, `templates/protocol-issues.yml`, and `templates/protocol-intelligence.yml`) also use `secrets: inherit`. If you replace `secrets: inherit` with an explicit mapping, map both App secrets as well as the AI provider secrets you use.
- The single-workflow template (`templates/protocol.yml`) and standalone push template (`templates/protocol-push.yml`) read repository secrets directly.

If the App secrets are configured at organization level, confirm that the repository can access them and that the App is installed on that repository.

### Authentication flow

1. Each job sets `PROTOCOL_APP_CONFIGURED` from whether both App secrets are non-empty. Secrets cannot be referenced directly in GitHub Actions `if` conditions, so only this boolean is placed in job-level `env`; the private key stays inside the token step's inputs.
2. When configured, `actions/create-github-app-token` (pinned to v3.5.0) signs a short-lived App JWT with `PROTOCOL_APP_ID` and `PROTOCOL_APP_PRIVATE_KEY`, exchanges it for an installation access token scoped to the current repository, and requests only the permissions needed by that job:

| Job | Installation token permissions |
| --- | --- |
| Review | `metadata: read`, `contents: read`, `pull-requests: write`, `issues: write`, `checks: write` |
| Issues | `metadata: read`, `contents: read`, `issues: write` |
| Intelligence | `metadata: read`, `contents: read`, `pull-requests: read`, `issues: write` |
| Push | `metadata: read`, `contents: read`, `checks: write` |

3. The action receives the installation token through the `github_token` input: `${{ steps.protocol-app.outputs.token || github.token }}`. If token creation was skipped, the expression falls back to `github.token`.
4. The token action masks the installation token and revokes it in its post step when the job ends. Installation tokens expire after one hour.
5. The action uses the token only for GitHub API calls. It never sends the token to AI providers, passes the application token to Semgrep, or exposes the private key to the action process. Workflows still never check out or execute pull request code. The only shell step in the jobs is the optional pinned Semgrep install, which runs before token creation and receives no secret values.

The `permissions:` blocks in workflow jobs remain required: they constrain `github.token` for the fallback path and keep repository actions least-privilege. The App installation token is separately constrained by the `permission-*` inputs above and by the App's own granted permissions.

### Verify App attribution

After adding the secrets, run a manual review or open a controlled test pull request. In the run log, confirm that **Create PRØTOCOL GitHub App token** ran rather than being skipped. Then confirm that the review, summary comment, reactions, and check run are authored by the App's bot account (`protocol-reviews[bot]`) instead of `github-actions[bot]`.

PRØTOCOL does not create commits. Changing the API token does not change Git commit author or committer metadata; no commit-authorship setting is needed for the current feature set.

### Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| **Create PRØTOCOL GitHub App token** is skipped and items still appear as `github-actions[bot]` | One or both App secrets are missing at repository/organization level, the secret name is misspelled, or an explicit reusable-workflow caller does not forward them | Add or correct `PROTOCOL_APP_ID` and `PROTOCOL_APP_PRIVATE_KEY`; keep `secrets: inherit` or map both secrets explicitly. |
| Token step fails with `Bad credentials`, `A JSON web token could not be parsed`, or a PEM error | Private key is truncated, has literal `\n` text, includes the wrong key, or does not match `PROTOCOL_APP_ID` | Regenerate the private key in the App settings, replace the `PROTOCOL_APP_PRIVATE_KEY` secret with the complete PEM, and confirm the numeric App ID. |
| API calls fail with HTTP 403 `Resource not accessible by integration` | App is not installed on this repository, the installation does not include it, the App lacks a permission, or an installation permission update has not been approved | Check **Settings → Applications → Installed GitHub Apps → PRØTOCOL Reviews → Configure** and confirm the repository is selected and all required permissions are granted. Approve pending permission updates after changing the App. |
| Token creation succeeds but some operations fail with 403 | Token was downscoped too narrowly for that job, or a workflow copy requests a permission the installation does not have | Use the workflow/template from this repository; confirm the App has all permissions in the table above. The token step fails closed rather than silently widening scope. |
| App token has access to only the current repository | `actions/create-github-app-token` scopes the token to the current repository by default | This is intentional. Install the App only on repositories that need it. For pull requests from forks, inaccessible fork head content is reconstructed from the diff or reported as blocked; the App installation is not expanded automatically. |
| Review/check history markers are not recognized after switching identities | History markers are trusted only from the authenticated identity, `protocol-reviews[bot]` (App ID `6325744`), or legacy `github-actions[bot]`; other bot accounts are rejected | Confirm the workflow uses the App token and the App's bot user has type `Bot`. Existing `github-actions[bot]` review history and `github-actions` push check runs remain readable after switching identities; check runs from other apps are ignored. |
| Job fails because installation token expired | Very long manual or scheduled job exceeded the one-hour installation token lifetime | Keep analysis within configured bounds; a fresh job mints a fresh token. |

### Credential hygiene

- Store `PROTOCOL_APP_PRIVATE_KEY` only in GitHub Actions secrets (or an organization secret restricted to selected repositories). Never commit it or paste it into workflow YAML, `.github/protocol.yml`, issues, or pull requests.
- Pass the private key only to `actions/create-github-app-token`, never to `run` steps, build scripts, or the PRØTOCOL action.
- Rotate by generating a new private key in the App settings, updating `PROTOCOL_APP_PRIVATE_KEY`, confirming a successful run, then deleting the old key. Delete any downloaded PEM file after adding the secret.
- Prefer installing the App on selected repositories only. Do not grant organization management, administration, workflows, or contents write permissions.
- If a key leaks, delete it from the App immediately, replace the secret, and review recent App activity.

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
- The only shell step allowed in the review job is the template's optional pinned Semgrep install (`Install Semgrep (optional)`), which runs before token creation and receives no secrets. Do not add other `run` steps, do not add `actions/checkout` for the PR head, do not run PR build/test scripts, and do not pass repository secrets to steps other than the pinned token action and the PRØTOCOL action.
- PRØTOCOL loads `.github/protocol.yml` from the base commit and sends only bounded, redacted diff/context excerpts to AI providers. The GitHub token is never sent to AI providers.
- Treat workflow files, PRØTOCOL configuration, dependency manifests, and scripts changed by the PR as untrusted content. PRØTOCOL lists security-sensitive changes in the summary for human review.
- If you cannot meet these requirements, use manual `workflow_dispatch` reviews for fork pull requests.

The explicit [`templates/protocol-review-target.yml`](../templates/protocol-review-target.yml) caller is available when you want the Actions policy scoped to a dedicated filename. Do not copy it together with `templates/protocol-review.yml`; both subscribe to the same review events.

## Event behavior

| Event | Workflow | Behavior |
| --- | --- | --- |
| `pull_request_target` `opened`, `reopened`, `synchronize`, `ready_for_review`, `converted_to_draft`, `review_requested` | Review | Runs when the fetched pull request's base repository is the target repository, regardless of head repository, author, or draft state. Public repositories require the Actions event policy above. Unsupported actions (for example `closed`) are skipped by the action even if subscribed. |
| `push` to `main` | Push | Analyzes the pushed `before..after` range through the GitHub API and writes one `PRØTOCOL / Push Analysis` check run. Never checks out or executes the pushed commit. |
| `workflow_dispatch` | Review | Requires `pr_number`; optional `force` re-reviews the same commit. Optional `ai_provider` and `ai_model` inputs can override the primary provider and model for a manual run when the workflow exposes them. |
| `issues.opened` | Issues | Classifies only the newly opened issue. Editing, reopening, labeling, assigning, or closing never triggers classification. |
| `issues.opened`, `workflow_dispatch` | Triage | Read-only issue investigation. Manual triage requires `issue_number`. It writes a report and step summary, never modifies the issue, and uses only read permissions. |
| `schedule`, `workflow_dispatch` | Intelligence | Generates the repository report. Provider secrets can be passed so AI insights run when available; deterministic sections still run without them. |

## Review outcomes and checks

PRØTOCOL reports one of four analysis outcomes:

- `passed` — all configured required checks ran and no finding met the failure threshold. A green check does not mean PRØTOCOL approved the pull request or that unexecuted repository tests passed.
- `failed` — at least one confirmed finding met `fail_check_on`; the check conclusion is `failure`.
- `blocked` — an environmental or permission limitation prevented required head content or analysis; the check conclusion is `neutral` and the summary explains what was blocked.
- `incomplete` - analysis limits, tool failures (such as enabled Semgrep when the binary is missing), an unavailable enabled AI provider, or a pull request with no changed files left analysis incomplete; the check conclusion is `neutral` and the summary explains what was not verified.

Draft pull requests use the same analysis and reporting but are marked as drafts, never receive `APPROVE`, and can be re-reviewed when their draft state changes. Review state records the draft flag so `converted_to_draft` and `ready_for_review` events can run a fresh evaluation while ordinary duplicate events remain suppressed. A new head SHA always triggers a fresh evaluation. PRØTOCOL re-fetches and validates the pull request before any write; if the head SHA or draft state changed during analysis, no stale results are published.

## AI provider secrets

The workflow templates pass optional free-provider secrets to the action through environment variables: `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, and `PROTOCOL_AI_API_KEY`, plus an optional `AI_API_KEY` input for the first provider. Add them as repository or organization secrets. PRØTOCOL never commits keys, never sends the GitHub token to AI providers, and uses free-only provider selection. Free quotas and model availability are controlled by the providers. Pull request code never receives these secrets; only the trusted pinned action process reads them for approved AI calls. For NVIDIA NIM, set `NVIDIA_API_KEY` and configure `provider: nvidia` plus a verified Free Endpoint model in `.github/protocol.yml`; see [PROVIDERS.md](PROVIDERS.md) for model choices, endpoint configuration, and free-only rules.

A dedicated read-only triage job needs only `contents: read`, `issues: read`, and `pull-requests: read` permissions. It should receive the same provider environment variables as other AI jobs and upload `.protocol-state/triage-report.md` as an artifact. Because triage never writes to issues, it does not need `issues: write` and cannot close, relabel, edit, or comment on an issue. Manual triage runs use `gh workflow run protocol.yml --ref <branch> -f mode=triage -f issue_number=<number>`. The single workflow template and the EmblemWeave workflow expose these inputs.

GitHub App secrets (`PROTOCOL_APP_ID` and `PROTOCOL_APP_PRIVATE_KEY`) are separate from AI provider secrets. The private key is used only by the token step, never by the AI provider manager.

## Permissions

The templates grant two separate least-privilege layers: workflow job permissions for `github.token` (used for the fallback path and workflow metadata), and optionally the GitHub App installation token permissions requested by the token step.

| Job | `github.token` permissions | App installation token permissions (when configured) |
| --- | --- | --- |
| Review | `contents: read`, `pull-requests: write`, `issues: write`, `checks: write` | `metadata: read`, `contents: read`, `pull-requests: write`, `issues: write`, `checks: write` |
| Issues | `contents: read`, `issues: write` | `metadata: read`, `contents: read`, `issues: write` |
| Intelligence | `contents: read`, `pull-requests: read`, `issues: write` (remove `issues: write` when `publish_report: false`) | `metadata: read`, `contents: read`, `pull-requests: read`, `issues: write` |
| Push | `contents: read`, `checks: write` | `metadata: read`, `contents: read`, `checks: write` |

`issues: write` lets the review job create or update its persistent PR summary comment and manage PRØTOCOL's own reactions on that comment and on newly opened issues. `checks: write` also allows reading existing check runs, which PRØTOCOL uses for the review summary. Neither token receives `contents: write`, so the action cannot push code. Removing `issues: write` from the review job disables summary comments and PR reactions, but reaction failures are non-blocking. Commit statuses, administration, organization, and workflow permissions are not requested.

## Action references

- `XiONDiGiTaL/protocol@v1` follows the latest 1.x release. Pin a full commit SHA instead if your organization requires immutable action pins.
- Reusable workflows are referenced as `XiONDiGiTaL/protocol/.github/workflows/<name>.yml@v1`.
- Third-party Actions in this repository's workflows and templates (`actions/checkout`, `actions/setup-node`, `actions/upload-artifact`, and `actions/create-github-app-token`) are pinned to immutable commit SHAs. `actions/create-github-app-token` is pinned to `acaece7d8da19e4b5d04e168913c70a76932682e` (v3.5.0).
- The action targets the `node24` runtime; GitHub-hosted `ubuntu-latest` runners provide it.
- The templates pin Semgrep to `1.190.0` in their optional install steps; update the pin deliberately.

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
- The push job has only `contents: read` and `checks: write`; it cannot push code, comment on commits, or modify pull requests/issues. When the GitHub App identity is configured, the push token is further limited to `metadata: read`, `contents: read`, and `checks: write`.
- There is no `actions/checkout` step. The action reads commits, diffs, contents, and check runs through the GitHub API and writes one check run named `PRØTOCOL / Push Analysis`. The optional pinned Semgrep install is the only shell step; it receives no secret values and runs before the App token step.
- A dedicated `protocol-push-${{ github.ref }}` concurrency group serializes pushes on the same ref without cancelling in-progress analysis; duplicate check runs are suppressed by external ID and in-place PATCH updates.
- Push analysis does not use `pull_request_target`; it is triggered by pushes to the canonical repository.
- A successful or complete push check is not a replacement for normal CI tests; a neutral check means analysis was incomplete or advisory-only.

Push check annotations are attached directly to the check run (limited by `push_analysis.check_annotation_limit`); no PR or commit comments are posted. History is stored on GitHub in a compressed marker inside the check-run output text, keyed by repository, branch, commit SHA, and analysis version.
