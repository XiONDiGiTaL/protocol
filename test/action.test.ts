import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAction } from '../src/action.js';
import { Logger } from '../src/logger.js';
import { startFakeGitHub } from './helpers/fake-github.js';
import type { ProcessRunner } from '../src/static/semgrep.js';

function envFor(gh: { baseUrl: string; token: string; owner: string; repo: string }, stateDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    GITHUB_REPOSITORY: `${gh.owner}/${gh.repo}`,
    GITHUB_API_URL: gh.baseUrl,
    INPUT_GITHUB_TOKEN: gh.token,
    PROTOCOL_STATE_DIR: stateDir,
    GITHUB_OUTPUT: path.join(stateDir, 'output.txt'),
    GITHUB_STEP_SUMMARY: path.join(stateDir, 'summary.md'),
    ...extra
  };
}

const noSemgrep: ProcessRunner = async () => ({ stdout: '', stderr: 'not installed', exitCode: null, error: 'ENOENT' });

test('manual workflow_dispatch review works with default configuration and no AI key', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-action-manual-'));
  const ghServer = await startFakeGitHub((gh) => {
    gh.setContent('3e8197ac9c3bf5c359c7a68033a745c00fd95628', 'src/eval.ts', 'export function run(input: string) { return eval(input); }\n');
    gh.addPull({
      number: 1,
      title: 'Add dynamic evaluation',
      body: 'Adds an eval call.',
      baseSha: gh.mainSha,
      headSha: '3e8197ac9c3bf5c359c7a68033a745c00fd95628',
      files: [
        {
          filename: 'src/eval.ts',
          status: 'added',
          additions: 1,
          patch: '@@ -0,0 +1,1 @@\n+export function run(input: string) { return eval(input); }'
        }
      ]
    });
  });
  try {
    const result = await runAction({
      env: envFor(ghServer.gh, stateDir, { INPUT_MODE: 'review', INPUT_PR_NUMBER: '1' }),
      eventName: 'workflow_dispatch',
      eventPayload: { inputs: { mode: 'review', pr_number: '1' } },
      semgrepRunner: noSemgrep,
      sleepFn: async () => {}
    });
    assert.equal(result.mode, 'review');
    assert.equal(result.skipped, false);
    assert.ok(result.review);
    assert.equal(result.review.checkConclusion, 'failure');
    assert.equal(result.review.aiStatus?.used, false);
    assert.ok(result.review.aiStatus?.providers.every((provider) => provider.outcome === 'missing_api_key'));
    assert.equal(result.review.inlineComments, 1);
    assert.equal(ghServer.gh.reviews.get(1)?.length, 1);
    const body = ghServer.gh.reviews.get(1)?.[0]?.body ?? '';
    assert.match(body, /AI: unavailable for this run/);
    assert.match(body, /Deterministic finding/);
    assert.equal(ghServer.gh.reviewComments.get(1)?.[0]?.line, 1);
    assert.ok(ghServer.gh.requestLog.some((request) => request.path.endsWith('/pulls/1')));
    assert.ok(
      ghServer.gh.requestLog.some(
        (request) => request.path.endsWith('/contents/.github/protocol.yml') && request.query.ref === ghServer.gh.mainSha
      )
    );
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('invalid repository configuration fails before any review or issue write', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-action-config-'));
  const ghServer = await startFakeGitHub((gh) => {
    gh.seedDefaultConfig('issues:\n  existing_issues:\n    modify: true\n');
  });
  try {
    await assert.rejects(
      () =>
        runAction({
          env: envFor(ghServer.gh, stateDir),
          eventName: 'schedule',
          eventPayload: {}
        }),
      /Invalid \.github\/protocol\.yml: issues\.existing_issues\.modify/
    );
    assert.ok(ghServer.gh.requestLog.every((request) => request.method === 'GET'));
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('unsafe config paths, missing tokens, and invalid pull request numbers are rejected', async () => {
  await assert.rejects(
    () =>
      runAction({
        env: {
          GITHUB_REPOSITORY: 'XiONDiGiTaL/protocol',
          INPUT_GITHUB_TOKEN: '',
          INPUT_MODE: 'intelligence'
        },
        eventName: 'schedule',
        eventPayload: {}
      }),
    /github_token is required/
  );
  await assert.rejects(
    () =>
      runAction({
        env: {
          GITHUB_REPOSITORY: 'XiONDiGiTaL/protocol',
          INPUT_GITHUB_TOKEN: 'test-token',
          INPUT_CONFIG_PATH: '../outside.yml',
          INPUT_MODE: 'intelligence'
        },
        eventName: 'schedule',
        eventPayload: {}
      }),
    /config_path must be a relative repository path/
  );
  await assert.rejects(
    () =>
      runAction({
        env: {
          GITHUB_REPOSITORY: 'XiONDiGiTaL/protocol',
          INPUT_GITHUB_TOKEN: 'test-token',
          INPUT_MODE: 'review',
          INPUT_PR_NUMBER: '0'
        },
        eventName: 'workflow_dispatch',
        eventPayload: {}
      }),
    /pr_number must be a positive integer/
  );
});

test('all supported pull_request actions route to review and unsupported actions skip', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-action-pr-routing-'));
      const actions = ['opened', 'reopened', 'synchronize', 'ready_for_review', 'converted_to_draft', 'review_requested'] as const;
  const ghServer = await startFakeGitHub((gh) => {
    gh.seedDefaultConfig('pull_requests:\n  ai:\n    enabled: false\n  review:\n    semgrep:\n      enabled: false\nreactions:\n  enabled: false\n');
    actions.forEach((_, index) => {
      const number = index + 1;
      const headSha = (index + 1).toString(16).padStart(40, '0');
      gh.setContent(headSha, 'src/safe.ts', 'export const answer = 42;\n');
      gh.addPull({
        number,
        title: `Safe change ${number}`,
        body: 'A small safe change.',
        baseSha: gh.mainSha,
        headSha,
        files: [
          {
            filename: 'src/safe.ts',
            status: 'added',
            additions: 1,
            patch: '@@ -0,0 +1,1 @@\n+export const answer = 42;'
          }
        ]
      });
    });
  });
  try {
    for (const [index, action] of actions.entries()) {
      const number = index + 1;
      const headSha = (index + 1).toString(16).padStart(40, '0');
      const result = await runAction({
        env: envFor(ghServer.gh, stateDir),
        eventName: 'pull_request',
        eventPayload: {
          action,
          number,
          pull_request: {
            number,
            base: { sha: ghServer.gh.mainSha },
            head: { sha: headSha, repo: { full_name: `${ghServer.gh.owner}/${ghServer.gh.repo}` } }
          }
        },
        semgrepRunner: noSemgrep,
        sleepFn: async () => {},
        logger: new Logger({ level: 'silent' })
      });
      assert.equal(result.mode, 'review');
      assert.equal(result.skipped, false);
      assert.equal(result.review?.checkConclusion, 'success');
      assert.equal(ghServer.gh.reviews.get(number)?.length, 1);
    }
    const writesBeforeClosed = ghServer.gh.requestLog.filter((request) => request.method !== 'GET').length;
    const closed = await runAction({
      env: envFor(ghServer.gh, stateDir),
      eventName: 'pull_request',
      eventPayload: {
        action: 'closed',
        number: 1,
        pull_request: { number: 1, base: { sha: ghServer.gh.mainSha }, head: { sha: '52c6730845e8204c422ebb0e249d141158ee73fd' } }
      }
    });
    assert.equal(closed.skipped, true);
    assert.match(closed.reason ?? '', /not supported/);
    assert.equal(ghServer.gh.requestLog.filter((request) => request.method !== 'GET').length, writesBeforeClosed);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('review check-run permission failure is logged and the review still posts', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-action-check-permission-'));
  const logs: string[] = [];
  const ghServer = await startFakeGitHub((gh) => {
    gh.seedDefaultConfig('pull_requests:\n  ai:\n    enabled: false\n  review:\n    semgrep:\n      enabled: false\nreactions:\n  enabled: false\n');
    gh.setContent('a6bb8450f7489028118c86313494a59f6f739ba8', 'src/eval.ts', 'export function run(input: string) { return eval(input); }\n');
    gh.addPull({
      number: 1,
      title: 'Add dynamic evaluation',
      body: 'Adds an eval call.',
      baseSha: gh.mainSha,
      headSha: 'a6bb8450f7489028118c86313494a59f6f739ba8',
      files: [
        {
          filename: 'src/eval.ts',
          status: 'added',
          additions: 1,
          patch: '@@ -0,0 +1,1 @@\n+export function run(input: string) { return eval(input); }'
        }
      ]
    });
    gh.failCheckRunsStatus = 403;
  });
  try {
    const result = await runAction({
      env: envFor(ghServer.gh, stateDir),
      eventName: 'pull_request',
      eventPayload: {
        action: 'opened',
        number: 1,
        pull_request: { number: 1, base: { sha: ghServer.gh.mainSha }, head: { sha: 'a6bb8450f7489028118c86313494a59f6f739ba8' } }
      },
      semgrepRunner: noSemgrep,
      sleepFn: async () => {},
      logger: new Logger({ level: 'warn', sink: (line) => logs.push(line) })
    });
    assert.equal(result.mode, 'review');
    assert.equal(result.review?.checkConclusion, 'failure');
    assert.equal(ghServer.gh.reviews.get(1)?.length, 1);
    assert.equal((ghServer.gh.checkRuns.get('a6bb8450f7489028118c86313494a59f6f739ba8') ?? []).filter((check) => check.name === 'PRØTOCOL / Review').length, 0);
    assert.ok(
      logs.some(
        (line) =>
          line.includes('Could not create PRØTOCOL check run') &&
          line.includes('HTTP 403: Checks write permission required')
      )
    );
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('general.enabled false skips all work, and manual issue classification is rejected', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-action-disabled-'));
  const headSha = '2'.repeat(40);
  const ghServer = await startFakeGitHub((gh) => {
    gh.seedDefaultConfig('general:\n  enabled: false\n');
    gh.addPull({
      number: 1,
      title: 'Disabled review fixture',
      baseSha: gh.mainSha,
      headSha,
      files: []
    });
  });
  try {
    const disabled = await runAction({
      env: envFor(ghServer.gh, stateDir),
      eventName: 'pull_request_target',
      eventPayload: { action: 'opened', pull_request: { number: 1, base: { sha: ghServer.gh.mainSha }, head: { sha: headSha } } }
    });
    assert.equal(disabled.skipped, true);
    assert.match(disabled.reason ?? '', /disabled/);
    assert.ok(ghServer.gh.requestLog.every((request) => request.method === 'GET'));

    const before = ghServer.gh.requestLog.length;
    const manualIssues = await runAction({
      env: envFor(ghServer.gh, stateDir, { INPUT_MODE: 'issues' }),
      eventName: 'workflow_dispatch',
      eventPayload: { inputs: { mode: 'issues' } }
    });
    assert.equal(manualIssues.skipped, true);
    assert.match(manualIssues.reason ?? '', /issue classification is disabled/);
    assert.equal(ghServer.gh.requestLog.length, before);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
