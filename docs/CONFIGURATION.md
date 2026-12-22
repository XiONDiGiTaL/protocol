# Configuration

PRØTOCOL reads `.github/protocol.yml` from the repository. If the file does not exist, built-in defaults are used. If the file exists and is invalid, the action fails before doing any work. Unknown keys are rejected.

- For pull requests, configuration is loaded from the **base commit SHA** of the event (or of the PR for manual reviews), so a pull request cannot change the configuration under which it is reviewed.
- For issue classification, issue triage, and repository intelligence, configuration is loaded from the default branch head.
- Use the `config_path` action input to load a different repository-relative file. Paths must stay inside the repository.

## Full reference

```yaml
version: 1

general:
  enabled: true
  log_level: info            # debug | info | warn | error

# Trusted repository background included in AI review, push, classification, and triage prompts.
# Use it for architecture, platform parity, and component guidance. Maximum 12000 characters.
repository_guidance: ""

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
    provider: openrouter             # openrouter | groq | nvidia | custom (legacy primary selector)
    model: auto                      # auto | openrouter/free | explicit free model ID
    free_only: true                  # must be true; paid models are always blocked
    priority: [openrouter, groq, nvidia]  # ordered provider priority
    providers:
      openrouter:
        enabled: true
        model: openrouter/free       # free router, auto, or a verified free ID
      groq:
        enabled: true
        model: auto                  # auto or a known free-tier candidate
      nvidia:
        enabled: true
        model: auto                  # auto or a known free-endpoint candidate
      # custom:
      #   enabled: false
      #   model: optional-explicit-model
      #   base_url: https://example.invalid/v1
      #   api_key_env: PROTOCOL_AI_API_KEY
      #   free_confirmed: false      # true only for a trusted remote free endpoint
    fallback: [groq, nvidia]         # legacy fallback order when priority is omitted
    fallback_behavior: next_provider # next_provider | fail
    timeout_ms: 45000                # 1000..300000
    max_retries: 2                   # 0..5
    max_retry_delay_ms: 5000         # 0..60000
    structured_retries: 1            # 0..3
    min_confidence: 0.6              # 0..1
    max_output_tokens: 4000          # 256..32000
    max_context_chars: 60000         # 2000..400000
    max_concurrency: 2               # 1..10
    cache:
      enabled: true
      ttl_ms: 300000                 # 0..3600000
      max_entries: 50                # 1..500
    operations:
      review:
        enabled: true
        # model, timeout_ms, max_retries, max_retry_delay_ms,
        # structured_retries, max_output_tokens, max_context_chars
      issues:
        enabled: true
      triage:
        enabled: true
      push:
        enabled: true
      intelligence:
        enabled: true
    # Legacy fields kept for compatibility: allow_paid_models must be false.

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
  triage:
    enabled: true
    max_context_files: 12            # 1..40
    context_char_budget: 80000       # 4000..300000
    max_comments: 30                 # 0..100
    max_issue_chars: 20000           # 1000..60000
    max_related_items: 10            # 1..30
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

reactions:
  enabled: true
  pull_requests:
    enabled: true
    in_progress: eyes
    approved: white_check_mark
    denied: x
    warning: warning
    remove_previous: true
  issues:
    enabled: true
    in_progress: eyes
    classified: white_check_mark
    uncertain: warning
  review_decisions:
    mode: comment_only              # comment_only | approve_when_clean | request_changes
    approve_when_clean: false
    request_changes_on_high_severity: false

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

## `repository_guidance`

`repository_guidance` is an optional trusted string of up to 12000 characters, loaded from the repository configuration. PRØTOCOL includes it in AI review, push, issue classification, and issue triage prompts as project background. Use it to describe architecture, platform requirements, and component boundaries. For example, an EmblemWeave configuration can describe the Rust launcher, Windows and Linux parity, Linux AppImage packaging, recompilation, Trinity, NxModApi, native libraries, Linux code-mods, graphics and shaders, AMD GPU compatibility, Steam Deck considerations, and build differences. The value is trusted configuration, not repository content, and cannot override the system safety rules. Prompt output still treats all issue, diff, comment, and file content as untrusted data.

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
| `semgrep.enabled` | `true` | Runs Semgrep when the `semgrep` executable is available. The templates install pinned Semgrep (`1.190.0`) by default; set repository variable `PROTOCOL_INSTALL_SEMGREP` to `false` to skip that install. If Semgrep is enabled but the binary is missing, the tool status is `skipped` and PR review or push analysis is marked `incomplete` (neutral check). If Semgrep runs but cannot fetch rules or exits with an error, the status is `failed`, the report includes bounded stderr diagnostics, and analysis is marked `incomplete`. Set this key to `false` if the check is intentionally disabled, or provide `PROTOCOL_SEMGREP_BIN`. |
| `semgrep.config` | `auto` | Value passed to `semgrep --config`. `auto` maps to the explicit `p/default` ruleset because Semgrep's `--config auto` refuses to run when metrics are disabled; PRØTOCOL always runs Semgrep with `--metrics=off`. Set another registry pack such as `p/rust` or a local rule path when needed. |
| `semgrep.timeout_ms` | `120000` | Semgrep timeout. |
| `dependency_scan.enabled` | `true` | Queries OSV for vulnerable packages in changed dependency manifests (npm, pip/requirements, Cargo, Go, Ruby, Composer, Maven/Gradle). Only package names, versions, and ecosystems are sent. |
| `dependency_scan.endpoint` | `https://api.osv.dev/v1/querybatch` | HTTPS endpoint; HTTP is allowed only for localhost. |
| `include_existing_checks` | `true` | Reads existing check runs on the PR head and includes their status in the summary. The action does not execute PR code or test scripts. |

Semgrep is enabled by default. Review and push templates install pinned Semgrep (`1.190.0`) by default; set repository variable `PROTOCOL_INSTALL_SEMGREP` to `false` to skip the install. Skipping it while `semgrep.enabled` is `true` makes incomplete analyses rather than silently passing; disable Semgrep here or provide `PROTOCOL_SEMGREP_BIN`. See [Semgrep installation and trade-off](WORKFLOWS.md#semgrep-installation-and-trade-off).

## `pull_requests.ai`

The AI provider manager configuration is shared by all AI-assisted operations: pull request review (including inline finding explanations), issue classification, read-only issue triage, push analysis, and repository intelligence insights. Deterministic checks never depend on it. See [PROVIDERS.md](PROVIDERS.md) for provider setup, free-model rules, quotas, and failure behavior.

### Free-only enforcement

Free-only inference is mandatory:

- `free_only` must be `true`; setting it to `false` is a configuration error.
- `allow_paid_models: true` is rejected for backward compatibility with older configurations. `allow_paid_models: false` is accepted.
- OpenRouter accepts `openrouter/free`, `model: auto` (zero-price or `:free` models only), and explicit `:free` or verified zero-price model IDs. Paid models are blocked.
- Groq `model: auto` selects only known free-tier candidates. Explicit Groq models must be in PRØTOCOL's known free-tier list and available on the account; unverified models fail closed.
- NVIDIA `model: auto` selects only known free-endpoint candidates from NVIDIA's `/models` list. Explicit NVIDIA models must be in PRØTOCOL's known free-endpoint list and available; unverified or unavailable models fail closed.
- Custom endpoints require an explicit model. Localhost endpoints are allowed; remote endpoints require `providers.custom.free_confirmed: true`. Unconfirmed remote endpoints fail closed.

### Shared settings

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for AI review, issue classification, and repository intelligence insights. Each operation also has its own `enabled` flag. |
| `provider` | `openrouter` | Legacy primary provider selector (`openrouter`, `groq`, `nvidia`, or `custom`). Used with `fallback` when `priority` is not set. |
| `model` | `auto` | Default primary model for the first provider unless `providers.<name>.model` or an operation model overrides it. OpenRouter supports `openrouter/free`, `auto`, and free IDs; NVIDIA supports `auto` and known free-endpoint IDs; custom providers require an explicit model. |
| `free_only` | `true` | Must be `true`. Paid models and unverified models are blocked. |
| `allow_paid_models` | `false` | Legacy key. Only `false` is accepted; `true` is a configuration error. |
| `priority` | `[openrouter, groq]` | Ordered free provider priority (`openrouter`, `groq`, `nvidia`, `custom`). When omitted, PRØTOCOL uses `[provider, ...fallback]`. The first enabled provider is tried first. |
| `fallback` | `[groq]` | Legacy fallback provider list used to derive priority when `priority` is omitted. |
| `fallback_behavior` | `next_provider` | `next_provider` tries the next eligible provider after a provider failure. `fail` stops after the first failed provider. |
| `providers` | `{}` | Provider-specific settings keyed by `openrouter`, `groq`, `nvidia`, or `custom`. Each accepts `enabled`, `model`, `base_url`, `api_key_env`, and `free_confirmed`. |
| `timeout_ms` | `45000` | Per-request timeout. Model list requests are capped at 15 seconds. |
| `max_retries` | `2` | Bounded retries per chat request for 429 (within the local wait cap), 5xx, timeout, and network errors. |
| `max_retry_delay_ms` | `5000` | Maximum Retry-After wait and exponential-backoff cap. A longer Retry-After is reported as `rate_limited` and fallback is attempted. |
| `structured_retries` | `1` | Retries when a provider returns invalid JSON or schema violations. |
| `min_confidence` | `0.6` | AI findings below this confidence are dropped. |
| `max_output_tokens` | `4000` | Maximum completion tokens sent to the provider. |
| `max_context_chars` | `60000` | Hard cap on the user/context prompt sent to a provider. Review context budgets still apply first. |
| `max_concurrency` | `2` | Maximum in-flight provider HTTP requests for this run (1-10). |
| `cache.enabled` | `true` | Reuse validated results for identical requests in the same workflow run. |
| `cache.ttl_ms` | `300000` | Cache lifetime in milliseconds. `0` disables effective caching. |
| `cache.max_entries` | `50` | Maximum cached validated results. |
| `base_url` | none | Optional base URL override for the primary provider; required for `custom`. Must be HTTPS except localhost/127.0.0.1/::1. |
| `api_key_env` | `PROTOCOL_AI_API_KEY` for custom | Environment variable read for the custom provider key. Pattern: uppercase letters, digits, underscore; 3-64 characters. |

### Per-operation settings

`pull_requests.ai.operations` configures `review`, `issues`, and `intelligence` independently. Omitted operations inherit the shared settings and are enabled by default. Each operation accepts `enabled`, `model`, `timeout_ms`, `max_retries`, `max_retry_delay_ms`, `structured_retries`, `max_output_tokens`, and `max_context_chars`. An operation `model` overrides the primary provider model for that operation only. Disabling an operation leaves deterministic review, issue safety behavior, and deterministic repository intelligence working.

### Provider health, caching, and concurrency

- Provider failures are tracked in memory for the current workflow run. Later calls skip a provider that already failed in that run and report `not_attempted` with the earlier failure.
- Identical requests within the same run can reuse a validated cached result when caching is enabled.
- HTTP calls share the `max_concurrency` limit; retries and fallbacks remain bounded by `max_retries`, `structured_retries`, and `max_retry_delay_ms`.

### Custom endpoints

- A remote custom endpoint requires `pull_requests.ai.providers.custom.free_confirmed: true` in addition to an explicit model and HTTPS `base_url`. Set this only for an endpoint you know provides free inference; PRØTOCOL cannot verify a third-party endpoint's pricing.
- Localhost endpoints (`localhost`, `127.0.0.1`, `::1`) are allowed with HTTP for local testing.
- The custom endpoint must implement OpenAI-compatible `POST {base_url}/chat/completions`.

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

### Triage

Issue triage is a read-only investigation workflow exposed through the action `triage` mode. It runs on newly opened issues in a dedicated workflow job and on manual `workflow_dispatch` runs with `issue_number`. It never closes, relabels, edits, or comments on an issue. The existing-issue safety locks above remain enforced.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Enables read-only triage mode. Disabling it leaves classification and all deterministic behavior unchanged. |
| `max_context_files` | `12` | Maximum repository files retrieved for issue context, ranked by path and keyword relevance. |
| `context_char_budget` | `80000` | Character budget for retrieved file content. |
| `max_comments` | `30` | Maximum issue comments sent to triage. When exceeded, early context and the latest comments are kept. |
| `max_issue_chars` | `20000` | Maximum issue body characters sent to triage. |
| `max_related_items` | `10` | Maximum related issues and pull requests included from repository history. |

Triage runs the seven stages: intake, classification, repository investigation, AI evaluation, verification, outcome selection, and reporting. The AI operation uses `pull_requests.ai.operations.triage` and requires validated evidence on every hypothesis and solution. PRØTOCOL independently checks cited files against the repository tree, validates line bounds against retrieved content, verifies issue, pull request, and commit references, and downgrades unsupported duplicate, already-resolved, or confirmed-bug outcomes. Reports and step summaries label AI reasoning as unverified and state that no tests, builds, or reproduction commands were executed. Supported outcomes are `confirmed_actionable_bug`, `confirmed_regression`, `valid_feature_request`, `needs_additional_information`, `duplicate`, `already_resolved`, `cannot_reproduce`, `invalid_or_unsupported`, and `requires_maintainer_decision`.

### Labels

`issues.labels` maps label names to optional `description` and `broad` settings. A label name must be 1-50 characters of letters, digits, space, `.`, `_`, `:`, or `-`. Supplying `issues.labels` replaces the default label map.

- Existing repository labels take priority; matching is case-insensitive and uses the repository's exact spelling.
- `broad: true` labels (default: `bug`, `enhancement`, `security`, `performance`, `documentation`, `configuration`, `compatibility`, `question`) are used for medium-confidence fallback and deprecated behind specific labels at equal-high scores.
- A configured label that does not exist in the repository is only created when `create_missing_labels: true` and it was selected at high confidence.
- Existing repository labels are eligible even when they are not listed in `issues.labels`. Suggestions that match neither an existing label nor a configured label are reported as missing and not applied.

## `reactions`

Reactions are visual status indicators. They do not replace the detailed review, inline findings, check run, or native GitHub review decision.

### Reaction conventions and GitHub support

GitHub's Reactions API supports only `+1`, `-1`, `laugh`, `confused`, `heart`, `hooray`, `rocket`, and `eyes`. It has no native checkmark, X, warning, or magnifying-glass reaction. PRØTOCOL accepts both GitHub reaction contents and the semantic aliases below in configuration. Invalid values fail validation before any write. An alias resolves to the closest supported GitHub reaction, and its exact emoji is shown in the PR summary comment title.

| Convention | Config alias | Native GitHub content | Summary badge |
| --- | --- | --- | --- |
| ✅ Approved / successful | `white_check_mark` | `rocket` | ✅ |
| ❌ Denied / changes required | `x` | `confused` | ❌ |
| ⚠️ Warning / attention required | `warning` | `confused` | ⚠️ |
| 👀 Review in progress | `eyes` | `eyes` | 👀 |
| 🚀 Successfully completed | `rocket` | `rocket` | 🚀 |
| 🔍 Analysis underway | `mag` | `eyes` | 🔍 |

If you use the literal `-1` content, quote it in YAML as `'-1'`, because unquoted `-1` is parsed as a number. Do not use `+1` or `-1` as substitutes for the checkmark/X conventions; the defaults use `white_check_mark` and `x`.

### Pull request reactions

- At review start, PRØTOCOL creates or reuses one summary comment marked with `<!-- protocol:pr-summary:v1 -->` and applies the `in_progress` reaction to it.
- Clean reviews (zero open findings) use `approved` and say that no actionable issues were identified without claiming the code is bug-free.
- Findings requiring changes (open critical/high severity) use `denied` and include a severity table and a link to the detailed review and inline findings.
- Warning-only reviews (only medium/low open findings) use `warning` and distinguish warnings from blocking defects.
- When `remove_previous: true`, the final reaction replaces PRØTOCOL's own earlier in-progress/status reactions on the summary comment. Only reactions authored by PRØTOCOL's authenticated identity or bot identity are removed; reactions from human users are never modified.
- On a new commit, the same summary comment is updated and the reaction is refreshed. Repeated execution is idempotent: existing matching reactions are not duplicated, and the same commit is skipped unless `force` is used.
- Reaction and summary-comment failures are logged and do not prevent the review, inline comments, or check run from completing. The review summary comment requires `issues: write` in the review workflow.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for PR and issue reactions. When false, no reaction API calls are made. |
| `pull_requests.enabled` | `true` | Independent toggle for pull request summary comments and reactions. |
| `pull_requests.in_progress` | `eyes` | Reaction applied when analysis starts. |
| `pull_requests.approved` | `white_check_mark` | Reaction setting for a clean review. |
| `pull_requests.denied` | `x` | Reaction setting for changes required. |
| `pull_requests.warning` | `warning` | Reaction setting for warning-only reviews. |
| `pull_requests.remove_previous` | `true` | Remove PRØTOCOL's own previous status reactions before applying the final reaction. |

### Issue reactions

Issue reactions apply only to newly opened issues and are independent of PR reactions.

- `in_progress` is applied when analysis starts.
- `classified` is applied when classification succeeds.
- `uncertain` is applied when classification is unavailable or uncertain. PRØTOCOL never uses a negative vote or ❌ to reject a user's bug report.
- Existing issue reactions are never modified, and PRØTOCOL does not backfill reactions on existing issues. Reactions authored by humans are never removed.
- Reaction failures do not block label classification or the classification comment.

| Key | Default | Meaning |
| --- | --- | --- |
| `issues.enabled` | `true` | Independent toggle for issue reactions. |
| `issues.in_progress` | `eyes` | Reaction applied when issue analysis starts. |
| `issues.classified` | `white_check_mark` | Reaction setting when classification succeeds. |
| `issues.uncertain` | `warning` | Reaction setting when classification is uncertain or unavailable. |

### Review decisions

Native GitHub review decisions are separate from reactions. PRØTOCOL can submit `COMMENT`, `APPROVE`, or `REQUEST_CHANGES` according to policy. The default is comment-only and does not approve or request changes unless you explicitly enable a policy.

| Key | Default | Meaning |
| --- | --- | --- |
| `review_decisions.mode` | `comment_only` | `comment_only` submits `COMMENT`; `approve_when_clean` submits `APPROVE` when no findings remain open; `request_changes` submits `REQUEST_CHANGES` when an open current-commit finding meets `pull_requests.review.request_changes_on`. |
| `review_decisions.approve_when_clean` | `false` | When true, enables approval when the review is clean. |
| `review_decisions.request_changes_on_high_severity` | `false` | When true, enables `REQUEST_CHANGES` for open critical/high-severity findings. |

The legacy `pull_requests.review.policy` remains supported, and explicit new review-decision settings combine with it. PRØTOCOL never approves its own pull requests (including when the PR author matches its authenticated login or bot identity), and it does not issue a duplicate `APPROVE` or `REQUEST_CHANGES` review for the same commit when an existing trusted decision is present; that review falls back to `COMMENT`. If GitHub rejects `APPROVE` or `REQUEST_CHANGES`, PRØTOCOL falls back to `COMMENT`.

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
