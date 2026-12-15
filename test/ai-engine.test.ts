import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AIConfig } from '../src/config.js';
import { defaultConfig } from '../src/config.js';
import { AIProviderManager, completeStructured } from '../src/ai/provider.js';
import { startFakeAI } from './helpers/fake-ai.js';

function config(overrides: Partial<AIConfig> = {}): AIConfig {
  return {
    ...defaultConfig().pull_requests.ai,
    priority: [],
    fallback: [],
    max_retries: 0,
    structured_retries: 0,
    max_retry_delay_ms: 100,
    timeout_ms: 5_000,
    ...overrides
  };
}

const VALID = JSON.stringify({ ok: true });

test('provider health is tracked within a run, caching prevents duplicate requests, and fallback_behavior fail stops after the first failure', async () => {
  const primary = await startFakeAI({
    models: [{ id: 'test/free-model', pricing: { prompt: '0', completion: '0' } }],
    onChat: () => ({
      status: 429,
      headers: { 'Retry-After': '120' },
      raw: { error: { message: 'limited' } }
    })
  });
  const fallback = await startFakeAI({
    models: [{ id: 'llama-3.3-70b-versatile' }],
    onChat: () => ({ content: VALID })
  });
  const cacheServer = await startFakeAI({ onChat: () => ({ content: VALID }) });
  try {
    const env = {
      OPENROUTER_API_KEY: 'or-key',
      GROQ_API_KEY: 'groq-key',
      PROTOCOL_OPENROUTER_BASE_URL: primary.baseUrl,
      PROTOCOL_GROQ_BASE_URL: fallback.baseUrl
    };
    const manager = new AIProviderManager({ env });
    const sharedConfig = config({ provider: 'openrouter', fallback: ['groq'], max_retries: 0 });
    const first = await manager.complete({
      config: sharedConfig,
      system: 'system',
      user: 'first',
      validate: (value) => value as { ok: boolean }
    });
    assert.equal(first.ok, true);
    assert.equal(first.provider, 'groq');
    assert.equal(primary.ai.chatBodies.length, 1);
    assert.equal(manager.providerHealth().openrouter?.outcome, 'rate_limited');

    const second = await manager.complete({
      config: sharedConfig,
      system: 'system',
      user: 'second',
      validate: (value) => value as { ok: boolean }
    });
    assert.equal(second.ok, true);
    assert.equal(primary.ai.chatBodies.length, 1, 'the unhealthy provider is skipped later in the same run');
    assert.deepEqual(
      second.status.providers.map((item) => item.outcome),
      ['not_attempted', 'success']
    );

    const failFast = await completeStructured({
      config: config({
        provider: 'openrouter',
        fallback: ['groq'],
        max_retries: 0,
        fallback_behavior: 'fail'
      }),
      env,
      system: 'system',
      user: 'fail fast',
      validate: (value) => value
    });
    assert.equal(failFast.ok, false);
    assert.deepEqual(failFast.status.providers.map((item) => item.outcome), ['rate_limited']);
    assert.equal(fallback.ai.chatBodies.length, 2, 'only the earlier fallback call and the health test ran');

    const cacheEnv = {
      OPENROUTER_API_KEY: 'or-key',
      PROTOCOL_OPENROUTER_BASE_URL: cacheServer.baseUrl
    };
    const cacheManager = new AIProviderManager({ env: cacheEnv });
    const cacheConfig = config({ model: 'test/free-model:free' });
    const request = {
      config: cacheConfig,
      system: 'system',
      user: 'same request',
      validate: (value: unknown) => value as { ok: boolean }
    };
    const cachedFirst = await cacheManager.complete(request);
    const cachedSecond = await cacheManager.complete(request);
    assert.equal(cachedFirst.ok, true);
    assert.equal(cachedSecond.ok, true);
    assert.equal(cachedSecond.cached, true);
    assert.match(String(cachedSecond.status.detail), /cached/i);
    assert.equal(cacheServer.ai.chatBodies.length, 1);

    const uncachedConfig = config({
      model: 'test/free-model:free',
      cache: { enabled: false, ttl_ms: 300_000, max_entries: 50 }
    });
    const uncached = await completeStructured({
      config: uncachedConfig,
      env: cacheEnv,
      system: 'system',
      user: 'same request',
      validate: (value) => value as { ok: boolean }
    });
    const uncachedAgain = await completeStructured({
      config: uncachedConfig,
      env: cacheEnv,
      system: 'system',
      user: 'same request',
      validate: (value) => value as { ok: boolean }
    });
    assert.equal(uncached.ok, true);
    assert.equal(uncachedAgain.ok, true);
    assert.equal(cacheServer.ai.chatBodies.length, 3);
  } finally {
    await primary.close();
    await fallback.close();
    await cacheServer.close();
  }
});

test('Retry-After, exponential backoff, bounded concurrency, and context limits are enforced', async () => {
  let calls = 0;
  const server = await startFakeAI({
    onChat: () => {
      calls += 1;
      if (calls === 1) return { status: 500, raw: { error: { message: 'temporary outage' } } };
      return { content: VALID };
    }
  });
  try {
    const waits: number[] = [];
    const retried = await completeStructured({
      config: config({ model: 'test/free-model:free', max_retries: 1, max_retry_delay_ms: 1_000 }),
      env: { OPENROUTER_API_KEY: 'key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value,
      sleepFn: async (ms) => {
        waits.push(ms);
      }
    });
    assert.equal(retried.ok, true);
    assert.equal(calls, 2);
    assert.deepEqual(waits, [500]);
  } finally {
    await server.close();
  }

  let rateCalls = 0;
  const rateServer = await startFakeAI({
    onChat: () => {
      rateCalls += 1;
      return rateCalls === 1
        ? { status: 429, raw: { error: { message: 'slow down' } } }
        : { content: VALID };
    }
  });
  try {
    const waits: number[] = [];
    const retried = await completeStructured({
      config: config({ model: 'test/free-model:free', max_retries: 1, max_retry_delay_ms: 1_000 }),
      env: { OPENROUTER_API_KEY: 'key', PROTOCOL_OPENROUTER_BASE_URL: rateServer.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value,
      sleepFn: async (ms) => {
        waits.push(ms);
      }
    });
    assert.equal(retried.ok, true);
    assert.equal(rateCalls, 2);
    assert.deepEqual(waits, [500]);
  } finally {
    await rateServer.close();
  }

  let active = 0;
  let maxActive = 0;
  const concurrencyServer = await startFakeAI({
    onChat: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
      return { content: VALID };
    }
  });
  try {
    const manager = new AIProviderManager({
      env: { OPENROUTER_API_KEY: 'key', PROTOCOL_OPENROUTER_BASE_URL: concurrencyServer.baseUrl }
    });
    const concurrencyConfig = config({ model: 'test/free-model:free', max_concurrency: 1 });
    const [a, b] = await Promise.all([
      manager.complete({
        config: concurrencyConfig,
        system: 'system',
        user: 'one',
        validate: (value) => value as { ok: boolean }
      }),
      manager.complete({
        config: concurrencyConfig,
        system: 'system',
        user: 'two',
        validate: (value) => value as { ok: boolean }
      })
    ]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(maxActive, 1);
  } finally {
    await concurrencyServer.close();
  }

  const contextServer = await startFakeAI({ onChat: () => ({ content: VALID }) });
  try {
    const result = await completeStructured({
      config: config({ model: 'test/free-model:free', max_context_chars: 2_000 }),
      env: { OPENROUTER_API_KEY: 'key', PROTOCOL_OPENROUTER_BASE_URL: contextServer.baseUrl },
      system: 'system',
      user: 'x'.repeat(5_000),
      validate: (value) => value
    });
    assert.equal(result.ok, true);
    const messages = (contextServer.ai.chatBodies[0]?.messages ?? []) as Array<Record<string, unknown>>;
    const userMessage = String(messages.find((message) => message.role === 'user')?.content ?? '');
    assert.equal(userMessage.length <= 2_000, true);
    assert.match(userMessage, /context truncated/);
  } finally {
    await contextServer.close();
  }
});

test('custom endpoints fail closed unless local or explicitly confirmed free', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ choices: [{ message: { content: VALID } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }) as unknown as typeof fetch;

  const blocked = await completeStructured({
    config: config({
      provider: 'custom',
      model: 'remote-model',
      base_url: 'https://ai.example.internal/v1'
    }),
    env: { PROTOCOL_AI_API_KEY: 'custom-key' },
    system: 'system',
    user: 'user',
    validate: (value) => value,
    fetchImpl
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status.providers[0]?.outcome, 'unverified_model_blocked');
  assert.equal(calls, 0);

  const confirmed = await completeStructured({
    config: config({
      provider: 'custom',
      model: 'remote-model',
      base_url: 'https://ai.example.internal/v1',
      providers: { custom: { free_confirmed: true } }
    }),
    env: { PROTOCOL_AI_API_KEY: 'custom-key' },
    system: 'system',
    user: 'user',
    validate: (value) => value as { ok: boolean },
    fetchImpl
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.provider, 'custom');
  assert.equal(confirmed.model, 'remote-model');
  assert.match(String(confirmed.status.providers[0]?.detail), /confirmed free/i);
  assert.equal(calls, 1);
});
