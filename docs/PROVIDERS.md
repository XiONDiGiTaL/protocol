# Free AI Providers

PRØTOCOL performs AI-assisted review, issue classification, issue triage, and repository intelligence only through its central free AI provider manager. It runs entirely inside GitHub Actions. There is no VPS, persistent service, credit system, local model requirement, or GitHub Models dependency.

AI is optional for PR review and repository intelligence, and required for issue classification. Deterministic checks, labels safety guards, review posting, history, and check runs continue when no key is configured, a provider is down, or a rate limit is reached.

## Supported providers

| Provider | Default base URL | Key environment variable | Free model behavior |
| --- | --- | --- | --- |
| `openrouter` | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | `openrouter/free` uses the free model router directly. `auto` lists `/models` and keeps only zero-price or `:free` models. Explicit `:free` IDs are accepted. Explicit other IDs are verified as free or blocked. |
| `groq` | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` | `auto` lists `/models` and selects the first available known free-tier candidate. Explicit models must be in the known free-tier candidate list and be available. |
| `nvidia` | `https://integrate.api.nvidia.com/v1` | `NVIDIA_API_KEY` | `auto` lists `/models` and selects the first available known free-endpoint candidate. Explicit models must be in the known free-endpoint list and be available. |
| `custom` | `pull_requests.ai.base_url` (required) | `pull_requests.ai.providers.custom.api_key_env` or `api_key_env`, default `PROTOCOL_AI_API_KEY` | No auto selection. Requires an explicit model. Remote endpoints require `free_confirmed: true`. |

Default provider order is OpenRouter first, then Groq. You can configure `priority` explicitly and give each provider its own model and settings. Add `nvidia` to use NVIDIA's free endpoints as a primary or fallback provider:

```yaml
pull_requests:
  ai:
    enabled: true
    free_only: true
    priority: [openrouter, groq, nvidia]
    providers:
      openrouter:
        enabled: true
        model: openrouter/free
      groq:
        enabled: true
        model: auto
      nvidia:
        enabled: true
        model: auto
```

The first enabled provider is primary. `fallback` remains supported for older configurations: when `priority` is omitted, PRØTOCOL uses `[provider, ...fallback]`. `fallback_behavior: next_provider` (default) tries the next eligible provider after a failure; `fallback_behavior: fail` stops after the first failed provider.

### NVIDIA NIM model selection

NVIDIA NIM uses the official OpenAI-compatible endpoint `https://integrate.api.nvidia.com/v1/chat/completions` with `Authorization: Bearer $NVIDIA_API_KEY`. `/models` in this API lists models available to the account, but it does not expose pricing or a free-endpoint marker. PRØTOCOL therefore verifies every model against its known Free Endpoint allowlist in addition to `/models`. Appearing in `/models` does not make a model free.

Verified Free Endpoint candidates in the current allowlist, in default `auto` order:

1. `nvidia/nemotron-3.5-lightning-30b-a3b`: 1M token context, Reasoning Supported, Structured Output Supported, Free Endpoint Available. This is the default reasoning model. Reasoning tokens count against `max_output_tokens` and are spent before the final JSON answer. Live probes show that the reasoning budget varies with prompt size: a 37k-character repository prompt completed at `max_output_tokens: 16000` after 4431 reasoning tokens, but the same cap was exhausted by 16000 reasoning tokens with an empty final completion on a full multi-file review prompt. Use `max_output_tokens: 32000` (the configuration maximum) and `timeout_ms: 300000` for full repository analysis with this model. For faster, lower-variance PR review, override only the review operation with `poolside/laguna-xs-2.1`. PRØTOCOL reports an empty completion at the token limit as an invalid response with a clear token-limit message rather than a successful analysis.
2. `poolside/laguna-xs-2.1`: 262K token context, coding model, Free Endpoint Available. A live probe with a 37k-character prompt completed in about 50 seconds with 0 reasoning tokens and valid JSON. NVIDIA's catalog marks Structured Output as not supported, but the JSON prompt works and PRØTOCOL retries without `response_format` if a provider rejects JSON mode. It is a faster, lower-variance choice for PR review; configure it globally or as an `operations.review.model` override.
3. `minimaxai/minimax-m3.1-flash`, `z-ai/glm-5.3-flash`, and `moonshotai/kimi-k3.1-pro`: additional entries that NVIDIA's catalog lists as Free Endpoints and that remain in the allowlist for explicit use. In our live probes these models did not complete within 170 seconds, so they are not live-verified responsive and are not recommended for automatic selection. `auto` checks the live-verified responsive models first; requests to slower candidates are still bounded by `timeout_ms` and fail transparently.
4. `nvidia/nemotron-3.5-super-vl-120b-a12b`, `nvidia/nemotron-3-ultra-550b-a55b`, `nvidia/nemotron-3.5-bolt-e4b`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, and `stepfun-ai/step-5-preview`: additional catalog-listed free-endpoint entries. Availability, structured output support, and latency vary; test them with `/models` and a real request before selecting one.

`qwen/qwen4-35b-a3b` is intentionally not in the free allowlist. It appears in some accounts' `/models` responses, but NVIDIA's catalog marks it as a Partner Endpoint only, not a Free Endpoint. Free-only mode blocks it with `paid_model_blocked` instead of treating account availability as free access.

Select a model in repository configuration without source changes:

```yaml
pull_requests:
  ai:
    enabled: true
    free_only: true
    provider: nvidia
    model: nvidia/nemotron-3.5-lightning-30b-a3b
    priority: [nvidia]
    fallback: []
    fallback_behavior: fail
    timeout_ms: 300000
    max_output_tokens: 32000
    max_context_chars: 90000
    providers:
      nvidia:
        enabled: true
        model: nvidia/nemotron-3.5-lightning-30b-a3b
    operations:
      review:
        enabled: true
        model: poolside/laguna-xs-2.1   # fast, low-variance PR review override
      triage:
        enabled: true
      issues:
        enabled: true
      push:
        enabled: true
      intelligence:
        enabled: true
```

Use `providers.nvidia.model` to set the provider default, `pull_requests.ai.model` to set the primary model, or `operations.<operation>.model` to override one operation. Use `providers.nvidia.base_url` or `base_url` to point at another OpenAI-compatible NVIDIA NIM endpoint. Use `providers.nvidia.api_key_env` for a different secret name. Manual `workflow_dispatch` runs can pass the action inputs `ai_provider` and `ai_model` when the workflow exposes them.

## Get free API keys

Free provider quotas and model availability are controlled by the providers, not by PRØTOCOL.

### OpenRouter

1. Create an account at [openrouter.ai](https://openrouter.ai/).
2. Create a key at [openrouter.ai/keys](https://openrouter.ai/keys).
3. Use free models and the free router. Do not add credits or enable paid usage for PRØTOCOL.
4. Free model availability and daily request limits are set by OpenRouter. See the [free model router documentation](https://openrouter.ai/docs/guides/routing/routers/free-router) and the [OpenRouter FAQ](https://openrouter.ai/docs/faq).

### Groq

1. Create an account at [console.groq.com](https://console.groq.com/).
2. Create a key at [console.groq.com/keys](https://console.groq.com/keys).
3. Use a model on Groq's free tier. Free-tier eligibility and limits depend on your Groq account and can change.
4. See the [Groq documentation](https://console.groq.com/docs) for current rate limits and model availability.

### NVIDIA

1. Sign in at [build.nvidia.com](https://build.nvidia.com/).
2. Open the [models catalog](https://build.nvidia.com/models) and choose a model marked **Free Endpoint**.
3. Click **Generate API Key** or **Get API Key**, then copy the key. The same key authenticates calls to `https://integrate.api.nvidia.com/v1`.
4. NVIDIA's free tier is for prototyping and evaluation, with rate limits (up to about 40 requests per minute for most models) and no per-token billing for free endpoints. See NVIDIA's FAQ and the [NVIDIA Technology Access Terms of Use](https://developer.nvidia.com/legal/terms) for current limits, data handling, and permitted use.

Never commit keys. Never put keys directly in workflow YAML or `.github/protocol.yml`.

## Add keys to GitHub Actions secrets

Use repository or organization secrets:

1. Open the repository on GitHub.
2. Go to **Settings → Secrets and variables → Actions → New repository secret**.
3. Add `OPENROUTER_API_KEY`, `GROQ_API_KEY`, and/or `NVIDIA_API_KEY` with a free provider key.
4. For organization secrets, define them under the organization's **Settings → Secrets and variables → Actions** and grant repository access.
5. The templates already pass these secrets to the action:

```yaml
- uses: XiONDiGiTaL/protocol@v1
  with:
    github_token: ${{ github.token }}
    mode: review
    ai_api_key: ${{ secrets.AI_API_KEY }}   # applies to the first provider only
  env:
    OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    GROQ_API_KEY: ${{ secrets.GROQ_API_KEY }}
    NVIDIA_API_KEY: ${{ secrets.NVIDIA_API_KEY }}
    PROTOCOL_AI_API_KEY: ${{ secrets.PROTOCOL_AI_API_KEY }}
```

Key resolution for each provider:

1. The provider-specific environment variable (`OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, or the configured `api_key_env`).
2. For the first provider only, the action's `ai_api_key` input when its environment variable is unset.

Fallback providers never borrow another provider's key. Give each provider its own secret if you want it to run.

The trusted API-only pull_request_target review lane lets the pinned PRØTOCOL action read optional provider secrets for all eligible pull requests, including forks, while untrusted pull request code is never checked out or executed and never receives secrets. Public repositories need the documented narrowly scoped Actions event policy. Maintainers can also review any pull request manually with workflow_dispatch. See [WORKFLOWS.md](WORKFLOWS.md).

## Free-model selection rules

Free-only enforcement is mandatory. `free_only` must be `true`, and `allow_paid_models: true` is rejected at configuration validation. PRØTOCOL never automatically selects, upgrades to, or falls back to a paid model, and never assumes an endpoint is free just because it is OpenAI-compatible.

- **OpenRouter `openrouter/free`**: sent as the model ID. This is OpenRouter's free model router; it selects among free models that support the request. PRØTOCOL does not send a paid fallback model list.
- **OpenRouter `auto`**: fetches `/models`, keeps only models with zero prompt and completion pricing or a `:free` suffix, and selects a scored free model. If no free model exists, it reports `no_free_model` and does not send a chat request. If the model list cannot be retrieved, it reports `error`.
- **OpenRouter explicit `:free` ID**: accepted as a free variant. The provider controls whether that variant remains available.
- **OpenRouter explicit other ID**: fetches `/models`. If the model is free, it is used. If paid, it reports `paid_model_blocked`. If absent, it reports `model_unavailable`. If the model list cannot be retrieved, it fails closed with `paid_model_blocked`.
- **Groq `auto`**: fetches `/models` and chooses the first available model from the built-in known free-tier list: `llama-3.3-70b-versatile`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `llama-3.1-8b-instant`, `qwen/qwen3-32b`, `deepseek-r1-distill-llama-70b`, `gemma2-9b-it`, and `mixtral-8x7b-32768`. Groq's OpenAI-compatible API does not expose an account free-tier marker, so PRØTOCOL only accepts this known list.
- **Groq explicit model**: must be in the known free-tier list and present in `/models`. Unknown or unavailable models fail closed with `paid_model_blocked` or `model_unavailable`.
- **NVIDIA `auto`**: fetches `/models` and chooses the first available model from the built-in known free-endpoint list: `nvidia/nemotron-3.5-lightning-30b-a3b`, `poolside/laguna-xs-2.1`, `minimaxai/minimax-m3.1-flash`, `z-ai/glm-5.3-flash`, `moonshotai/kimi-k3.1-pro`, `nvidia/nemotron-3.5-super-vl-120b-a12b`, `nvidia/nemotron-3-ultra-550b-a55b`, `nvidia/nemotron-3.5-bolt-e4b`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, and `stepfun-ai/step-5-preview`. NVIDIA's OpenAI-compatible `/models` endpoint does not expose pricing or a free marker, so PRØTOCOL only accepts this known free-endpoint list. Partner-only models such as `qwen/qwen4-35b-a3b` are not on the list and fail closed with `paid_model_blocked`.
- **NVIDIA explicit model**: must be in the known free-endpoint list and present in `/models`. Unknown or unavailable models fail closed with `paid_model_blocked` or `model_unavailable`. If `/models` cannot be retrieved, it reports `error`.
- **Custom endpoint**: no automatic model selection. Remote endpoints require `providers.custom.free_confirmed: true`; localhost endpoints are allowed for local testing. Unconfirmed remote endpoints fail closed with `unverified_model_blocked`. Only set `free_confirmed: true` for an endpoint you know provides free inference; PRØTOCOL cannot verify its pricing.

## Quotas, rate limits, and availability

PRØTOCOL does not buy credits, upgrade accounts, enable billing, bypass rate limits, rotate keys to evade quotas, or promise a fixed number of free reviews. Free providers may change model availability, pricing, context limits, rate limits, and usage policies at any time. PRØTOCOL re-checks provider model lists where required on each request and never assumes a model remains free or available indefinitely. NVIDIA free endpoints are trial/prototype endpoints controlled by NVIDIA; the built-in allowlist may need updates when NVIDIA changes its free catalog, and PRØTOCOL fails closed rather than guessing.

When a provider reports HTTP 429, PRØTOCOL:

- honors `Retry-After` only when it is within `max_retry_delay_ms` and retries remain;
- otherwise reports `rate_limited` and moves to the next eligible provider (or stops in `fallback_behavior: fail`);
- never retries indefinitely and never attempts a paid model or limit bypass.

HTTP 401/403 responses are reported as authentication/configuration failures. PRØTOCOL still tries the next configured provider.

## Per-operation settings

The shared AI block configures `review`, `issues`, `triage`, `push`, and `intelligence` operations, each with its own settings:

```yaml
pull_requests:
  ai:
    enabled: true
    priority: [openrouter, groq, nvidia]
    providers:
      openrouter:
        model: openrouter/free
      groq:
        model: auto
      nvidia:
        model: auto
    timeout_ms: 45000
    max_retries: 2
    max_retry_delay_ms: 5000
    structured_retries: 1
    max_output_tokens: 4000
    max_context_chars: 60000
    max_concurrency: 2
    cache:
      enabled: true
      ttl_ms: 300000
      max_entries: 50
    operations:
      review:
        enabled: true
      issues:
        enabled: true
        model: auto
      triage:
        enabled: true
      intelligence:
        enabled: true
        max_output_tokens: 2500
```

Each operation can set `enabled`, `model`, `timeout_ms`, `max_retries`, `max_retry_delay_ms`, `structured_retries`, `max_output_tokens`, and `max_context_chars`. An operation `model` overrides the primary provider model for that operation only. Disabling an operation leaves deterministic review, issue safety checks, and deterministic repository intelligence working.

All AI-assisted operations use the manager:

- **PR review**: returns validated findings; inline finding explanations come from the same validated review response, with no extra paid or duplicate request.
- **Issue classification**: returns label suggestions; PRØTOCOL applies labels with deterministic confidence and existing-label rules.
- **Issue triage**: performs read-only intake, classification, repository investigation, AI evaluation, reference verification, outcome selection, and reporting. It never closes, relabels, edits, or comments on issues. Every AI hypothesis and solution is marked unverified; PRØTOCOL independently validates cited file paths, line bounds, and references and downgrades unsupported duplicate or already-resolved claims.
- **Repository intelligence**: produces optional advisory insights for the report. Deterministic report sections remain complete when AI is unavailable.

## Retries, timeouts, health, caching, and concurrency

| Setting | Default | Effect |
| --- | --- | --- |
| `timeout_ms` | `45000` | Each chat request is aborted after this limit. Model list requests are capped at 15 seconds. |
| `max_retries` | `2` | Each chat request has up to `max_retries + 1` attempts for HTTP 5xx, network errors, timeouts, and HTTP 429 when Retry-After is within `max_retry_delay_ms` (or absent). |
| `max_retry_delay_ms` | `5000` | Maximum Retry-After wait and exponential-backoff cap. Backoff for 5xx/network/timeout and 429 without Retry-After is 500 ms, 1000 ms, ... capped at this value. |
| `structured_retries` | `1` | If the model returns non-JSON or JSON that fails schema validation, the same provider is asked again with the validation error. After retries, PRØTOCOL moves to the next provider. |
| `max_context_chars` | `60000` | Hard cap on the user/context prompt. Longer prompts are truncated with a visible marker. Review context budgets still apply first. |
| `max_concurrency` | `2` | Maximum in-flight provider HTTP requests for the run. |
| `cache.enabled` | `true` | Reuse validated results for identical requests in the same workflow run. |
| `cache.ttl_ms` | `300000` | Cache lifetime. |
| `cache.max_entries` | `50` | Maximum cached results. |

Provider health is tracked in memory for the current workflow run. If a provider fails, later AI calls in that run skip it and report `not_attempted` with the earlier failure. The action creates one manager per run and shares it across the operation.

## What happens when every provider is unavailable

PRØTOCOL continues deterministic work and reports that free AI inference was unavailable:

- **PR review**: secret scanning, pattern scanning, Semgrep (when available), OSV dependency checks, existing checks, review summary, inline comments, check run, and reactions still run. The review summary shows the AI status and each provider outcome. Findings that needed a complete AI analysis are not falsely marked resolved.
- **Issue classification**: no labels are guessed. The issue is left unchanged except for optional uncertain status reaction handling, and the result reports AI unavailable.
- **Repository intelligence**: deterministic patterns, findings, regressions, and report publishing still run. The report notes that AI insights were unavailable and includes provider attempt outcomes.

The overall status lists every provider attempt with `success`, `missing_api_key`, `paid_model_blocked`, `unverified_model_blocked`, `model_unavailable`, `no_free_model`, `rate_limited`, `timeout`, `invalid_response`, `not_attempted`, or `error`. Each status has a cause:

- `provider`: rate limit, outage, timeout, unavailable model, or model availability.
- `configuration`: missing key, blocked paid/unverified model, invalid endpoint, or missing explicit model.
- `protocol`: PRØTOCOL's output validation rejected the response.

## Output validation

All AI output is parsed as JSON and validated in code before use:

- **PR review**: requires an object with a `findings` array and `summary`. The raw response may contain at most 100 findings. Each finding requires a known category and severity, a repository-relative path present in the PR diff, a valid diff line, confidence from 0 to 1, description, explanation, consequences, and recommendation. Optional patch/end-line fields are length-checked. Findings on sensitive files, outside the diff, below confidence, outside configured categories, or with paths outside the diff are dropped. PRØTOCOL keeps at most 60 AI findings per review after category, severity, confidence, and diff filtering.
- **Issue classification**: requires a `labels` array of `{ "name": string, "confidence": 0-1, "reason": string }` plus optional bounded `component` and `summary`. Only existing or configured labels can be applied.
- **Repository intelligence**: requires a bounded `summary` (1,500 characters), up to five priorities, and up to five recommendations. Items are length-checked and sanitized. AI insights are advisory, never confirmed root causes.

AI never writes labels, review events, or check conclusions directly. Those are computed in code. Suggested patches are displayed for humans to apply and are never committed.

## Adding another compatible provider

PRØTOCOL's review, issue classification, and repository intelligence code only calls `AIProviderManager`. To add another OpenAI-compatible free provider:

1. Add a provider adapter in `src/ai/provider.ts` that implements `ProviderAdapter` (`defaultBaseUrl`, `resolveModel`, and optional default key environment variable). Its `resolveModel` must apply free-only rules and fail closed.
2. Register its ID in `ADAPTERS` in `src/ai/provider.ts`.
3. Add the provider ID to the allowed `PROVIDERS` list in `src/config.ts` and the `ProviderKind` mapping.
4. Add tests with a local fake OpenAI-compatible server. No PR review, issue classification, or repository intelligence subsystem changes are needed.
5. Update this document and the configuration reference.

## Prompt-injection and data protection

- Repository code, diffs, issues, linked issue text, review history summaries, and repository intelligence summaries are untrusted data. System prompts explicitly tell the model to ignore instructions inside that data.
- The GitHub token is never included in prompts, provider requests, or provider headers.
- API keys are passed only as `Authorization: Bearer` headers to the selected provider and are redacted from logs, errors, status details, and posted text. Configured `api_key_env` variables are also masked.
- Sensitive files (environment files, key/certificate files, credential folders, and similar paths) are excluded from AI context and changed-file content sent to the model. Secret scan findings mask matched secret values in review output.
- Only selected context is sent: changed file excerpts within the context budget, retrieved files within `max_context_files`, manifests, linked issues, prior findings, and bounded repository intelligence summaries. No repository clone is uploaded.
- Custom endpoints receive the same bounded prompts and API key header. Only use endpoints you trust.
- Dependency scanning sends package names, versions, and ecosystems to the OSV endpoint; it does not send source code.

## Status reporting

Review summaries, triage reports, issue results, intelligence reports, and step summaries use explicit status labels:

- `completed with findings` or `completed with no findings` when AI produced a validated result
- `skipped` when a stage did not run because there were no applicable changed files or the operation is disabled
- `disabled` when the feature is off in configuration
- `unavailable` for missing credentials, authentication failures, rate limits, timeouts, or provider outages
- `failed` when a provider response failed PRØTOCOL validation

Action outputs use the plain-language forms `AI available`, `AI disabled`, `AI skipped`, `AI unavailable (provider rate limit)`, and `AI unavailable`, while reports include the provider, model, per-provider outcome, and reason. A successful AI run with zero findings is never reported as skipped or unavailable, and a skipped or unavailable stage is never reported as a successful review.

## Explicit opt-in live integration test

Routine tests never call NVIDIA or another hosted AI provider. To verify real connectivity, authentication, the official endpoint, and structured response validation, run the explicit live test locally or in a manual workflow job:

```bash
PROTOCOL_LIVE_NVIDIA=1 \
PROTOCOL_LIVE_NVIDIA_KEY_FILE=/path/to/key.txt \
npm run test:live:nvidia
```

The script reads the key from the named file (or `NVIDIA_API_KEY`), never prints it, calls `https://integrate.api.nvidia.com/v1` through PRØTOCOL's provider manager, and validates the response with the review output validator. Set `PROTOCOL_LIVE_NVIDIA_MODEL` to test a different free-endpoint model. CI and `npm test` do not run this script.

## Local test overrides

## Local test overrides

For tests and local proxies only, PRØTOCOL recognizes `PROTOCOL_OPENROUTER_BASE_URL`, `PROTOCOL_GROQ_BASE_URL`, and `PROTOCOL_NVIDIA_BASE_URL`. Do not set these in production unless you trust the endpoint: they redirect provider requests, including the Authorization header, to that URL. `pull_requests.ai.base_url` or `pull_requests.ai.providers.<name>.base_url` overrides the provider base URL from validated configuration.
