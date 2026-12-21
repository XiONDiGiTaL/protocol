import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAction } from '../src/action.js';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.js';

function envFor(gh: FakeGitHub, stateDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    GITHUB_REPOSITORY: gh.owner + '/' + gh.repo,
    GITHUB_API_URL: gh.baseUrl,
    INPUT_GITHUB_TOKEN: gh.token,
    INPUT_MODE: 'app-health',
    PROTOCOL_STATE_DIR: stateDir,
    GITHUB_OUTPUT: path.join(stateDir, 'output.txt'),
    GITHUB_STEP_SUMMARY: path.join(stateDir, 'summary.md'),
    ...extra
  };
}

function appHealthEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    PROTOCOL_APP_ID_PRESENT: 'true',
    PROTOCOL_APP_PRIVATE_KEY_PRESENT: 'true',
    PROTOCOL_APP_TOKEN_OUTCOME: 'success',
    PROTOCOL_APP_SLUG: 'protocol-reviews',
    PROTOCOL_APP_INSTALLATION_ID: '12345',
    ...overrides
  };
}

async function readOutputs(stateDir: string): Promise<Record<string, string>> {
  const raw = await readFile(path.join(stateDir, 'output.txt'), 'utf8').catch(() => '');
  const outputs: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const index = line.indexOf('=');
    if (index > 0) outputs[line.slice(0, index)] = line.slice(index + 1);
  }
  return outputs;
}

async function readSummary(stateDir: string): Promise<string> {
  return readFile(path.join(stateDir, 'summary.md'), 'utf8');
}

test('manual App health check reports healthy setup and creates a neutral attribution check run', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-app-health-'));
  const ghServer = await startFakeGitHub((gh) => {
    gh.app = { id: 6325744, slug: 'protocol-reviews', name: 'PRØTOCOL Reviews' };
    gh.seedDefaultConfig('pull_requests:\n  ai:\n    enabled: false\n');
  });
  try {
    const result = await runAction({
      env: envFor(ghServer.gh, stateDir, appHealthEnv()),
      eventName: 'workflow_dispatch',
      eventPayload: {},
      sleepFn: async () => {}
    });
    assert.equal(result.mode, 'app-health');
    assert.equal(result.skipped, false);
    assert.equal(result.appHealth?.healthy, true);
    assert.equal(result.appHealth?.secrets.ok, true);
    assert.equal(result.appHealth?.token.created, true);
    assert.equal(result.appHealth?.installation.ok, true);
    assert.equal(result.appHealth?.permissions.ok, true);
    assert.equal(result.appHealth?.attribution.ok, true);
    assert.equal(result.appHealth?.attribution.actualBotLogin, 'protocol-reviews[bot]');
    const outputs = await readOutputs(stateDir);
    assert.equal(outputs.app_health_status, 'healthy');
    assert.equal(outputs.app_token_created, 'true');
    assert.equal(outputs.app_installation_verified, 'true');
    assert.equal(outputs.app_permissions_verified, 'true');
    assert.equal(outputs.app_bot_attribution, 'protocol-reviews[bot]');
    const summary = await readSummary(stateDir);
    assert.match(summary, /Overall: \*\*healthy\*\*/);
    assert.match(summary, /Token creation: created/);
    assert.match(summary, /Installation: verified/);
    assert.match(summary, /Permissions: verified/);
    assert.match(summary, /pull-requests: write/);
    assert.match(summary, /Bot attribution: verified.*protocol-reviews\[bot\]/);
    const checks = ghServer.gh.checkRuns.get(ghServer.gh.mainSha) ?? [];
    const healthCheck = checks.find((check) => check.name === 'PRØTOCOL / App Health Check');
    assert.ok(healthCheck, 'must create an attribution check run');
    assert.equal(healthCheck.conclusion, 'neutral');
    assert.equal((healthCheck.app as Record<string, unknown>).slug, 'protocol-reviews');
    const writes = ghServer.gh.requestLog.filter((request) => request.method !== 'GET');
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.path, '/repos/' + ghServer.gh.owner + '/' + ghServer.gh.repo + '/check-runs');
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('App health check fails clearly when App secrets are missing and makes no API writes', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-app-health-secrets-'));
  const ghServer = await startFakeGitHub((gh) => {
    gh.app = { id: 6325744, slug: 'protocol-reviews', name: 'PRØTOCOL Reviews' };
  });
  try {
    await assert.rejects(
      () =>
        runAction({
          env: envFor(
            ghServer.gh,
            stateDir,
            appHealthEnv({
              PROTOCOL_APP_ID_PRESENT: 'false',
              PROTOCOL_APP_PRIVATE_KEY_PRESENT: 'true',
              PROTOCOL_APP_TOKEN_OUTCOME: 'skipped',
              PROTOCOL_APP_SLUG: '',
              PROTOCOL_APP_INSTALLATION_ID: ''
            })
          ),
          eventName: 'workflow_dispatch',
          eventPayload: {}
        }),
      /App health check failed/
    );
    const outputs = await readOutputs(stateDir);
    assert.equal(outputs.app_health_status, 'unhealthy');
    assert.equal(outputs.app_token_created, 'false');
    assert.equal(outputs.app_installation_verified, 'false');
    assert.equal(outputs.app_permissions_verified, 'false');
    assert.equal(outputs.app_bot_attribution, 'not_verified');
    const summary = await readSummary(stateDir);
    assert.match(summary, /PROTOCOL_APP_ID.*missing/);
    assert.match(summary, /PROTOCOL_APP_PRIVATE_KEY.*present/);
    assert.match(summary, /Token creation: skipped/);
    assert.match(summary, /Installation: not checked/);
    assert.match(summary, /Permissions: not checked/);
    assert.match(summary, /Bot attribution: not checked/);
    assert.equal(ghServer.gh.requestLog.length, 0);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('App health check reports token creation failure without probing the repository', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-app-health-token-'));
  const ghServer = await startFakeGitHub((gh) => {
    gh.app = { id: 6325744, slug: 'protocol-reviews', name: 'PRØTOCOL Reviews' };
  });
  try {
    await assert.rejects(
      () =>
        runAction({
          env: envFor(
            ghServer.gh,
            stateDir,
            appHealthEnv({
              PROTOCOL_APP_TOKEN_OUTCOME: 'failure',
              PROTOCOL_APP_SLUG: '',
              PROTOCOL_APP_INSTALLATION_ID: ''
            })
          ),
          eventName: 'workflow_dispatch',
          eventPayload: {}
        }),
      /App health check failed/
    );
    const outputs = await readOutputs(stateDir);
    assert.equal(outputs.app_health_status, 'unhealthy');
    assert.equal(outputs.app_token_created, 'false');
    assert.equal(outputs.app_bot_attribution, 'not_verified');
    const summary = await readSummary(stateDir);
    assert.match(summary, /Token creation: failed/);
    assert.match(summary, /Create PRØTOCOL GitHub App token/);
    assert.equal(ghServer.gh.requestLog.length, 0);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('App health check reports an installation that does not include the repository', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-app-health-installation-'));
  const ghServer = await startFakeGitHub((gh) => {
    gh.app = { id: 6325744, slug: 'protocol-reviews', name: 'PRØTOCOL Reviews' };
    gh.seedDefaultConfig('pull_requests:\n  ai:\n    enabled: false\n');
    gh.installationRepositories = [{ full_name: 'another/repository' }];
  });
  try {
    await assert.rejects(
      () =>
        runAction({
          env: envFor(ghServer.gh, stateDir, appHealthEnv()),
          eventName: 'workflow_dispatch',
          eventPayload: {}
        }),
      /App health check failed/
    );
    const outputs = await readOutputs(stateDir);
    assert.equal(outputs.app_health_status, 'unhealthy');
    assert.equal(outputs.app_token_created, 'true');
    assert.equal(outputs.app_installation_verified, 'false');
    assert.equal(outputs.app_permissions_verified, 'true');
    assert.equal(outputs.app_bot_attribution, 'protocol-reviews[bot]');
    const summary = await readSummary(stateDir);
    assert.match(summary, /Installation: failed/);
    assert.match(summary, /does not list/);
    assert.equal(ghServer.gh.requestLog.filter((request) => request.method === 'POST').length, 1);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('App health check reports a denied permission probe and still records attribution', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-app-health-permission-'));
  const ghServer = await startFakeGitHub((gh) => {
    gh.app = { id: 6325744, slug: 'protocol-reviews', name: 'PRØTOCOL Reviews' };
    gh.seedDefaultConfig('pull_requests:\n  ai:\n    enabled: false\n');
    gh.failRoute('GET', '/repos/' + gh.owner + '/' + gh.repo + '/labels', 403);
  });
  try {
    await assert.rejects(
      () =>
        runAction({
          env: envFor(ghServer.gh, stateDir, appHealthEnv()),
          eventName: 'workflow_dispatch',
          eventPayload: {}
        }),
      /App health check failed/
    );
    const outputs = await readOutputs(stateDir);
    assert.equal(outputs.app_health_status, 'unhealthy');
    assert.equal(outputs.app_installation_verified, 'true');
    assert.equal(outputs.app_permissions_verified, 'false');
    assert.equal(outputs.app_bot_attribution, 'protocol-reviews[bot]');
    const summary = await readSummary(stateDir);
    assert.match(summary, /Permissions: failed/);
    assert.match(summary, /labels.*HTTP 403/);
    assert.equal(ghServer.gh.requestLog.filter((request) => request.method === 'POST').length, 1);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('App health check reports wrong bot attribution from the check run response', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-app-health-attribution-'));
  const ghServer = await startFakeGitHub((gh) => {
    gh.seedDefaultConfig('pull_requests:\n  ai:\n    enabled: false\n');
  });
  try {
    await assert.rejects(
      () =>
        runAction({
          env: envFor(ghServer.gh, stateDir, appHealthEnv()),
          eventName: 'workflow_dispatch',
          eventPayload: {}
        }),
      /App health check failed/
    );
    const outputs = await readOutputs(stateDir);
    assert.equal(outputs.app_health_status, 'unhealthy');
    assert.equal(outputs.app_token_created, 'true');
    assert.equal(outputs.app_installation_verified, 'true');
    assert.equal(outputs.app_permissions_verified, 'true');
    assert.equal(outputs.app_bot_attribution, 'github-actions[bot]');
    const summary = await readSummary(stateDir);
    assert.match(summary, /Bot attribution: failed/);
    assert.match(summary, /attributed to.*github-actions.*expected.*protocol-reviews/);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('App health check skips non-manual events', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-app-health-skip-'));
  const ghServer = await startFakeGitHub();
  try {
    const result = await runAction({
      env: envFor(ghServer.gh, stateDir, appHealthEnv()),
      eventName: 'push',
      eventPayload: {}
    });
    assert.equal(result.mode, 'skip');
    assert.equal(result.skipped, true);
    assert.match(result.reason ?? '', /workflow_dispatch/);
    assert.equal(ghServer.gh.requestLog.length, 0);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
