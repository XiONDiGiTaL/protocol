## Push analysis architecture

Native push analysis is implemented as a parallel pipeline to pull request review so existing review behavior stays intact.

### Modules

| Module | Responsibility |
| --- | --- |
| `src/action.ts` | Parses push events (`refs/heads/*`, valid resulting SHA, deletion/tag guards), loads `.github/protocol.yml` from the resulting SHA, routes `mode: push`, writes push outputs and step summary, and rejects manual push dispatch. |
| `src/push.ts` | Orchestrates eligibility guards, range collection, content retrieval and limits, deterministic scanners, AI push analysis, reconciliation/history merge, annotation building, duplicate/reanalysis handling, and check creation/update. |
| `src/github.ts` | API additions: paginated compare commits, commit summary/details with file pagination, paginated check-run listing, check-run update (PATCH), and check-run creation with annotations/external ID. |
| `src/push-report.ts` | Push check formatting, summary/text contract, external ID hashing, trusted annotation builder, compressed history encode/parse, and prior-state lookup from check runs. |
| `src/ai/push.ts` | Push AI prompt with untrusted-data boundaries, bounded diff excerpts, free-only `AIProviderManager` operation `push`, output validation, and advisory classification. |
| `src/config.ts` | Validated `push_analysis` defaults/settings and `pull_requests.ai.operations.push`. |
| `src/types.ts` | Push/check/compare types, classification fields, annotations, and `PushAnalysisState`. |

### Range and completeness

- Compare API pagination collects all commits and supplements the 300-file compare page with per-commit diffs (paginated).
- Initial pushes walk first-parent history within `max_commit_range` and enumerate the full resulting tree.
- Force pushes with an uncomparable original base fall back to the resulting commit's parent range and mark the run incomplete.
- Empty ranges (`before == after`) produce a complete successful check with zero files.
- Deleted files are reported without content scans; binary files, missing content, retrieval failures, file/content limits, compare truncation, disabled/failed tools, and AI unavailability all feed `complete` and `incompleteReasons`. A neutral conclusion is used for incomplete or advisory-only runs; confirmed findings meeting `fail_check_on` yield failure.

### History and concurrency

Each push check output contains a compressed marker `<!-- protocol:push:v1:... -->` holding `PushAnalysisState` keyed by repository, branch, commit SHA, and `push-analysis-v1`. The next push reads the marker from check runs at its `before` SHA, carries forward findings for untouched files, and reconciles changed-file findings with existing fingerprint logic to classify new, recurring/existing, resolved, and regression findings. Incomplete ranges suppress resolution. Existing check runs with the same external ID are skipped by default; forced/version/always reanalysis PATCHes the existing check run rather than creating duplicates, and prior annotations are not duplicated. Workflow concurrency is handled by `protocol-push-${{ github.ref }}`.
