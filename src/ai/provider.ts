import type { AIConfig, AIOperationName } from '../config.js';
import type { Logger } from '../logger.js';
import type { AIStatus, ProviderStatus } from '../types.js';
import {
  errorMessage,
  extractJsonObject,
  redactSensitiveText,
  sha256,
  sleep as defaultSleep,
  truncate
} from '../util.js';

export type AIOperation = AIOperationName;

export interface ProviderManagerOptions {
  env?: NodeJS.ProcessEnv;
  apiKeyInput?: string;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  logger?: Logger;
}

export interface CompleteOptions<T> {
  config: AIConfig;
  operation?: AIOperation;
  /** Value of the action's ai_api_key input. Applies to the first provider only. */
  apiKeyInput?: string;
  env?: NodeJS.ProcessEnv;
  system: string;
  user: string;
  validate: (value: unknown) => T;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  /** Optional stable key for caching identical work within the current run. */
  cacheKey?: string;
}

export interface AICompletion<T> {
  ok: boolean;
  value?: T;
  provider?: string;
  model?: string;
  cached?: boolean;
  status: AIStatus;
}

type ProviderKind = 'openrouter' | 'groq' | 'nvidia' | 'custom';

interface ProviderSpec {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  isPrimary: boolean;
  kind: ProviderKind;
  keyEnvName: string;
  enabled: boolean;
  freeConfirmed: boolean;
  localEndpoint: boolean;
  adapter: ProviderAdapter;
}

interface ProviderAdapter {
  id: ProviderKind;
  defaultBaseUrl: string;
  baseUrlEnv?: string;
  keyEnvName: string;
  resolveModel(input: {
    spec: ProviderSpec;
    config: AIConfig;
    request: RequestFn;
  }): Promise<ResolvedModel | ModelFailure>;
}

type FetchResult =
  | { ok: true; data: Record<string, unknown>; text: string }
  | { ok: false; status: number; text: string; retryAfterMs?: number };

type RequestFn = (url: string, init: RequestInit, timeoutMs: number) => Promise<FetchResult>;

const OPENROUTER_DEFAULT = 'https://openrouter.ai/api/v1';
const GROQ_DEFAULT = 'https://api.groq.com/openai/v1';
const NVIDIA_DEFAULT = 'https://integrate.api.nvidia.com/v1';
const OPENROUTER_FREE_ROUTER = 'openrouter/free';

// Groq does not expose pricing metadata in its OpenAI-compatible API. PRØTOCOL
// only accepts known free-tier candidate models in free-only mode.
export const GROQ_FREE_CANDIDATES = [
  'llama-3.3-70b-versatile',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'llama-3.1-8b-instant',
  'qwen/qwen3-32b',
  'deepseek-r1-distill-llama-70b',
  'gemma2-9b-it',
  'mixtral-8x7b-32768'
] as const;

// NVIDIA's OpenAI-compatible /models endpoint does not expose pricing or a
// free-endpoint marker. PRØTOCOL only accepts models that NVIDIA's public
// catalog marks as free endpoints, and fails closed for unverified IDs.
export const NVIDIA_FREE_CANDIDATES = [
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'poolside/laguna-xs-2.1',
  'minimaxai/minimax-m3.1-flash',
  'z-ai/glm-5.3-flash',
  'moonshotai/kimi-k3.1-pro',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3.5-bolt-e4b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'stepfun-ai/step-5-preview'
] as const;

type FetchResultResult = Awaited<ReturnType<typeof fetch>>;

class ChatHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
    readonly aborted = false
  ) {
    super(message);
    this.name = 'ChatHttpError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRetryAfter(headers: Headers): number | undefined {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  }
  const reset = headers.get('x-ratelimit-reset');
  if (reset) {
    const seconds = Number(reset);
    if (Number.isFinite(seconds)) {
      const wait = seconds * 1_000 - Date.now();
      if (wait > 0) return wait;
    }
  }
  return undefined;
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response: FetchResultResult = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await response.text();
    if (!response.ok) {
      const retryAfterMs = parseRetryAfter(response.headers);
      return {
        ok: false,
        status: response.status,
        text,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
      };
    }
    let data: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed)) data = parsed;
      } catch {
        return { ok: false, status: response.status, text };
      }
    }
    return { ok: true, data, text };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new ChatHttpError(`request timed out after ${timeoutMs}ms`, 0, undefined, true);
    }
    throw new ChatHttpError(errorMessage(error), 0);
  } finally {
    clearTimeout(timer);
  }
}

function safeDetail(text: string, secrets: string[]): string {
  return truncate(redactSensitiveText(text, secrets).replace(/\s+/g, ' ').trim(), 240);
}

function isFreeOpenRouterModel(model: Record<string, unknown>): boolean {
  const id = String(model.id ?? '');
  const pricing = isRecord(model.pricing) ? model.pricing : {};
  const prompt = Number(pricing.prompt);
  const completion = Number(pricing.completion);
  if (Number.isFinite(prompt) && Number.isFinite(completion) && prompt === 0 && completion === 0) return true;
  return id.endsWith(':free');
}

function openRouterModelScore(model: Record<string, unknown>): number {
  const id = String(model.id ?? '');
  const context = Number(model.context_length ?? 0);
  let score = 0;
  if (context >= 32_000) score += 4;
  if (context >= 128_000) score += 1;
  if (id.endsWith(':free')) score += 2;
  if (/deepseek|qwen|llama|mistral|gpt-oss/i.test(id)) score += 1;
  return score;
}

interface ResolvedModel {
  ok: true;
  model: string;
  detail?: string;
}

interface ModelFailure {
  ok: false;
  status: ProviderStatus;
}

async function listModels(
  spec: ProviderSpec,
  config: AIConfig,
  request: RequestFn
): Promise<Array<Record<string, unknown>> | null> {
  try {
    const result = await request(
      `${spec.baseUrl}/models`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${spec.apiKey}`,
          'HTTP-Referer': 'https://github.com/XiONDiGiTaL/protocol',
          'X-Title': 'PROTOCOL'
        }
      },
      Math.min(config.timeout_ms, 15_000)
    );
    if (!result.ok) return null;
    const data = result.data.data;
    if (!Array.isArray(data)) return [];
    return data.filter(isRecord);
  } catch {
    return null;
  }
}

function adapterFailure(
  spec: ProviderSpec,
  outcome: ProviderStatus['outcome'],
  detail: string,
  cause: ProviderStatus['cause']
): ModelFailure {
  return { ok: false, status: { provider: spec.name, outcome, detail, cause } };
}

const openRouterAdapter: ProviderAdapter = {
  id: 'openrouter',
  defaultBaseUrl: OPENROUTER_DEFAULT,
  baseUrlEnv: 'PROTOCOL_OPENROUTER_BASE_URL',
  keyEnvName: 'OPENROUTER_API_KEY',
  async resolveModel({ spec, config, request }) {
    if (spec.model === OPENROUTER_FREE_ROUTER) {
      return {
        ok: true,
        model: OPENROUTER_FREE_ROUTER,
        detail: 'OpenRouter free model router selected; it routes only to free models.'
      };
    }
    if (spec.model === 'auto') {
      const models = await listModels(spec, config, request);
      if (models === null) {
        return adapterFailure(spec, 'error', 'Could not retrieve the OpenRouter model list.', 'provider');
      }
      const free = models
        .filter(isFreeOpenRouterModel)
        .filter((model) => typeof model.id === 'string' && model.id.length > 0)
        .sort(
          (a, b) =>
            openRouterModelScore(b) - openRouterModelScore(a) ||
            String(a.id).localeCompare(String(b.id))
        );
      const selected = free[0];
      if (!selected) {
        return adapterFailure(
          spec,
          'no_free_model',
          'OpenRouter returned no free models. No paid model was selected.',
          'provider'
        );
      }
      return {
        ok: true,
        model: String(selected.id),
        detail: 'Free model selected from the OpenRouter model list; paid models were excluded.'
      };
    }
    if (spec.model.endsWith(':free')) {
      return {
        ok: true,
        model: spec.model,
        detail: 'Free model selected by explicit :free suffix.'
      };
    }
    const models = await listModels(spec, config, request);
    if (models === null) {
      return adapterFailure(
        spec,
        'paid_model_blocked',
        `Could not verify that "${spec.model}" is free because the OpenRouter model list was unavailable. Only verified free models can be used.`,
        'configuration'
      );
    }
    const found = models.find((model) => String(model.id ?? '') === spec.model);
    if (!found) {
      return adapterFailure(
        spec,
        'model_unavailable',
        `Model "${spec.model}" was not found in the OpenRouter model list.`,
        'provider'
      );
    }
    if (!isFreeOpenRouterModel(found)) {
      return adapterFailure(
        spec,
        'paid_model_blocked',
        `Model "${spec.model}" is not free. PRØTOCOL blocked the paid model.`,
        'configuration'
      );
    }
    return {
      ok: true,
      model: spec.model,
      detail: 'Explicit free model verified in the OpenRouter model list.'
    };
  }
};

function isKnownGroqFreeModel(model: string): boolean {
  return (GROQ_FREE_CANDIDATES as readonly string[]).includes(model);
}

const groqAdapter: ProviderAdapter = {
  id: 'groq',
  defaultBaseUrl: GROQ_DEFAULT,
  baseUrlEnv: 'PROTOCOL_GROQ_BASE_URL',
  keyEnvName: 'GROQ_API_KEY',
  async resolveModel({ spec, config, request }) {
    const models = await listModels(spec, config, request);
    if (models === null) {
      return adapterFailure(
        spec,
        'error',
        'Could not retrieve the Groq model list to verify free-tier eligibility and availability.',
        'provider'
      );
    }
    const available = new Set(models.map((model) => String(model.id ?? '')));
    if (spec.model === 'auto') {
      const selected = GROQ_FREE_CANDIDATES.find((candidate) => available.has(candidate));
      if (!selected) {
        return adapterFailure(
          spec,
          'no_free_model',
          'No known free-tier Groq model is available on this account.',
          'provider'
        );
      }
      return {
        ok: true,
        model: selected,
        detail:
          'Groq free-tier eligibility depends on the account plan; PRØTOCOL selected only a known free-tier candidate.'
      };
    }
    if (!isKnownGroqFreeModel(spec.model)) {
      return adapterFailure(
        spec,
        'paid_model_blocked',
        `Model "${spec.model}" is not in PRØTOCOL's known free-tier Groq model list. Free-only mode blocks unverified models.`,
        'configuration'
      );
    }
    if (!available.has(spec.model)) {
      return adapterFailure(
        spec,
        'model_unavailable',
        `Model "${spec.model}" is not available on this Groq account.`,
        'provider'
      );
    }
    return {
      ok: true,
      model: spec.model,
      detail: 'Groq explicit free-tier candidate verified against the available model list.'
    };
  }
};

function isKnownNvidiaFreeModel(model: string): boolean {
  return (NVIDIA_FREE_CANDIDATES as readonly string[]).includes(model);
}

const nvidiaAdapter: ProviderAdapter = {
  id: 'nvidia',
  defaultBaseUrl: NVIDIA_DEFAULT,
  baseUrlEnv: 'PROTOCOL_NVIDIA_BASE_URL',
  keyEnvName: 'NVIDIA_API_KEY',
  async resolveModel({ spec, config, request }) {
    const models = await listModels(spec, config, request);
    if (models === null) {
      return adapterFailure(
        spec,
        'error',
        'Could not retrieve the NVIDIA model list to verify free-endpoint eligibility and availability.',
        'provider'
      );
    }
    const available = new Set(models.map((model) => String(model.id ?? '')));
    if (spec.model === 'auto') {
      const selected = NVIDIA_FREE_CANDIDATES.find((candidate) => available.has(candidate));
      if (!selected) {
        return adapterFailure(
          spec,
          'no_free_model',
          'No known NVIDIA free-endpoint model is available on this account.',
          'provider'
        );
      }
      return {
        ok: true,
        model: selected,
        detail:
          'NVIDIA free-endpoint availability is controlled by NVIDIA; PRØTOCOL selected only a known free-endpoint candidate.'
      };
    }
    if (!isKnownNvidiaFreeModel(spec.model)) {
      return adapterFailure(
        spec,
        'paid_model_blocked',
        `Model "${spec.model}" is not in PRØTOCOL's known NVIDIA free-endpoint model list. Free-only mode blocks unverified models.`,
        'configuration'
      );
    }
    if (!available.has(spec.model)) {
      return adapterFailure(
        spec,
        'model_unavailable',
        `Model "${spec.model}" is not available on this NVIDIA account.`,
        'provider'
      );
    }
    return {
      ok: true,
      model: spec.model,
      detail: 'NVIDIA explicit free-endpoint candidate verified against the available model list.'
    };
  }
};

const customAdapter: ProviderAdapter = {
  id: 'custom',
  defaultBaseUrl: '',
  keyEnvName: 'PROTOCOL_AI_API_KEY',
  async resolveModel({ spec }) {
    if (spec.model === 'auto') {
      return adapterFailure(
        spec,
        'no_free_model',
        'Custom providers require an explicit model so PRØTOCOL cannot silently select a paid model.',
        'configuration'
      );
    }
    if (!spec.localEndpoint && !spec.freeConfirmed) {
      return adapterFailure(
        spec,
        'unverified_model_blocked',
        'Custom endpoint is not confirmed as free. Set pull_requests.ai.providers.custom.free_confirmed: true only when the endpoint is known to provide free inference.',
        'configuration'
      );
    }
    return {
      ok: true,
      model: spec.model,
      detail: spec.localEndpoint
        ? 'Local custom endpoint selected; no paid hosted provider is used.'
        : 'Custom endpoint explicitly confirmed free by configuration.'
    };
  }
};

const ADAPTERS: Record<ProviderKind, ProviderAdapter> = {
  openrouter: openRouterAdapter,
  groq: groqAdapter,
  nvidia: nvidiaAdapter,
  custom: customAdapter
};

function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  } catch {
    return false;
  }
}

function keyEnvFor(
  kind: ProviderKind,
  config: AIConfig,
  providerApiKeyEnv: string | undefined
): string {
  if (providerApiKeyEnv) return providerApiKeyEnv;
  if (kind === 'openrouter') return 'OPENROUTER_API_KEY';
  if (kind === 'groq') return 'GROQ_API_KEY';
  if (kind === 'nvidia') return 'NVIDIA_API_KEY';
  return config.api_key_env ?? 'PROTOCOL_AI_API_KEY';
}

function resolveOperationConfig(config: AIConfig, operation: AIOperation): AIConfig {
  const op = config.operations?.[operation] ?? { enabled: true };
  return {
    ...config,
    enabled: config.enabled && op.enabled !== false,
    ...(op.timeout_ms !== undefined ? { timeout_ms: op.timeout_ms } : {}),
    ...(op.max_retries !== undefined ? { max_retries: op.max_retries } : {}),
    ...(op.max_retry_delay_ms !== undefined ? { max_retry_delay_ms: op.max_retry_delay_ms } : {}),
    ...(op.structured_retries !== undefined ? { structured_retries: op.structured_retries } : {}),
    ...(op.max_output_tokens !== undefined ? { max_output_tokens: op.max_output_tokens } : {}),
    ...(op.max_context_chars !== undefined ? { max_context_chars: op.max_context_chars } : {})
  };
}

export function isOperationEnabled(config: AIConfig, operation: AIOperation): boolean {
  return Boolean(config.enabled && (config.operations?.[operation]?.enabled ?? true));
}

function specsFor(
  config: AIConfig,
  operation: AIOperation,
  apiKeyInput: string | undefined,
  env: NodeJS.ProcessEnv
): ProviderSpec[] {
  const requestedOrder =
    config.priority.length > 0 ? config.priority : [config.provider, ...config.fallback];
  const order = [...new Set(requestedOrder)];
  const opConfig = config.operations?.[operation];
  return order.map((name, index) => {
    const isPrimary = index === 0;
    const kind: ProviderKind =
      name === 'openrouter' || name === 'groq' || name === 'nvidia' ? name : 'custom';
    const adapter = ADAPTERS[kind];
    const providerConfig = config.providers?.[name] ?? {};
    const keyEnvName = keyEnvFor(kind, config, providerConfig.api_key_env);
    const key = env[keyEnvName] ?? (isPrimary ? apiKeyInput : undefined) ?? '';
    let baseUrl = adapter.defaultBaseUrl;
    if (adapter.baseUrlEnv && env[adapter.baseUrlEnv]) {
      baseUrl = env[adapter.baseUrlEnv]!;
    }
    if (isPrimary && config.base_url) baseUrl = config.base_url;
    if (providerConfig.base_url) baseUrl = providerConfig.base_url;
    const operationModel = isPrimary ? opConfig?.model : undefined;
    const model = isPrimary
      ? operationModel ?? providerConfig.model ?? config.model
      : providerConfig.model ?? 'auto';
    return {
      name,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      apiKey: key,
      model,
      isPrimary,
      kind,
      keyEnvName,
      enabled: providerConfig.enabled !== false,
      freeConfirmed: providerConfig.free_confirmed === true,
      localEndpoint: isLocalBaseUrl(baseUrl),
      adapter
    };
  });
}

interface ChatAttempt {
  ok: true;
  text: string;
  attempts: number;
}

interface ChatFailure {
  ok: false;
  outcome: ProviderStatus['outcome'];
  detail: string;
  cause: ProviderStatus['cause'];
  attempts: number;
}

function extractMessageText(data: Record<string, unknown>): string {
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const first = isRecord(choices[0]) ? choices[0] : {};
  const message = isRecord(first.message) ? first.message : {};
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  if (typeof first.text === 'string') return first.text;
  return '';
}

async function callChat(input: {
  spec: ProviderSpec;
  model: string;
  config: AIConfig;
  system: string;
  user: string;
  sleepFn: (ms: number) => Promise<void>;
  logger?: Logger;
  request: RequestFn;
}): Promise<ChatAttempt | ChatFailure> {
  const { spec, model, config, sleepFn, logger, request } = input;
  const secrets = [spec.apiKey];
  const maxAttempts = config.max_retries + 1;
  let finalFailure: ChatFailure = {
    ok: false,
    outcome: 'error',
    detail: 'Request retries were exhausted.',
    cause: 'provider',
    attempts: 0
  };

  attemptLoop: for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const attempts = attempt + 1;
    let body: Record<string, unknown> = {
      model,
      messages: [
        { role: 'system', content: input.system },
        { role: 'user', content: input.user }
      ],
      temperature: 0.1,
      max_tokens: config.max_output_tokens,
      stream: false,
      response_format: { type: 'json_object' }
    };
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${spec.apiKey}`,
      'User-Agent': 'PROTOCOL/1.0',
      'HTTP-Referer': 'https://github.com/XiONDiGiTaL/protocol',
      'X-Title': 'PROTOCOL'
    };

    for (let formatRetry = 0; formatRetry < 2; formatRetry += 1) {
      try {
        logger?.debug(`AI request provider=${spec.name} model=${model} attempt=${attempts}`);
        const result = await request(
          `${spec.baseUrl}/chat/completions`,
          { method: 'POST', headers, body: JSON.stringify(body) },
          config.timeout_ms
        );
        if (result.ok) {
          const text = extractMessageText(result.data);
          if (!text.trim()) {
            const firstChoice = Array.isArray(result.data.choices) ? result.data.choices[0] : undefined;
            const finishReason =
              firstChoice && typeof firstChoice === 'object' && 'finish_reason' in firstChoice
                ? String((firstChoice as Record<string, unknown>).finish_reason ?? '')
                : '';
            const usage = isRecord(result.data.usage) ? result.data.usage : {};
            const completionDetails = isRecord(usage.completion_tokens_details)
              ? usage.completion_tokens_details
              : {};
            const reasoningTokens = Number(completionDetails.reasoning_tokens ?? 0);
            const exhausted = finishReason === 'length';
            return {
              ok: false,
              outcome: 'invalid_response',
              detail: exhausted
                ? `Provider returned an empty completion because the output token limit was reached${Number.isFinite(reasoningTokens) && reasoningTokens > 0 ? ` (${reasoningTokens} reasoning tokens)` : ''} before final content. Increase max_output_tokens or reduce the context size.`
                : 'Provider returned an empty completion.',
              cause: 'provider',
              attempts
            };
          }
          return { ok: true, text, attempts };
        }
        if (
          result.status === 400 &&
          formatRetry === 0 &&
          /response_format|json_object|json mode/i.test(result.text)
        ) {
          const { response_format: _ignored, ...withoutFormat } = body;
          body = withoutFormat;
          continue;
        }
        const detail = safeDetail(result.text, secrets);
        if (result.status === 401 || result.status === 403) {
          return {
            ok: false,
            outcome: 'error',
            detail: `Authentication or access denied (HTTP ${result.status}). Check the API key and provider permissions.`,
            cause: 'configuration',
            attempts
          };
        }
        if (result.status === 429) {
          const retryAfter = result.retryAfterMs;
          let waitMs: number | undefined;
          if (retryAfter !== undefined) {
            if (retryAfter <= config.max_retry_delay_ms && attempt < maxAttempts - 1) {
              waitMs = retryAfter;
            }
          } else if (attempt < maxAttempts - 1) {
            waitMs = Math.min(500 * 2 ** attempt, config.max_retry_delay_ms);
          }
          if (waitMs !== undefined) {
            logger?.debug(
              retryAfter !== undefined
                ? `Provider ${spec.name} rate limited; waiting ${waitMs}ms before retrying.`
                : `Provider ${spec.name} rate limited; retrying after ${waitMs}ms backoff.`
            );
            await sleepFn(waitMs);
            finalFailure = {
              ok: false,
              outcome: 'rate_limited',
              detail:
                retryAfter !== undefined
                  ? `Provider rate limit reached (HTTP 429). Retry-After was ${Math.ceil(retryAfter / 1000)}s.`
                  : 'Provider rate limit reached (HTTP 429); retrying after backoff.',
              cause: 'provider',
              attempts
            };
            break;
          }
          return {
            ok: false,
            outcome: 'rate_limited',
            detail:
              retryAfter !== undefined
                ? `Provider rate limit reached (HTTP 429). Retry-After (${Math.ceil(retryAfter / 1000)}s) exceeds the local wait limit or retries are exhausted.`
                : `Provider rate limit reached (HTTP 429). No paid upgrade or limit bypass was attempted.${detail ? ` ${detail}` : ''}`,
            cause: 'provider',
            attempts
          };
        }
        if (result.status >= 500 && attempt < maxAttempts - 1) {
          const delay = Math.min(500 * 2 ** attempt, config.max_retry_delay_ms);
          logger?.debug(`Provider ${spec.name} returned HTTP ${result.status}; retrying after ${delay}ms.`);
          await sleepFn(delay);
          finalFailure = {
            ok: false,
            outcome: 'error',
            detail: `Provider returned HTTP ${result.status}.`,
            cause: 'provider',
            attempts
          };
          break;
        }
        return {
          ok: false,
          outcome: result.status >= 500 ? 'error' : 'invalid_response',
          detail: `Provider returned HTTP ${result.status}${detail ? `: ${detail}` : ''}`,
          cause: 'provider',
          attempts
        };
      } catch (error) {
        const aborted = error instanceof ChatHttpError && error.aborted;
        const status = error instanceof ChatHttpError ? error.status : 0;
        const detail = safeDetail(errorMessage(error), secrets);
        if (attempt < maxAttempts - 1) {
          const delay = Math.min(500 * 2 ** attempt, config.max_retry_delay_ms);
          logger?.debug(
            `Provider ${spec.name} request failed (${aborted ? 'timeout' : 'network'}); retrying after ${delay}ms.`
          );
          await sleepFn(delay);
          finalFailure = {
            ok: false,
            outcome: aborted ? 'timeout' : 'error',
            detail: aborted
              ? `Request timed out after ${config.timeout_ms}ms.`
              : `Provider request failed: ${detail}`,
            cause: 'provider',
            attempts
          };
          break;
        }
        return {
          ok: false,
          outcome: aborted ? 'timeout' : 'error',
          detail: aborted
            ? `Request timed out after ${config.timeout_ms}ms.`
            : `Provider request failed (${status || 'network'}): ${detail}`,
          cause: 'provider',
          attempts
        };
      }
    }
    if (attempt === maxAttempts - 1) break attemptLoop;
  }

  return finalFailure;
}

function truncatePrompt(user: string, maxChars: number): string {
  if (user.length <= maxChars) return user;
  return truncate(user, maxChars, '\n…[context truncated to the configured AI context limit]');
}

interface CachedResult {
  value: unknown;
  provider: string;
  model: string;
  expiresAt: number;
}

interface ProviderHealth {
  outcome: ProviderStatus['outcome'];
  detail: string;
  reason: ProviderStatus['cause'];
}

/**
 * Central provider manager for all AI-assisted PRØTOCOL operations.
 *
 * It owns provider order, free-only model verification, retries, fallback,
 * per-run provider health, bounded concurrency, and safe result caching.
 * Review, issue classification, and repository intelligence call this manager
 * through completeStructured() and never select or call providers directly.
 */
export class AIProviderManager {
  private readonly health = new Map<string, ProviderHealth>();
  private readonly cache = new Map<string, CachedResult>();
  private activeRequests = 0;
  private waiters: Array<() => void> = [];

  constructor(private readonly defaults: ProviderManagerOptions = {}) {}

  providerHealth(): Record<string, ProviderHealth> {
    return Object.fromEntries(this.health.entries());
  }

  private async acquireSlot(limit: number): Promise<void> {
    if (this.activeRequests < limit) {
      this.activeRequests += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(() => {
        this.activeRequests += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  private async withSlot<T>(limit: number, work: () => Promise<T>): Promise<T> {
    await this.acquireSlot(limit);
    try {
      return await work();
    } finally {
      this.releaseSlot();
    }
  }

  private markHealth(spec: ProviderSpec, outcome: ProviderStatus['outcome'], detail: string, cause: ProviderStatus['cause']): void {
    this.health.set(spec.name, { outcome, detail, reason: cause });
  }

  private pruneCache(now: number, maxEntries: number): void {
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= now) this.cache.delete(key);
    }
    while (this.cache.size > maxEntries) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  async complete<T>(options: CompleteOptions<T>): Promise<AICompletion<T>> {
    const operation = options.operation ?? 'review';
    const config = resolveOperationConfig(options.config, operation);
    const env = options.env ?? this.defaults.env ?? process.env;
    const fetchImpl = options.fetchImpl ?? this.defaults.fetchImpl ?? fetch;
    const sleepFn = options.sleepFn ?? this.defaults.sleepFn ?? defaultSleep;
    const logger = options.logger ?? this.defaults.logger;
    const apiKeyInput = options.apiKeyInput ?? this.defaults.apiKeyInput;

    if (!config.enabled) {
      return {
        ok: false,
        status: {
          enabled: false,
          used: false,
          detail: `AI ${operation} is disabled in configuration.`,
          providers: []
        }
      };
    }

    const userPrompt = truncatePrompt(options.user, config.max_context_chars);
    const configSignature = sha256(
      JSON.stringify({
        operation,
        priority: config.priority,
        provider: config.provider,
        model: config.model,
        providers: config.providers,
        operationConfig: config.operations?.[operation] ?? {},
        fallback_behavior: config.fallback_behavior
      })
    );
    const cacheKey = sha256(
      `${operation}\0${options.system}\0${userPrompt}\0${options.cacheKey ?? ''}\0${configSignature}`
    );
    const now = Date.now();
    if (config.cache.enabled && config.cache.ttl_ms > 0) {
      this.pruneCache(now, config.cache.max_entries);
      const cached = this.cache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        return {
          ok: true,
          value: cached.value as T,
          provider: cached.provider,
          model: cached.model,
          cached: true,
          status: {
            enabled: true,
            used: true,
            detail: 'Cached validated AI result reused for an identical request in this workflow run.',
            providers: [
              {
                provider: cached.provider,
                model: cached.model,
                outcome: 'success',
                detail: 'Cached result reused for an identical request in this workflow run.',
                attempts: 0,
                cause: 'provider'
              }
            ]
          }
        };
      }
    }

    const request: RequestFn = (url, init, timeoutMs) =>
      this.withSlot(config.max_concurrency, () => requestJson(fetchImpl, url, init, timeoutMs));
    const specs = specsFor(config, operation, apiKeyInput, env);
    const statuses: ProviderStatus[] = [];

    for (const spec of specs) {
      if (!spec.enabled) {
        statuses.push({
          provider: spec.name,
          outcome: 'not_attempted',
          detail: 'Provider is disabled in configuration.',
          cause: 'configuration'
        });
        continue;
      }
      const priorHealth = this.health.get(spec.name);
      if (priorHealth) {
        statuses.push({
          provider: spec.name,
          outcome: 'not_attempted',
          detail: `Skipped because this provider failed earlier in this workflow run (${priorHealth.outcome}).`,
          cause: priorHealth.reason
        });
        continue;
      }
      if (!spec.apiKey) {
        const detail = `No API key found. Set ${spec.keyEnvName} or pass the ai_api_key input for the primary provider.`;
        statuses.push({ provider: spec.name, outcome: 'missing_api_key', detail, cause: 'configuration' });
        this.markHealth(spec, 'missing_api_key', detail, 'configuration');
        if (config.fallback_behavior === 'fail') break;
        continue;
      }
      if (!spec.baseUrl) {
        const detail = 'No base URL is configured for this provider.';
        statuses.push({ provider: spec.name, outcome: 'error', detail, cause: 'configuration' });
        this.markHealth(spec, 'error', detail, 'configuration');
        if (config.fallback_behavior === 'fail') break;
        continue;
      }

      const resolved = await spec.adapter.resolveModel({ spec, config, request });
      if (!resolved.ok) {
        statuses.push(resolved.status);
        this.markHealth(spec, resolved.status.outcome, String(resolved.status.detail ?? ''), resolved.status.cause);
        if (config.fallback_behavior === 'fail') break;
        continue;
      }

      let lastInvalid: ProviderStatus | null = null;
      let attemptTotal = 0;
      let providerFailed = false;
      for (
        let structuredAttempt = 0;
        structuredAttempt <= config.structured_retries;
        structuredAttempt += 1
      ) {
        const user =
          structuredAttempt === 0
            ? userPrompt
            : `${userPrompt}\n\nYour previous answer was rejected by the output validator. Error: ${lastInvalid?.detail ?? 'invalid output'}\nReturn only a corrected JSON object that matches the schema. Do not add prose or code fences.`;
        const chat = await callChat({
          spec,
          model: resolved.model,
          config,
          system: options.system,
          user,
          sleepFn,
          logger,
          request
        });
        attemptTotal += chat.attempts;
        if (!chat.ok) {
          const status: ProviderStatus = {
            provider: spec.name,
            model: resolved.model,
            outcome: chat.outcome,
            detail: chat.detail,
            attempts: chat.attempts,
            cause: chat.cause
          };
          statuses.push(status);
          this.markHealth(spec, chat.outcome, chat.detail, chat.cause);
          providerFailed = true;
          break;
        }
        try {
          const parsed = extractJsonObject(chat.text);
          const value = options.validate(parsed);
          const success: ProviderStatus = {
            provider: spec.name,
            model: resolved.model,
            outcome: 'success',
            ...(resolved.detail ? { detail: resolved.detail } : {}),
            attempts: attemptTotal,
            cause: 'provider'
          };
          statuses.push(success);
          if (config.cache.enabled && config.cache.ttl_ms > 0) {
            this.pruneCache(now, config.cache.max_entries - 1);
            this.cache.set(cacheKey, {
              value,
              provider: spec.name,
              model: resolved.model,
              expiresAt: now + config.cache.ttl_ms
            });
          }
          return {
            ok: true,
            value,
            provider: spec.name,
            model: resolved.model,
            status: {
              enabled: true,
              used: true,
              ...(resolved.detail ? { detail: resolved.detail } : {}),
              providers: statuses
            }
          };
        } catch (error) {
          const validationMessage = safeDetail(errorMessage(error), [spec.apiKey]);
          const status: ProviderStatus = {
            provider: spec.name,
            model: resolved.model,
            outcome: 'invalid_response',
            detail: `Structured output validation failed: ${validationMessage}`,
            attempts: attemptTotal,
            cause: 'protocol'
          };
          statuses.push(status);
          lastInvalid = status;
          if (structuredAttempt < config.structured_retries) continue;
          this.markHealth(spec, 'invalid_response', status.detail ?? 'Invalid structured output.', 'protocol');
          providerFailed = true;
        }
      }
      if (providerFailed && config.fallback_behavior === 'fail') break;
    }

    return {
      ok: false,
      status: {
        enabled: true,
        used: false,
        detail:
          "No configured free AI provider produced a valid response. Deterministic analysis and checks still ran. Provider rate limits, outages, model availability, and account policies are outside PRØTOCOL's control.",
        providers: statuses
      }
    };
  }
}

/**
 * Backward-compatible one-shot helper. Callers that perform more than one AI
 * request in a run should share an AIProviderManager instance.
 */
export async function completeStructured<T>(options: CompleteOptions<T>): Promise<AICompletion<T>> {
  const manager = new AIProviderManager({
    ...(options.env ? { env: options.env } : {}),
    ...(options.apiKeyInput ? { apiKeyInput: options.apiKeyInput } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
    ...(options.logger ? { logger: options.logger } : {})
  });
  return manager.complete(options);
}

export function describeAIStatus(status: AIStatus): string {
  if (!status.enabled) return 'AI disabled';
  if (status.used) return 'AI available';
  if (status.skipped) return 'AI skipped';
  return status.providers.some((provider) => provider.outcome === 'rate_limited')
    ? 'AI unavailable (provider rate limit)'
    : 'AI unavailable';
}
