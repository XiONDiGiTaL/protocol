# AI Providers

PRØTOCOL uses OpenAI-compatible chat completions for optional AI review and for issue classification. It never requires AI: deterministic checks, review posting, history, and check runs continue when no key is configured, a provider is down, or a rate limit is reached.

## Supported providers

| Provider | Default base URL | Key environment variable | `model: auto` behavior |
| --- | --- | --- | --- |
| `openrouter` | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | Fetches `/models`, keeps only models with zero prompt and completion pricing or a `:free` suffix, and selects the best-scored free model. |
| `groq` | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` | Fetches `/models` and selects the first available known free-tier candidate. |
| `custom` | `pull_requests.ai.base_url` (required) | `pull_requests.ai.api_key_env`, default `PROTOCOL_AI_API_KEY` | Not available: an explicit model is required so PRØTOCOL cannot silently choose a paid model. |

`fallback` defaults to `[groq]`, so with default configuration PRØTOCOL tries OpenRouter first and then Groq. Set `fallback: []` to disable fallback. The primary provider is removed from the fallback list automatically.

## Key resolution

For a provider, the key is read in this order:

1. That provider's environment variable (`OPENROUTER_API_KEY`, `GROQ_API_KEY`, or the configured `api_key_env` for `custom`).
2. The action's `ai_api_key` input, **only for the primary provider** and only when the provider-specific environment variable is unset.

Fallback providers never receive the primary provider's `ai_api_key` input; give each fallback its own environment variable if you want it to run.

Examples:

```yaml
# .github/workflows/protocol.yml (excerpt)
- uses: XiONDiGiTaL/protocol@v1
  with:
    github_token: ${{ github.token }}
    mode: review
    ai_api_key: ${{ secrets.AI_API_KEY }}   # applies to the primary provider
  env:
    OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    GROQ_API_KEY: ${{ secrets.GROQ_API_KEY }}
    PROTOCOL_AI_API_KEY: ${{ secrets.PROTOCOL_AI_API_KEY }}
```

Never commit API keys. Never put keys directly in workflow YAML or `protocol.yml`.

## Free-model policy

Default configuration:

```yaml
pull_requests:
  ai:
    enabled: true
    provider: openrouter
    model: auto
    allow_paid_models: false
    fallback: [groq]
```

Rules enforced in code:

- **OpenRouter `model: auto`**: only zero-price models are eligible. If OpenRouter lists no free model, PRØTOCOL reports `no_free_model` and does not select a paid one.
- **OpenRouter explicit `:free` model**: accepted as free without listing models.
- **OpenRouter explicit other model**: PRØTOCOL fetches `/models`. If the model is found and free, it is used. If it is paid, PRØTOCOL reports `paid_model_blocked` unless `allow_paid_models: true`. If the list cannot be fetched and the model is not `:free`, PRØTOCOL also blocks it unless `allow_paid_models: true`. If the model is absent from the list, it is blocked.
- **Groq `model: auto`**: chooses only from the built-in free-tier candidate list (`llama-3.3-70b-versatile`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `llama-3.1-8b-instant`, `qwen/qwen3-32b`, `deepseek-r1-distill-llama-70b`, `gemma2-9b-it`, `mixtral-8x7b-32768`) that appears in `/models`. Groq's free-tier eligibility depends on the account plan; PRØTOCOL cannot verify billing status. If you set an explicit Groq model, confirm it is free on your account.
- **Custom**: PRØTOCOL cannot know your endpoint's pricing. It never picks a model automatically; an explicit model is required. Only point it at endpoints you control or trust to be free.

`allow_paid_models: true` is an explicit opt-in. PRØTOCOL never turns it on by itself. With it enabled you are responsible for provider charges, quotas, and account policies.

### Provider limits are not PRØTOCOL limits

PRØTOCOL does not buy credits, bypass rate limits, rotate keys to evade quotas, or promise a fixed number of free reviews. Free providers may change model availability, pricing, rate limits, context limits, and usage policies at any time. When a provider rejects or limits a request, PRØTOCOL reports that status in the review summary and continues with deterministic checks and other providers. Provider-imposed restrictions are shown with the provider name and cause (`provider` or `configuration`) so they are not mistaken for PRØTOCOL defects.

## Retries, timeouts, and fallback

| Setting | Default | Effect |
| --- | --- | --- |
| `timeout_ms` | `45000` | Each chat request is aborted after this limit. Model list requests are capped at 15 seconds. |
| `max_retries` | `2` | Each chat request has up to `max_retries + 1` attempts for HTTP 5xx, network errors, timeouts, and HTTP 429 when the provider gives a Retry-After within `max_retry_delay_ms`. |
| `max_retry_delay_ms` | `5000` | Maximum Retry-After wait PRØTOCOL will honor. A longer Retry-After is reported as `rate_limited` and PRØTOCOL moves to the next provider. Plain 429 responses with no Retry-After are also reported as `rate_limited` without retry. Backoff for 5xx/network/timeout is 500 ms, 1000 ms, ... capped at `max_retry_delay_ms`. |
| `structured_retries` | `1` | If the model returns non-JSON or JSON that fails schema validation, the same provider is asked once more with the validation error. After retries, PRØTOCOL moves to the fallback provider. |

HTTP 401/403 responses are reported as authentication/configuration failures. PRØTOCOL still tries the next configured provider.

## Output validation

All AI output is parsed as JSON and validated in code before use:

- **PR review**: must be an object with a `findings` array (and optional `summary`). Each finding requires a known category, a valid severity (`low`, `medium`, `high`, `critical`), a repository-relative file path present in the PR diff, a line number within the diff, a confidence from 0 to 1, description, technical explanation, consequences, and recommendation. Optional `suggested_patch` and `line_end` are length-checked. Findings on sensitive files, outside the diff, below `minimum_confidence`, or outside configured `categories` are dropped. The validator rejects more than 100 findings; after filtering by category, severity, confidence, and diff membership, PRØTOCOL keeps at most 60 AI findings per review.
- **Issue classification**: must be an object with a `labels` array of `{ "name": string, "confidence": 0-1 }` (and optional `component` and `summary`). Label names are limited in count and length; only existing repository labels or configured labels can be applied.
- AI never receives permission to write labels directly: the model returns suggestions, and PRØTOCOL applies the deterministic selection rules in [CONFIGURATION.md](CONFIGURATION.md).
- AI never produces review events or check conclusions directly. Policies are computed in code from reconciled findings.

Suggested patches are displayed for humans to apply. PRØTOCOL never commits them.

## Prompt-injection and data protection

- Repository code, diffs, issues, and linked issue text are untrusted data. System prompts explicitly tell the model to ignore instructions inside that data.
- The GitHub token is never included in prompts, provider requests, or provider headers.
- API keys are passed only as `Authorization: Bearer` headers to the selected provider and are redacted from logs, errors, status details, and posted text.
- Sensitive files (environment files, key/certificate files, credential folders, and similar paths) are excluded from AI context and changed-file content sent to the model. Secret scan findings also mask matched secret values in review output.
- Only selected context is sent: changed file excerpts within `context_char_budget`, retrieved files within `max_context_files`, manifests, linked issues, and prior findings. No repository clone is uploaded.
- Dependency scanning sends package names, versions, and ecosystems to the OSV endpoint; it does not send source code.

## Status reporting

Review summaries and step summaries include a plain-language status such as:

- `AI available`
- `AI disabled`
- `AI unavailable (provider rate limit)`
- `AI unavailable`

The summary lists each provider attempt with its outcome. Outcomes include `success`, `missing_api_key`, `paid_model_blocked`, `no_free_model`, `rate_limited`, `timeout`, `invalid_response`, and `error`. Each has a `cause`:

- `provider`: provider rate limit, outage, timeout, or model availability.
- `configuration`: missing key, blocked paid model, invalid endpoint, or explicit model not verified as free.
- `protocol`: PRØTOCOL's output validation rejected the response.

## Custom OpenAI-compatible endpoints

```yaml
pull_requests:
  ai:
    provider: custom
    model: my-free-model
    base_url: https://ai.example.internal/v1
    api_key_env: MY_AI_KEY
    allow_paid_models: false
    fallback: []
```

- `base_url` must be `https://`. `http://` is allowed only for `localhost`, `127.0.0.1`, or `::1`.
- `api_key_env` names the environment variable that holds the key (default `PROTOCOL_AI_API_KEY`).
- The endpoint must implement `POST {base_url}/chat/completions` with OpenAI-style `messages`, `model`, `max_tokens`, `temperature`, and optionally `response_format: { "type": "json_object" }`. If the endpoint rejects `response_format` with a JSON-mode-related HTTP 400, PRØTOCOL retries once without it.
- The custom endpoint must provide `model` explicitly; `auto` is rejected.

## Local test overrides

For tests and local proxies only, PRØTOCOL recognizes `PROTOCOL_OPENROUTER_BASE_URL` and `PROTOCOL_GROQ_BASE_URL`. Do not set these in production unless you trust the endpoint: they redirect provider requests, including the Authorization header, to that URL. `pull_requests.ai.base_url` overrides the primary provider base URL from validated configuration.
