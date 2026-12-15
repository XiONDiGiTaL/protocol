import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AIConfig } from '../src/config.js';
import { defaultConfig } from '../src/config.js';
import { completeStructured } from '../src/ai/provider.js';
import { startFakeAI, chatPrompt } from './helpers/fake-ai.js';

function config(overrides: Partial<AIConfig> = {}): AIConfig {
  return {
    ...defaultConfig().pull_requests.ai,
    fallback: [],
    max_retries: 0,
    structured_retries: 0,
    max_retry_delay_ms: 100,
    timeout_ms: 5_000,
    ...overrides
  };
}

const VALID = JSON.stringify({ ok: true });

test('OpenRouter auto selects a free model and never a paid one', async () => {
  const server = await startFakeAI({
    models: [
      { id: 'paid/model', pricing: { prompt: '0.001', completion: '0.002' }, context_length: 200_000 },
      { id: 'test/free-model', pricing: { prompt: '0', completion: '0' }, context_length: 64_000 }
    ],
    onChat: () => ({ content: VALID })
  });
  try {
    const result = await completeStructured({
      config: config(),
      env: { OPENROUTER_API_KEY: 'or-key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value as { ok: boolean }
    });
    assert.equal(result.ok, true);
    assert.equal(result.provider, 'openrouter');
    assert.equal(result.model, 'test/free-model');
    assert.equal(server.ai.chatBodies[0]?.model, 'test/free-model');
    assert.equal(result.status.providers[0]?.outcome, 'success');
    assert.match(String(result.status.providers[0]?.detail), /free/i);
  } finally {
    await server.close();
  }
});

test('OpenRouter auto refuses to select a model when no free model exists', async () => {
  const server = await startFakeAI({
    models: [{ id: 'paid/only-model', pricing: { prompt: '0.001', completion: '0.002' }, context_length: 200_000 }]
  });
  try {
    const result = await completeStructured({
      config: config(),
      env: { OPENROUTER_API_KEY: 'or-key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(result.ok, false);
    assert.equal(result.status.providers[0]?.outcome, 'no_free_model');
    assert.equal(result.status.providers[0]?.cause, 'provider');
    assert.equal(server.ai.chatBodies.length, 0);
  } finally {
    await server.close();
  }
});

test('explicit paid models are blocked unless allow_paid_models is true', async () => {
  const server = await startFakeAI({
    models: [{ id: 'paid/model', pricing: { prompt: '0.001', completion: '0.002' }, context_length: 64_000 }],
    onChat: () => ({ content: VALID })
  });
  try {
    const blocked = await completeStructured({
      config: config({ model: 'paid/model', allow_paid_models: false }),
      env: { OPENROUTER_API_KEY: 'or-key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status.providers[0]?.outcome, 'paid_model_blocked');
    assert.equal(server.ai.chatBodies.length, 0);

    const allowed = await completeStructured({
      config: config({ model: 'paid/model', allow_paid_models: true }),
      env: { OPENROUTER_API_KEY: 'or-key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.model, 'paid/model');
    assert.match(String(allowed.status.providers[0]?.detail), /explicit paid model/i);
  } finally {
    await server.close();
  }
});

test('rate limits fall back to another provider without waiting or bypassing limits', async () => {
  const primary = await startFakeAI({
    models: [{ id: 'primary/free', pricing: { prompt: '0', completion: '0' }, context_length: 32_000 }],
    onChat: () => ({ status: 429, headers: { 'Retry-After': '120' }, raw: { error: { message: 'rate limited' } } })
  });
  const fallback = await startFakeAI({
    models: [{ id: 'llama-3.3-70b-versatile' }, { id: 'unknown/new-model' }],
    onChat: () => ({ content: VALID })
  });
  const waits: number[] = [];
  try {
    const result = await completeStructured({
      config: config({ provider: 'openrouter', fallback: ['groq'], max_retry_delay_ms: 100 }),
      env: {
        OPENROUTER_API_KEY: 'or-key',
        GROQ_API_KEY: 'groq-key',
        PROTOCOL_OPENROUTER_BASE_URL: primary.baseUrl,
        PROTOCOL_GROQ_BASE_URL: fallback.baseUrl
      },
      system: 'system',
      user: 'user',
      validate: (value) => value as { ok: boolean },
      sleepFn: async (ms) => {
        waits.push(ms);
      }
    });
    assert.equal(result.ok, true);
    assert.equal(result.provider, 'groq');
    assert.equal(result.model, 'llama-3.3-70b-versatile');
    assert.deepEqual(waits, [], 'a wait beyond the configured local limit is not attempted');
    assert.deepEqual(result.status.providers.map((item) => item.outcome), ['rate_limited', 'success']);
    assert.equal(result.status.providers[0]?.cause, 'provider');
    assert.equal(fallback.ai.chatBodies[0]?.model, 'llama-3.3-70b-versatile');
    assert.equal(primary.ai.requests[0]?.headers.authorization, 'Bearer or-key');
    assert.equal(fallback.ai.requests[0]?.headers.authorization, 'Bearer groq-key');
  } finally {
    await primary.close();
    await fallback.close();
  }
});

test('a short Retry-After is honored before retrying the same provider', async () => {
  let calls = 0;
  const server = await startFakeAI({
    onChat: () => {
      calls += 1;
      return calls === 1
        ? { status: 429, headers: { 'Retry-After': '0' }, raw: { error: { message: 'slow down' } } }
        : { content: VALID };
    }
  });
  const waits: number[] = [];
  try {
    const result = await completeStructured({
      config: config({ model: 'test/free-model', max_retries: 2, max_retry_delay_ms: 1_000 }),
      env: { OPENROUTER_API_KEY: 'key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value,
      sleepFn: async (ms) => {
        waits.push(ms);
      }
    });
    assert.equal(result.ok, true);
    assert.equal(calls, 2);
    assert.deepEqual(waits, [0]);
  } finally {
    await server.close();
  }
});

test('invalid structured output is retried with a repair instruction', async () => {
  let calls = 0;
  const server = await startFakeAI({
    onChat: () => {
      calls += 1;
      return { content: calls === 1 ? 'this is not JSON' : VALID };
    }
  });
  try {
    const result = await completeStructured({
      config: config({ structured_retries: 1 }),
      env: { OPENROUTER_API_KEY: 'key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user task',
      validate: (value) => value as { ok: boolean }
    });
    assert.equal(result.ok, true);
    assert.equal(server.ai.chatBodies.length, 2);
    assert.match(chatPrompt(server.ai.chatBodies[1]!), /previous answer was rejected/);
    assert.deepEqual(result.status.providers.map((item) => item.outcome), ['invalid_response', 'success']);
    assert.equal(result.status.providers[0]?.cause, 'protocol');
  } finally {
    await server.close();
  }
});

test('persistently invalid structured output fails without breaking callers', async () => {
  const server = await startFakeAI({ onChat: () => ({ content: 'still not JSON' }) });
  try {
    const result = await completeStructured({
      config: config({ structured_retries: 1 }),
      env: { OPENROUTER_API_KEY: 'key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(result.ok, false);
    assert.equal(result.status.used, false);
    assert.ok(result.status.providers.every((item) => item.outcome === 'invalid_response'));
    assert.match(result.status.detail ?? '', /Provider rate limits, outages, model availability/);
  } finally {
    await server.close();
  }
});

test('response_format is removed when a provider rejects JSON mode', async () => {
  const server = await startFakeAI({
    onChat: (body) =>
      body.response_format
        ? { status: 400, raw: { error: { message: 'response_format json_object is not supported by this model' } } }
        : { content: VALID }
  });
  try {
    const result = await completeStructured({
      config: config({ max_retries: 1 }),
      env: { OPENROUTER_API_KEY: 'key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(result.ok, true);
    assert.equal(server.ai.chatBodies.length, 2);
    assert.equal(server.ai.chatBodies[0]?.response_format !== undefined, true);
    assert.equal(server.ai.chatBodies[1]?.response_format, undefined);
  } finally {
    await server.close();
  }
});

test('provider timeouts are reported clearly', async () => {
  const server = await startFakeAI({
    onChat: async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { content: VALID };
    }
  });
  try {
    const result = await completeStructured({
      config: config({ timeout_ms: 40, max_retries: 0 }),
      env: { OPENROUTER_API_KEY: 'key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(result.ok, false);
    assert.ok(result.status.providers.some((item) => item.outcome === 'timeout'));
    assert.match(result.status.providers.find((item) => item.outcome === 'timeout')?.detail ?? '', /timed out/);
  } finally {
    await server.close();
  }
});

test('missing keys are reported as configuration statuses without attempts', async () => {
  const result = await completeStructured({
    config: config({ provider: 'openrouter', fallback: ['groq'] }),
    env: {},
    system: 'system',
    user: 'user',
    validate: (value) => value
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.status.providers.map((item) => item.outcome), ['missing_api_key', 'missing_api_key']);
  assert.ok(result.status.providers.every((item) => item.cause === 'configuration'));
  assert.equal(result.status.used, false);
});

test('authentication failures never echo the API key', async () => {
  const secretKey = 'super-secret-ai-key-12345';
  const server = await startFakeAI({
    onChat: () => ({ status: 401, raw: { error: { message: `Incorrect API key provided: ${secretKey}` } } })
  });
  try {
    const result = await completeStructured({
      config: config(),
      env: { OPENROUTER_API_KEY: secretKey, PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(result.ok, false);
    assert.equal(result.status.providers[0]?.outcome, 'error');
    assert.match(result.status.providers[0]?.detail ?? '', /Authentication or access denied/);
    assert.ok(!JSON.stringify(result.status).includes(secretKey));
  } finally {
    await server.close();
  }
});

test('custom providers require an explicit model and work with an OpenAI-compatible endpoint', async () => {
  const server = await startFakeAI({
    models: [{ id: 'auto-model' }],
    onChat: () => ({ content: VALID })
  });
  try {
    const auto = await completeStructured({
      config: config({ provider: 'custom', model: 'auto', base_url: server.baseUrl }),
      env: { PROTOCOL_AI_API_KEY: 'custom-key' },
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(auto.ok, false);
    assert.equal(auto.status.providers[0]?.outcome, 'no_free_model');
    assert.equal(server.ai.chatBodies.length, 0);

    const explicit = await completeStructured({
      config: config({ provider: 'custom', model: 'local-model', base_url: server.baseUrl }),
      env: { PROTOCOL_AI_API_KEY: 'custom-key' },
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(explicit.ok, true);
    assert.equal(explicit.provider, 'custom');
    assert.equal(server.ai.chatBodies[0]?.model, 'local-model');
  } finally {
    await server.close();
  }
});
