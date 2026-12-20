## Native push analysis

PRØTOCOL can analyze pushes directly and report through the commit check run `PRØTOCOL / Push Analysis`. Push analysis is enabled by default only for `XiONDiGiTaL/EmblemWeave` branch `main`; other repositories must opt in through `push_analysis.repositories`.

Use [`templates/protocol-push.yml`](../templates/protocol-push.yml) as the workflow caller. It triggers on `push` to `main`, uses a separate concurrency group (`protocol-push-${{ github.ref }}`), and grants only `contents: read` and `checks: write`. It never checks out or executes the analyzed commit, scripts, builds, dependencies, or tests.

Configure the `push_analysis` block in `.github/protocol.yml`:

```yaml
push_analysis:
  enabled: true
  repositories: [XiONDiGiTaL/EmblemWeave]
  branches: [main]
  minimum_severity: low
  fail_check_on: high
  ai:
    enabled: true
  max_changed_files: 300
  max_retrieved_content: 2000000
  max_commit_range: 250
  duplicate_suppression: true
  check_annotation_limit: 50
  reanalysis: version_change
```

Push analysis reuses secret scanning, unsafe-pattern scanning, Semgrep, OSV dependency checks, finding fingerprints, reconciliation, and the free-only AI provider manager. It analyzes the complete push range (multi-commit, merges, initial pushes, force pushes, empty ranges, deletions, renames, binary files, 300-file compare pages, and limits) and reports `success`, `failure`, or `neutral` (incomplete or advisory-only). History and recurring/resolved/regression tracking are stored in a compressed marker inside the check run output keyed by repository, branch, commit SHA, and analysis version. Duplicate checks are suppressed; forced, version, or configured reanalysis updates the existing check run in place.

See [`docs/PUSH_ANALYSIS.md`](PUSH_ANALYSIS.md) for the full contract, configuration validation, history model, and security details. AI findings are advisory and unconfirmed, and no commit comments are created.
