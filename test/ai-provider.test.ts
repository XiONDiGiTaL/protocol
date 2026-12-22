import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AIConfig } from '../src/config.js';
import { defaultConfig } from '../src/config.js';
import { AIProviderManager, completeStructured } from '../src/ai/provider.js';
import { startFakeAI, chatPrompt } from './helpers/fake-ai.js';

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

test('explicit paid models are always blocked in free-only mode', async () => {
  const server = await startFakeAI({
    models: [{ id: 'paid/model', pricing: { prompt: '0.001', completion: '0.002' }, context_length: 64_000 }],
    onChat: () => ({ content: VALID })
  });
  try {
    for (const allowPaid of [false, true]) {
      const blocked = await completeStructured({
        config: config({ model: 'paid/model', allow_paid_models: allowPaid }),
        env: { OPENROUTER_API_KEY: 'or-key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
        system: 'system',
        user: 'user',
        validate: (value) => value
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.status.providers[0]?.outcome, 'paid_model_blocked');
      assert.match(String(blocked.status.providers[0]?.detail), /not free/i);
    }
    assert.equal(server.ai.chatBodies.length, 0);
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

test('empty NVIDIA completions caused by reasoning token exhaustion report the token limit', async () => {
  const server = await startFakeAI({
    models: [{ id: 'nvidia/nemotron-3.5-lightning-30b-a3b' }],
    onChat: () => ({
      raw: {
        choices: [
          {
            message: { role: 'assistant', content: '', reasoning_content: 'long reasoning' },
            finish_reason: 'length'
          }
        ],
        usage: {
          prompt_tokens: 7385,
          completion_tokens: 6000,
          completion_tokens_details: { reasoning_tokens: 6000 }
        }
      }
    })
  });
  try {
    const result = await completeStructured({
      config: config({
        provider: 'nvidia',
        model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
        priority: ['nvidia'],
        fallback: [],
        fallback_behavior: 'fail',
        max_output_tokens: 6000
      }),
      env: { NVIDIA_API_KEY: 'nv-test-key', PROTOCOL_NVIDIA_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(result.ok, false);
    assert.equal(result.status.providers[0]?.outcome, 'invalid_response');
    assert.equal(result.status.providers[0]?.cause, 'provider');
    assert.match(String(result.status.providers[0]?.detail), /token limit/i);
    assert.match(String(result.status.providers[0]?.detail), /6000 reasoning tokens/i);
    assert.match(String(result.status.providers[0]?.detail), /Increase max_output_tokens/i);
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

test('OpenRouter free model router is sent directly without a model list lookup', async () => {
  const server = await startFakeAI({
    modelsStatus: 500,
    onChat: () => ({ content: VALID })
  });
  try {
    const result = await completeStructured({
      config: config({ model: 'openrouter/free' }),
      env: { OPENROUTER_API_KEY: 'or-key', PROTOCOL_OPENROUTER_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'user',
      validate: (value) => value as { ok: boolean }
    });
    assert.equal(result.ok, true);
    assert.equal(result.provider, 'openrouter');
    assert.equal(result.model, 'openrouter/free');
    assert.equal(server.ai.chatBodies[0]?.model, 'openrouter/free');
    assert.equal(server.ai.requests.some((request) => request.path.endsWith('/models')), false);
  } finally {
    await server.close();
  }
});

test('Groq explicit free-tier model must be known and available', async () => {
  const server = await startFakeAI({
    models: [{ id: 'llama-3.3-70b-versatile' }, { id: 'not-free/unknown' }],
    onChat: () => ({ content: VALID })
  });
  const env = {
    GROQ_API_KEY: 'groq-key',
    PROTOCOL_GROQ_BASE_URL: server.baseUrl
  };
  try {
    const ok = await completeStructured({
      config: config({ provider: 'groq', model: 'llama-3.3-70b-versatile' }),
      env,
      system: 'system',
      user: 'user',
      validate: (value) => value as { ok: boolean }
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.provider, 'groq');
    assert.equal(ok.model, 'llama-3.3-70b-versatile');

    const unknown = await completeStructured({
      config: config({ provider: 'groq', model: 'not-free/unknown' }),
      env,
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status.providers[0]?.outcome, 'paid_model_blocked');
    assert.match(String(unknown.status.providers[0]?.detail), /known free-tier Groq model list/);

    const unavailable = await completeStructured({
      config: config({ provider: 'groq', model: 'openai/gpt-oss-20b' }),
      env,
      system: 'system',
      user: 'user',
      validate: (value) => value
    });
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.status.providers[0]?.outcome, 'model_unavailable');
    assert.equal(server.ai.chatBodies.length, 1);
  } finally {
    await server.close();
  }
});

test('NVIDIA free-only model checks select a known free endpoint and block unverified models', async () => {
  const server = await startFakeAI({
    models: [
      { id: 'nvidia/new-unverified-model' },
      { id: 'qwen/qwen4-35b-a3b' },
      { id: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
      { id: 'poolside/laguna-xs-2.1' },
      { id: 'moonshotai/kimi-k3.1-pro' }
    ],
    onChat: () => ({ content: VALID })
  });
  const env = {
    NVIDIA_API_KEY: 'nvidia-key',
    PROTOCOL_NVIDIA_BASE_URL: server.baseUrl
  };
  try {
    const auto = await completeStructured({
      config: config({ provider: 'nvidia' }),
      env,
      system: 'system',
      user: 'nvidia auto',
      validate: (value) => value as { ok: boolean }
    });
    assert.equal(auto.ok, true);
    assert.equal(auto.provider, 'nvidia');
    assert.equal(auto.model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    assert.equal(server.ai.chatBodies[0]?.model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    assert.equal(server.ai.requests[0]?.headers.authorization, 'Bearer nvidia-key');
    const chatRequest = server.ai.requests.find((request) => request.path.endsWith('/chat/completions'));
    assert.equal(chatRequest?.headers['user-agent'], 'PROTOCOL/1.0');
    assert.ok(
      Object.values(chatRequest?.headers ?? {}).every((value) =>
        String(value).split('').every((character) => character.charCodeAt(0) < 128)
      )
    );
    assert.equal(auto.status.providers[0]?.outcome, 'success');
    assert.match(String(auto.status.providers[0]?.detail), /NVIDIA free-endpoint/i);

    const blocked = await completeStructured({
      config: config({ provider: 'nvidia', model: 'nvidia/new-unverified-model' }),
      env,
      system: 'system',
      user: 'nvidia unknown',
      validate: (value) => value
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status.providers[0]?.outcome, 'paid_model_blocked');
    assert.match(String(blocked.status.providers[0]?.detail), /known NVIDIA free-endpoint model list/);

    // Qwen4 is listed on this account but is a Partner Endpoint, not a Free Endpoint.
    // Free-only enforcement must reject it instead of treating account availability as free access.
    const partnerOnly = await completeStructured({
      config: config({ provider: 'nvidia', model: 'qwen/qwen4-35b-a3b' }),
      env,
      system: 'system',
      user: 'nvidia partner only',
      validate: (value) => value
    });
    assert.equal(partnerOnly.ok, false);
    assert.equal(partnerOnly.status.providers[0]?.outcome, 'paid_model_blocked');
    assert.match(String(partnerOnly.status.providers[0]?.detail), /known NVIDIA free-endpoint model list/);

    const unavailable = await completeStructured({
      config: config({ provider: 'nvidia', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b' }),
      env,
      system: 'system',
      user: 'nvidia unavailable',
      validate: (value) => value
    });
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.status.providers[0]?.outcome, 'model_unavailable');

    const noKey = await completeStructured({
      config: config({ provider: 'nvidia' }),
      env: { PROTOCOL_NVIDIA_BASE_URL: server.baseUrl },
      system: 'system',
      user: 'nvidia no key',
      validate: (value) => value
    });
    assert.equal(noKey.ok, false);
    assert.equal(noKey.status.providers[0]?.outcome, 'missing_api_key');
    assert.match(String(noKey.status.providers[0]?.detail), /NVIDIA_API_KEY/);
    assert.equal(server.ai.chatBodies.length, 1);

    server.ai.models = [{ id: 'nvidia/new-unverified-model' }];
    const noFree = await completeStructured({
      config: config({ provider: 'nvidia' }),
      env,
      system: 'system',
      user: 'nvidia no free',
      validate: (value) => value
    });
    assert.equal(noFree.ok, false);
    assert.equal(noFree.status.providers[0]?.outcome, 'no_free_model');

    server.ai.modelsStatus = 500;
    const listFailure = await completeStructured({
      config: config({ provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' }),
      env,
      system: 'system',
      user: 'nvidia list failure',
      validate: (value) => value
    });
    assert.equal(listFailure.ok, false);
    assert.equal(listFailure.status.providers[0]?.outcome, 'error');
    assert.match(String(listFailure.status.providers[0]?.detail), /Could not retrieve the NVIDIA model list/);
    assert.equal(server.ai.chatBodies.length, 1);
  } finally {
    await server.close();
  }
});

test('provider priority and provider-specific and per-operation models are respected', async () => {
  const openrouter = await startFakeAI({
    models: [{ id: 'test/free-model', pricing: { prompt: '0', completion: '0' } }],
    onChat: () => ({ content: VALID })
  });
  const groq = await startFakeAI({
    models: [{ id: 'openai/gpt-oss-20b' }],
    onChat: () => ({ content: VALID })
  });
  try {
    const env = {
      OPENROUTER_API_KEY: 'or-key',
      GROQ_API_KEY: 'groq-key',
      PROTOCOL_OPENROUTER_BASE_URL: openrouter.baseUrl,
      PROTOCOL_GROQ_BASE_URL: groq.baseUrl
    };
    const priorityResult = await completeStructured({
      config: config({
        provider: 'openrouter',
        fallback: ['groq'],
        priority: ['groq', 'openrouter'],
        providers: {
          groq: { model: 'openai/gpt-oss-20b' },
          openrouter: { model: 'test/free-model' }
        }
      }),
      env,
      system: 'system',
      user: 'priority',
      validate: (value) => value as { ok: boolean }
    });
    assert.equal(priorityResult.ok, true);
    assert.equal(priorityResult.provider, 'groq');
    assert.equal(priorityResult.model, 'openai/gpt-oss-20b');
    assert.equal(openrouter.ai.chatBodies.length, 0);

    const operationResult = await completeStructured({
      config: config({
        model: 'test/free-model:free',
        providers: { openrouter: { model: 'ignored/provider-free:free' } },
        operations: {
          ...defaultConfig().pull_requests.ai.operations,
          review: { enabled: true, model: 'operation-review:free' },
          issues: { enabled: true, model: 'operation-issues:free' }
        }
      }),
      env,
      system: 'system',
      user: 'operation',
      operation: 'issues',
      validate: (value) => value as { ok: boolean }
    });
    assert.equal(operationResult.ok, true);
    assert.equal(operationResult.model, 'operation-issues:free');
    assert.equal(openrouter.ai.chatBodies[0]?.model, 'operation-issues:free');

    const disabled = await completeStructured({
      config: config({
        model: 'test/free-model:free',
        operations: {
          ...defaultConfig().pull_requests.ai.operations,
          review: { enabled: false }
        }
      }),
      env,
      system: 'system',
      user: 'disabled',
      operation: 'review',
      validate: (value) => value
    });
    assert.equal(disabled.ok, false);
    assert.equal(disabled.status.enabled, false);
    assert.match(disabled.status.detail ?? '', /disabled/);
    assert.equal(openrouter.ai.chatBodies.length, 1);
  } finally {
    await openrouter.close();
    await groq.close();
  }
});
