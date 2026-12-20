## Push analysis configuration

Native push analysis is configured under the top-level `push_analysis` key in `.github/protocol.yml`. The file is loaded from the resulting pushed commit SHA and validated before any GitHub writes.

```yaml
push_analysis:
  enabled: true
  repositories:
    - XiONDiGiTaL/EmblemWeave
  branches:
    - main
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

| Key | Default | Validation and behavior |
| --- | --- | --- |
| `push_analysis.enabled` | `true` | Boolean. Turns push analysis on or off. |
| `push_analysis.repositories` | `[XiONDiGiTaL/EmblemWeave]` | Non-empty list of `owner/name` entries. Only listed repositories run automatically. |
| `push_analysis.branches` | `[main]` | Non-empty list of branch names matched exactly. |
| `push_analysis.minimum_severity` | `low` | `critical`, `high`, `medium`, or `low`. Lower-severity findings are omitted. |
| `push_analysis.fail_check_on` | `high` | `critical`, `high`, `medium`, `low`, or `none`. The check fails only when an open confirmed (deterministic) finding meets this threshold. |
| `push_analysis.ai.enabled` | `true` | Boolean. AI findings stay advisory and never cause `failure`. The `pull_requests.ai.operations.push` operation must also be enabled. |
| `push_analysis.max_changed_files` | `300` | Integer `1`–`1000`. Exceeding it analyzes only the first N files and marks the check incomplete/neutral. |
| `push_analysis.max_retrieved_content` | `2000000` | Integer `1000`–`5000000`. Exceeding it stops content retrieval and marks the check incomplete/neutral. |
| `push_analysis.max_commit_range` | `250` | Integer `1`–`1000`. A push range over the limit aborts analysis with a neutral check. |
| `push_analysis.duplicate_suppression` | `true` | Boolean. Omits annotations for already-open recurring findings. |
| `push_analysis.check_annotation_limit` | `50` | Integer `0`–`50`. Caps annotations on the push check run. |
| `push_analysis.reanalysis` | `version_change` | `version_change`, `never`, or `always`. Controls duplicate/reanalysis behavior for an existing check run. |

Per-operation push AI settings (`timeout_ms`, retries, model overrides, enablement) live under `pull_requests.ai.operations.push`; free-only provider rules, secret redaction, and advisory classification are unchanged. Invalid keys or values fail with a `push_analysis.<key>` path before any check-run write. Existing configuration keys remain backwards compatible.
