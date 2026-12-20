## Push analysis workflow

Use [`templates/protocol-push.yml`](../templates/protocol-push.yml) as a standalone workflow for native push analysis. It is intentionally separate from pull request workflows.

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
