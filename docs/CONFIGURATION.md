# Configuration

PRØTOCOL reads `.github/protocol.yml` from the repository. If the file does not exist, built-in defaults are used. If the file exists and is invalid, the action fails before doing any work. Unknown keys are rejected.

- For pull requests, configuration is loaded from the **base commit SHA** of the event (or of the PR for manual reviews), so a pull request cannot change the configuration under which it is reviewed.
- For issue classification and repository intelligence, configuration is loaded from the default branch head.
- Use the `config_path` action input to load a different repository-relative file. Paths must stay inside the repository.

## Full reference

```yaml
version: 1

general:
  enabled: true
  log_level: info            # debug | info | warn | error

pull_requests:
  enabled: true
  review:
    categories: [correctness, security, performance, maintainability, testing]
    minimum_severity: low            # critical | high | medium | low
    duplicate_suppression: true
    false_positive_fingerprints: []
    policy: comment                  # comment | approve_when_clean | request_changes
    request_changes_on: high         # critical | high | medium | low
    fail_check_on: high              # critical | high | medium | low | none
    max_inline_comments: 30          # 0..100
    max_context_files: 12            # 0..50
    context_char_budget: 60000       # 2000..400000
    secret_scan:
      enabled: true
    pattern_scan:
      enabled: true
    semgrep:
      enabled: true
      config: auto                   # Semgrep --config value
      timeout_ms: 120000             # 1000..600000
    dependency_scan:
      enabled: true
      endpoint: https://api.osv.dev/v1/querybatch
    include_existing_checks: true
  ai:
    enabled: true
    provider: openrouter             # openrouter | groq | custom
    model: auto                      # auto or explicit model ID
    allow_paid_models: false
    fallback: [groq]
    timeout_ms: 45000                # 1000..300000
    max_retries: 2                   # 0..5
    max_retry_delay_ms: 5000         # 0..60000
    structured_retries: 1            # 0..3
    min_confidence: 0.6              # 0..1
    max_output_tokens: 4000          # 256..32000
    # base_url: https://example.invalid/v1   # required for custom; optional override
    # api_key_env: PROTOCOL_AI_API_KEY       # env var for custom provider key

issues:
  enabled: true
  triggers: [opened]                 # only "opened" is accepted
  existing_issues:
    modify: false                    # must be false
    backfill: false                  # must be false
    reclassify: false                # must be false
  classification:
    minimum_confidence: 0.85         # 0..1
    medium_confidence: 0.6           # 0..1, must not exceed minimum_confidence
    allow_multiple_labels: true
    create_missing_labels: false
    post_comment: true
    max_labels: 3                    # 1..10
    max_issue_age_minutes: 1440      # 1..100000
    max_issue_chars: 12000           # 500..50000
  labels:
    crash:
      description: Application crashes or terminates unexpectedly
      broad: false
    launch-failure:
      description: Application or game fails to launch
      broad: false
    bug:
      description: Functional defect
      broad: true
    enhancement:
      description: Feature request
      broad: true
    ui:
      description: User interface issue
      broad: false
    security:
      description: Security vulnerability
      broad: true
    performance:
      description: Performance or responsiveness issue
      broad: true
    installation:
      description: Installation or setup problem
      broad: false
    compatibility:
      description: Compatibility issue
      broad: true
    configuration:
      description: Settings or configuration issue
      broad: true
    documentation:
      description: Documentation issue
      broad: true

repository_intelligence:
  enabled: true
  recurring_issue_detection: true
  recurring_review_detection: true
  publish_report: false
  lookback_days: 180                 # 1..3650
  max_issues: 200                    # 1..1000
  max_prs: 50                        # 1..500
  max_comment_lookups: 100           # 0..500
  min_similarity: 0.35               # 0..1

security:
  least_privilege: true              # must be true
  validate_inputs: true              # must be true
  protect_secrets: true              # must be true
```

All fields are optional; omitted fields use the defaults shown. The sample `.github/protocol.yml` contains a minimal documented set.

## `general`

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Global kill switch. When false, all modes skip cleanly. |
| `log_level` | `debug`/`info`/`warn`/`error` | `info` | Action log verbosity. Secrets are always redacted. |

## `pull_requests.review`

| Key | Meaning |
| --- | --- |
| `categories` | Review categories sent to AI and used to filter AI suggestions. Allowed: `correctness`, `security`, `performance`, `maintainability`, `testing`. Must be non-empty. |
| `minimum_severity` | Lowest severity reported in review comments (deterministic and AI). Default `low`. |
| `duplicate_suppression` | When true (default), findings already posted in a prior PRØTOCOL review body are not posted again as new inline comments. A new review summary is still posted for the new commit. |
| `false_positive_fingerprints` | List of 8-64 hex-character finding fingerprints (or unambiguous prefixes) to treat as known false positives. Known false positives are shown as suppressed in the summary, never trigger check failure or policy events, and do not count as open or newly introduced. Remove a fingerprint to make the finding visible again. |
| `policy` | `comment` (default) always submits a `COMMENT` review; `approve_when_clean` submits `APPROVE` when no findings remain open; `request_changes` submits `REQUEST_CHANGES` when an open finding from the current commit meets `request_changes_on`. GitHub may reject `APPROVE`/`REQUEST_CHANGES` (for example on own PRs or bots); PRØTOCOL then falls back to a `COMMENT` review and says so. |
| `request_changes_on` | Severity threshold for `request_changes` policy. Default `high`. |
| `fail_check_on` | Severity threshold for failing the `PRØTOCOL` check run. Default `high`. `none` keeps the check green while still posting findings. |
| `max_inline_comments` | Maximum inline comments per review. Default 30, maximum 100. |
| `max_context_files` | Maximum files retrieved as AI context in addition to changed files. Default 12. |
| `context_char_budget` | Character budget for context excerpts across changed files and retrieved files. Default 60000. |

### Static and deterministic checks

| Key | Default | Meaning |
| --- | --- | --- |
| `secret_scan.enabled` | `true` | Scans added lines for private keys, provider tokens, and likely secret assignments. Ignores obvious placeholders and test fixtures; skips test directories for generic assignment heuristics. |
| `pattern_scan.enabled` | `true` | Heuristic added-line checks for injection, unsafe deserialization, weak cryptography, path traversal, and similar patterns. |
| `semgrep.enabled` | `true` | Runs Semgrep when the `semgrep` executable is available. If missing, the check is reported as skipped; it is not a failure. |
| `semgrep.config` | `auto` | Value passed to `semgrep --config`. `auto` uses Semgrep's automatic rules. |
| `semgrep.timeout_ms` | `120000` | Semgrep timeout. |
| `dependency_scan.enabled` | `true` | Queries OSV for vulnerable packages in changed dependency manifests (npm, pip/requirements, Cargo, Go, Ruby, Composer, Maven/Gradle). Only package names, versions, and ecosystems are sent. |
| `dependency_scan.endpoint` | `https://api.osv.dev/v1/querybatch` | HTTPS endpoint; HTTP is allowed only for localhost. |
| `include_existing_checks` | `true` | Reads existing check runs on the PR head and includes their status in the summary. The action does not execute PR code or test scripts. |

## `pull_requests.ai`

See [PROVIDERS.md](PROVIDERS.md) for provider setup, free-model rules, and failure behavior.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Enables AI review and issue classification. |
| `provider` | `openrouter` | Primary provider: `openrouter`, `groq`, or `custom`. |
| `model` | `auto` | `auto` resolves a free model. OpenRouter accepts an explicit `:free` model ID, or a paid model only when `allow_paid_models: true`. Custom providers require an explicit model. |
| `allow_paid_models` | `false` | Must be explicitly set to `true` before a non-free OpenRouter model can be used. PRØTOCOL never silently selects a paid model. |
| `fallback` | `[groq]` | Ordered fallback providers. The primary provider is removed from this list automatically. |
| `timeout_ms` | `45000` | Per-request timeout. Model list requests are capped at 15 seconds. |
| `max_retries` | `2` | Retries per chat request for 429 (within the local wait cap), 5xx, timeout, and network errors. |
| `max_retry_delay_ms` | `5000` | Maximum Retry-After wait PRØTOCOL will honor. Longer provider waits are reported as rate limits and fallback is attempted. |
| `structured_retries` | `1` | Retries when a provider returns invalid JSON or schema violations. |
| `min_confidence` | `0.6` | AI findings and issue label suggestions below this confidence are dropped. |
| `max_output_tokens` | `4000` | Maximum completion tokens sent to the provider. |
| `base_url` | none | Optional override for the primary provider; required for `custom`. Must be HTTPS except localhost/127.0.0.1/::1. |
| `api_key_env` | `PROTOCOL_AI_API_KEY` for custom | Environment variable read for the custom provider key. Pattern: uppercase letters, digits, underscore; 3-64 characters. |

## `issues`

### Safety locks

- `triggers` accepts only `[opened]`.
- `existing_issues.modify`, `backfill`, and `reclassify` must all be `false`; any other value is a configuration error.
- `security.*` must all be `true`.

### Classification

| Key | Default | Meaning |
| --- | --- | --- |
| `minimum_confidence` | `0.85` | High-confidence threshold for label application. |
| `medium_confidence` | `0.6` | Medium-confidence threshold; only one unambiguous broad existing label can be applied in this band. Must not exceed `minimum_confidence`. |
| `allow_multiple_labels` | `true` | When false, only the highest-scoring high-confidence label is applied. |
| `create_missing_labels` | `false` | When true, configured labels that do not exist can be created at high confidence, with configured description and a deterministic color. When false, missing labels are reported and never created. |
| `post_comment` | `true` | Post a short classification comment when at least one label is applied. Works independently of label assignment. |
| `max_labels` | `3` | Maximum labels applied per issue (1-10). |
| `max_issue_age_minutes` | `1440` | Issues older than this are skipped. This prevents delayed events or manual runs from classifying old issues. |
| `max_issue_chars` | `12000` | Maximum issue text characters sent to classification. |

### Labels

`issues.labels` maps label names to optional `description` and `broad` settings. A label name must be 1-50 characters of letters, digits, space, `.`, `_`, `:`, or `-`. Supplying `issues.labels` replaces the default label map.

- Existing repository labels take priority; matching is case-insensitive and uses the repository's exact spelling.
- `broad: true` labels (default: `bug`, `enhancement`, `security`, `performance`, `documentation`, `configuration`, `compatibility`, `question`) are used for medium-confidence fallback and deprecated behind specific labels at equal-high scores.
- A configured label that does not exist in the repository is only created when `create_missing_labels: true` and it was selected at high confidence.
- Existing repository labels are eligible even when they are not listed in `issues.labels`. Suggestions that match neither an existing label nor a configured label are reported as missing and not applied.

## `repository_intelligence`

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Enables repository intelligence. |
| `recurring_issue_detection` | `true` | Groups classified issues by component and label to find potential recurring patterns. |
| `recurring_review_detection` | `true` | Groups repeated open findings from PR review history by file and category. |
| `publish_report` | `false` | When true, creates or updates one dedicated report issue. No existing issue is modified otherwise. |
| `lookback_days` | `180` | Only issues/PRs updated within this window are scanned. |
| `max_issues` | `200` | Maximum issues scanned. |
| `max_prs` | `50` | Maximum PRs scanned for review history. |
| `max_comment_lookups` | `100` | Maximum review-body comment lookups when scanning PR history. |
| `min_similarity` | `0.35` | Token-overlap threshold for potential issue relationships (0-1). |

## Changing configuration safely

1. Commit the configuration change to the default branch. PRs are reviewed under the base branch configuration.
2. Run the action in a test PR or via `workflow_dispatch` with `force: true` to check effects.
3. To suppress a specific known false positive, copy its fingerprint from the review summary and add it to `pull_requests.review.false_positive_fingerprints`.
