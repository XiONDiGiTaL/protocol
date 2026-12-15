import type { AIConfig } from '../config.js';
import type { Logger } from '../logger.js';
import type { AIStatus, ProviderStatus } from '../types.js';
import {
  errorMessage,
  extractJsonObject,
  redactSensitiveText,
  sleep as defaultSleep,
  truncate
} from '../util.js';

export interface CompleteOptions<T> {
  config: AIConfig;
  /** Value of the action's ai_api_key input. Applies to the primary provider. */
  apiKeyInput?: string;
  env?: NodeJS.ProcessEnv;
  system: string;
  user: string;
  validate: (value: unknown) => T;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface AICompletion<T> {
  ok: boolean;
  value?: T;
  provider?: string;
  model?: string;
  status: AIStatus;
}

interface ProviderSpec {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  allowPaid: boolean;
  isPrimary: boolean;
  kind: 'openrouter' | 'groq' | 'custom';
  keyEnvName: string;
  baseUrlIsOverride: boolean;
}

const OPENROUTER_DEFAULT = 'https://openrouter.ai/api/v1';
const GROQ_DEFAULT = 'https://api.groq.com/openai/v1';

// Models that Groq has historically offered on its free tier. PRØTOCOL only
// auto-selects from this list; it never guesses at an unknown paid model.
const GROQ_FREE_CANDIDATES = [
  'llama-3.3-70b-versatile',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'llama-3.1-8b-instant',
  'qwen/qwen3-32b',
  'deepseek-r1-distill-llama-70b',
  'gemma2-9b-it',
  'mixtral-8x7b-32768'
];

interface ModelsResponse {
  data?: Array<Record<string, unknown>>;
}

type FetchResult =
  | { ok: true; data: Record<string, unknown>; text: string }
  | { ok: false; status: number; text: string; retryAfterMs?: number };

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

function apiKeyFor(
  name: string,
  config: AIConfig,
  input: string | undefined,
  env: NodeJS.ProcessEnv,
  isPrimary: boolean
): { key: string; envName: string } {
  if (name === 'openrouter') {
    const envName = 'OPENROUTER_API_KEY';
    return { key: env[envName] ?? (isPrimary ? input : undefined) ?? '', envName };
  }
  if (name === 'groq') {
    const envName = 'GROQ_API_KEY';
    return { key: env[envName] ?? (isPrimary ? input : undefined) ?? '', envName };
  }
  const envName = config.api_key_env ?? 'PROTOCOL_AI_API_KEY';
  return { key: env[envName] ?? (isPrimary ? input : undefined) ?? '', envName };
}

function specsFor(config: AIConfig, apiKeyInput: string | undefined, env: NodeJS.ProcessEnv): ProviderSpec[] {
  const names = [...new Set([config.provider, ...config.fallback])];
  const specs: ProviderSpec[] = [];
  for (const name of names) {
    const isPrimary = name === config.provider;
    const kind = name === 'openrouter' || name === 'groq' ? name : 'custom';
    const { key, envName } = apiKeyFor(name, config, apiKeyInput, env, isPrimary);
    let baseUrl =
      kind === 'openrouter'
        ? env.PROTOCOL_OPENROUTER_BASE_URL ?? OPENROUTER_DEFAULT
        : kind === 'groq'
          ? env.PROTOCOL_GROQ_BASE_URL ?? GROQ_DEFAULT
          : config.base_url ?? '';
    let baseUrlIsOverride = false;
    if (isPrimary && config.base_url) {
      baseUrl = config.base_url;
      baseUrlIsOverride = true;
    }
    specs.push({
      name,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      apiKey: key,
      model: isPrimary ? config.model : 'auto',
      allowPaid: config.allow_paid_models,
      isPrimary,
      kind,
      keyEnvName: envName,
      baseUrlIsOverride
    });
  }
  return specs;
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
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        text,
        ...(parseRetryAfter(response.headers) !== undefined
          ? { retryAfterMs: parseRetryAfter(response.headers) }
          : {})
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

async function listModels(spec: ProviderSpec, timeoutMs: number, fetchImpl: typeof fetch): Promise<Array<Record<string, unknown>> | null> {
  try {
    const result = await requestJson(
      fetchImpl,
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
      Math.min(timeoutMs, 15_000)
    );
    if (!result.ok) return null;
    const data = result.data.data;
    if (!Array.isArray(data)) return [];
    return data.filter(isRecord);
  } catch {
    return null;
  }
}

async function resolveModel(
  spec: ProviderSpec,
  config: AIConfig,
  fetchImpl: typeof fetch
): Promise<ResolvedModel | ModelFailure> {
  const auto = spec.model === 'auto' || (spec.kind === 'openrouter' && spec.model === 'openrouter/free');
  const failure = (outcome: ProviderStatus['outcome'], detail: string, cause: ProviderStatus['cause']): ModelFailure => ({
    ok: false,
    status: { provider: spec.name, outcome, detail, cause }
  });

  if (spec.kind === 'openrouter') {
    if (spec.model !== 'auto' && spec.model !== 'openrouter/free' && spec.model.endsWith(':free')) {
      return { ok: true, model: spec.model, detail: 'Free model selected by explicit :free suffix.' };
    }
    const models = await listModels(spec, config.timeout_ms, fetchImpl);
    if (models === null) {
      if (!auto && spec.allowPaid) return { ok: true, model: spec.model };
      if (spec.model !== 'auto' && spec.model !== 'openrouter/free' && !spec.allowPaid) {
        return failure(
          'paid_model_blocked',
          `Could not verify that "${spec.model}" is free because the OpenRouter model list was unavailable. Choose a model ending in ":free" or set allow_paid_models explicitly.`,
          'configuration'
        );
      }
      return failure('error', 'Could not retrieve the OpenRouter model list.', 'provider');
    }
    if (auto) {
      const free = models
        .filter(isFreeOpenRouterModel)
        .filter((model) => typeof model.id === 'string' && model.id.length > 0)
        .sort((a, b) => openRouterModelScore(b) - openRouterModelScore(a) || String(a.id).localeCompare(String(b.id)));
      const selected = free[0];
      if (!selected) {
        return failure('no_free_model', 'OpenRouter returned no free models. No paid model was selected.', 'provider');
      }
      return {
        ok: true,
        model: String(selected.id),
        detail: 'Free model selected from the OpenRouter model list; paid models were excluded.'
      };
    }
    const found = models.find((model) => String(model.id ?? '') === spec.model);
    if (found && isFreeOpenRouterModel(found)) return { ok: true, model: spec.model };
    if (spec.allowPaid) {
      return { ok: true, model: spec.model, detail: 'Explicit paid model allowed by configuration.' };
    }
    if (found) {
      return failure(
        'paid_model_blocked',
        `Model "${spec.model}" is not free. PRØTOCOL did not select a paid model. Use a free model or set allow_paid_models explicitly.`,
        'configuration'
      );
    }
    return failure(
      'paid_model_blocked',
      `Model "${spec.model}" was not found in the OpenRouter model list and cannot be verified as free.`,
      'configuration'
    );
  }

  if (spec.kind === 'groq') {
    if (auto) {
      const models = await listModels(spec, config.timeout_ms, fetchImpl);
      if (models === null) return failure('error', 'Could not retrieve the Groq model list.', 'provider');
      const available = new Set(models.map((model) => String(model.id ?? '')));
      const selected = GROQ_FREE_CANDIDATES.find((candidate) => available.has(candidate));
      if (!selected) {
        return failure('no_free_model', 'No known free-tier Groq model is available on this account.', 'provider');
      }
      return {
        ok: true,
        model: selected,
        detail: 'Groq free-tier eligibility depends on the account plan; PRØTOCOL selected only a known free-tier candidate.'
      };
    }
    return {
      ok: true,
      model: spec.model,
      detail: 'Groq free-tier eligibility depends on the account plan; confirm the explicit model is free on your plan.'
    };
  }

  // Custom OpenAI-compatible endpoint.
  if (auto) {
    return failure(
      'no_free_model',
      'Custom providers require an explicit model so PRØTOCOL cannot silently select a paid model.',
      'configuration'
    );
  }
  return { ok: true, model: spec.model };
}

interface ChatAttempt {
  ok: true;
  text: string;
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
  fetchImpl: typeof fetch;
  sleepFn: (ms: number) => Promise<void>;
  logger?: Logger;
}): Promise<ChatAttempt | ChatFailure> {
  const { spec, model, config, fetchImpl, sleepFn, logger } = input;
  const secrets = [spec.apiKey];
  const maxAttempts = config.max_retries + 1;
  let lastFailure: ChatFailure = {
    ok: false,
    outcome: 'error',
    detail: 'Request was not attempted.',
    cause: 'protocol',
    attempts: 0
  };

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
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
      'User-Agent': 'PRØTOCOL/1.0',
      'HTTP-Referer': 'https://github.com/XiONDiGiTaL/protocol',
      'X-Title': 'PROTOCOL'
    };

    for (let formatRetry = 0; formatRetry < 2; formatRetry += 1) {
      try {
        logger?.debug(`AI request provider=${spec.name} model=${model} attempt=${attempts}`);
        const result = await requestJson(
          fetchImpl,
          `${spec.baseUrl}/chat/completions`,
          { method: 'POST', headers, body: JSON.stringify(body) },
          config.timeout_ms
        );
        if (result.ok) {
          const text = extractMessageText(result.data);
          if (!text.trim()) {
            return {
              ok: false,
              outcome: 'invalid_response',
              detail: 'Provider returned an empty completion.',
              cause: 'provider',
              attempts
            };
          }
          return { ok: true, text };
        }
        if (result.status === 400 && formatRetry === 0 && /response_format|json_object|json mode/i.test(result.text)) {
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
          const wait = result.retryAfterMs;
          const canWait = wait !== undefined && wait <= config.max_retry_delay_ms && attempt < maxAttempts - 1;
          if (canWait && wait !== undefined) {
            logger?.debug(`Provider ${spec.name} rate limited; waiting ${wait}ms before retrying.`);
            await sleepFn(wait);
            lastFailure = {
              ok: false,
              outcome: 'rate_limited',
              detail: `Provider rate limit reached (HTTP 429). Retry-After was ${Math.ceil(wait / 1000)}s.`,
              cause: 'provider',
              attempts
            };
            break;
          }
          return {
            ok: false,
            outcome: 'rate_limited',
            detail: wait !== undefined
              ? `Provider rate limit reached (HTTP 429). Retry-After (${Math.ceil(wait / 1000)}s) exceeds the local wait limit or retries are exhausted.`
              : `Provider rate limit reached (HTTP 429). No paid upgrade or limit bypass was attempted.${detail ? ` ${detail}` : ''}`,
            cause: 'provider',
            attempts
          };
        }
        if (result.status >= 500 && attempt < maxAttempts - 1) {
          const delay = Math.min(500 * 2 ** attempt, config.max_retry_delay_ms);
          await sleepFn(delay);
          lastFailure = {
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
        if (attempt < maxAttempts - 1) {
          const delay = Math.min(500 * 2 ** attempt, config.max_retry_delay_ms);
          await sleepFn(delay);
          lastFailure = {
            ok: false,
            outcome: aborted ? 'timeout' : 'error',
            detail: aborted
              ? `Request timed out after ${config.timeout_ms}ms.`
              : `Provider request failed: ${safeDetail(errorMessage(error), secrets)}`,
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
            : `Provider request failed (${status || 'network'}): ${safeDetail(errorMessage(error), secrets)}`,
          cause: 'provider',
          attempts
        };
      }
    }
  }

  return lastFailure;
}

/**
 * Sends one structured-output request through the configured providers in
 * order. Rate limits and outages cause a fallback; paid models are never
 * selected silently. The returned status explains every provider decision.
 */
export async function completeStructured<T>(options: CompleteOptions<T>): Promise<AICompletion<T>> {
  const { config } = options;
  if (!config.enabled) {
    return {
      ok: false,
      status: {
        enabled: false,
        used: false,
        detail: 'AI review is disabled in configuration.',
        providers: []
      }
    };
  }

  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const specs = specsFor(config, options.apiKeyInput, env);
  const statuses: ProviderStatus[] = [];

  for (const spec of specs) {
    if (!spec.apiKey) {
      statuses.push({
        provider: spec.name,
        outcome: 'missing_api_key',
        detail: `No API key found. Set ${spec.keyEnvName} or pass the ai_api_key input.`,
        cause: 'configuration'
      });
      continue;
    }
    if (!spec.baseUrl) {
      statuses.push({
        provider: spec.name,
        outcome: 'error',
        detail: 'No base URL is configured for this custom provider.',
        cause: 'configuration'
      });
      continue;
    }

    const resolved = await resolveModel(spec, config, fetchImpl);
    if (!resolved.ok) {
      statuses.push(resolved.status);
      continue;
    }

    let lastOutcome: ProviderStatus | null = null;
    let attemptTotal = 0;
    for (let structuredAttempt = 0; structuredAttempt <= config.structured_retries; structuredAttempt += 1) {
      const user =
        structuredAttempt === 0
          ? options.user
          : `${options.user}\n\nYour previous answer was rejected by the output validator. Error: ${lastOutcome?.detail ?? 'invalid output'}\nReturn only a corrected JSON object that matches the schema. Do not add prose or code fences.`;
      const chat = await callChat({
        spec,
        model: resolved.model,
        config,
        system: options.system,
        user,
        fetchImpl,
        sleepFn,
        logger: options.logger
      });
      attemptTotal += chat.ok ? 1 : chat.attempts;
      if (!chat.ok) {
        statuses.push({
          provider: spec.name,
          model: resolved.model,
          outcome: chat.outcome,
          detail: chat.detail,
          attempts: chat.attempts,
          cause: chat.cause
        });
        if (chat.outcome === 'rate_limited' || chat.outcome === 'error' || chat.outcome === 'timeout' || chat.cause === 'configuration') {
          lastOutcome = null;
          break;
        }
        lastOutcome = null;
        break;
      }

      try {
        const parsed = extractJsonObject(chat.text);
        const value = options.validate(parsed);
        statuses.push({
          provider: spec.name,
          model: resolved.model,
          outcome: 'success',
          ...(resolved.detail ? { detail: resolved.detail } : {}),
          attempts: attemptTotal,
          cause: 'provider'
        });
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
        statuses.push({
          provider: spec.name,
          model: resolved.model,
          outcome: 'invalid_response',
          detail: `Structured output validation failed: ${validationMessage}`,
          attempts: attemptTotal,
          cause: 'protocol'
        });
        lastOutcome = statuses[statuses.length - 1] ?? null;
        if (structuredAttempt < config.structured_retries) continue;
      }
    }
    if (lastOutcome) continue;
  }

  return {
    ok: false,
    status: {
      enabled: true,
      used: false,
      detail:
        'No configured AI provider produced a valid response. Deterministic analysis and checks still ran. Provider rate limits, outages, model availability, and account policies are outside PRØTOCOL\'s control.',
      providers: statuses
    }
  };
}

export function describeAIStatus(status: AIStatus): string {
  if (!status.enabled) return 'AI disabled';
  if (status.used) return 'AI available';
  return status.providers.some((provider) => provider.outcome === 'rate_limited')
    ? 'AI unavailable (provider rate limit)'
    : 'AI unavailable';
}
