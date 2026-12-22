import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAction } from '../src/action.js';
import { startPushMock, type MockFile, type PushMockServer } from './helpers/push-mock.js';
import {
  PUSH_ANALYSIS_VERSION,
  PUSH_CHECK_NAME,
  parsePushHistory,
  pushExternalId
} from '../src/push-report.js';

const A = '1'.repeat(40);
const B = '2'.repeat(40);
const C = '3'.repeat(40);
const D = '4'.repeat(40);
const E = '5'.repeat(40);
const F = '6'.repeat(40);
const G = '7'.repeat(40);

function pushEvent(before: string, after: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ref: 'refs/heads/main', before, after, forced: false, deleted: false, ...extra };
}

function configFor(options: {
  pushAi?: boolean;
  pushLines?: string;
  review?: string;
  aiBaseUrl?: string;
  aiLines?: string;
} = {}): string {
  const review =
    options.review ??
    `  review:\n    semgrep:\n      enabled: false\n    dependency_scan:\n      enabled: false\n`;
  const ai = options.aiBaseUrl
    ? `  ai:\n    enabled: true\n    provider: custom\n    model: test-free\n    allow_paid_models: false\n    free_only: true\n    priority: [custom]\n    base_url: ${options.aiBaseUrl}\n    api_key_env: PROTOCOL_AI_API_KEY\n    providers:\n      custom:\n        model: test-free\n        free_confirmed: true\n        api_key_env: PROTOCOL_AI_API_KEY\n${options.aiLines ?? ''}`
    : '';
  return `push_analysis:\n  repositories: [XiONDiGiTaL/protocol]\n  branches: [main]\n  fail_check_on: high\n  ai:\n    enabled: ${options.pushAi ? 'true' : 'false'}\n${options.pushLines ?? ''}pull_requests:\n${review}${ai}`;
}

async function runPushAction(
  mock: PushMockServer,
  stateDir: string,
  before: string,
  after: string,
  payloadExtra: Record<string, unknown> = {},
  envExtra: Record<string, string> = {}
): Promise<Awaited<ReturnType<typeof runAction>>> {
  return runAction({
    env: {
      GITHUB_REPOSITORY: 'XiONDiGiTaL/protocol',
      GITHUB_API_URL: mock.baseUrl,
      INPUT_GITHUB_TOKEN: mock.token,
      INPUT_MODE: 'push',
      GITHUB_OUTPUT: path.join(stateDir, 'output.txt'),
      GITHUB_STEP_SUMMARY: path.join(stateDir, 'summary.md'),
      ...envExtra
    },
    eventName: 'push',
    eventPayload: pushEvent(before, after, payloadExtra),
    sleepFn: async () => {}
  });
}

function outputsOf(run: { output?: unknown }): { title: string; summary: string; text: string; annotations?: Array<Record<string, unknown>> } {
  const output = (run.output ?? {}) as Record<string, unknown>;
  return {
    title: String(output.title ?? ''),
    summary: String(output.summary ?? ''),
    text: String(output.text ?? ''),
    ...(Array.isArray(output.annotations) ? { annotations: output.annotations as Array<Record<string, unknown>> } : {})
  };
}

async function withHarness(fn: (mock: PushMockServer, stateDir: string) => Promise<void>): Promise<void> {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-push-'));
  const server = await startPushMock();
  try {
    await fn(server.mock, stateDir);
  } finally {
    await server.close();
    await rm(stateDir, { recursive: true, force: true });
  }
}

async function outputFile(stateDir: string): Promise<string> {
  try {
    return await readFile(path.join(stateDir, 'output.txt'), 'utf8');
  } catch {
    return '';
  }
}

test('clean push auto mode creates one successful check run with the required summary contract', async () => {
  await withHarness(async (mock, stateDir) => {
    const files: MockFile[] = [
      {
        filename: 'src/safe.ts',
        status: 'added',
        patch: '@@ -0,0 +1,1 @@\n+export const answer = 42;',
        additions: 1,
        deletions: 0,
        changes: 1
      }
    ];
    mock.setConfig(B, configFor());
    mock.seedContent(B, files, { 'src/safe.ts': 'export const answer = 42;\n' });
    mock.addCompare(A, B, {
      commits: [{ sha: B, message: 'chore: add safe file' }],
      files
    });
    const result = await runAction({
      env: {
        GITHUB_REPOSITORY: 'XiONDiGiTaL/protocol',
        GITHUB_API_URL: mock.baseUrl,
        INPUT_GITHUB_TOKEN: mock.token,
        INPUT_MODE: 'auto',
        GITHUB_OUTPUT: path.join(stateDir, 'output.txt'),
        GITHUB_STEP_SUMMARY: path.join(stateDir, 'summary.md')
      },
      eventName: 'push',
      eventPayload: pushEvent(A, B),
      sleepFn: async () => {}
    });
    assert.equal(result.mode, 'push');
    assert.equal(result.skipped, false);
    assert.ok(result.push);
    assert.equal(result.push.checkConclusion, 'success');
    assert.equal(result.push.complete, true);
    assert.equal(result.push.openCount, 0);
    assert.equal(result.push.commitsCount, 1);
    assert.equal(result.push.filesCount, 1);
    assert.equal(result.push.analyzedFilesCount, 1);
    const runs = mock.pushRunsFor(B);
    assert.equal(runs.length, 1);
    const run = runs[0]!;
    assert.equal(run.name, PUSH_CHECK_NAME);
    assert.equal(run.conclusion, 'success');
    assert.equal(run.external_id, pushExternalId('XiONDiGiTaL/protocol', 'main', B, PUSH_ANALYSIS_VERSION));
    const output = outputsOf(run);
    assert.match(output.summary, /Push range/);
    assert.match(output.summary, /commits: 1/);
    assert.match(output.summary, /files analyzed: 1\/1/);
    assert.match(output.summary, /confirmed: 0/);
    assert.match(output.summary, /advisory: 0/);
    assert.match(output.summary, /AI: disabled/);
    assert.match(output.summary, /completeness: complete/);
    assert.match(output.text, /## PRØTOCOL Push Analysis/);
    assert.match(output.text, /static analysis only/);
    assert.match(output.text, /Recommended actions/);
    assert.match(output.text, /src\/safe\.ts/);
    assert.equal(output.annotations?.length ?? 0, 0);
    const history = parsePushHistory(output.text);
    assert.ok(history);
    assert.equal(history.repository, 'XiONDiGiTaL/protocol');
    assert.equal(history.branch, 'main');
    assert.equal(history.commitSha, B);
    assert.equal(history.analysisVersion, PUSH_ANALYSIS_VERSION);
    assert.equal(history.state.run, 1);
    assert.deepEqual(history.state.findings, []);
    assert.ok(mock.requests.every((request) => !request.path.includes('/issues') && !request.path.includes('/pulls')));
    const outputText = await outputFile(stateDir);
    assert.match(outputText, /check_conclusion=success/);
    assert.match(outputText, /analysis_complete=true/);
    assert.match(outputText, /push_branch=main/);
    assert.match(outputText, new RegExp(`push_commit_sha=${B}`));
  });
});

test('deterministic push findings fail the check and produce confirmed annotations', async () => {
  await withHarness(async (mock, stateDir) => {
    const unsafe = 'export function run(input: string) {\n  return eval(input);\n}\n';
    const files: MockFile[] = [
      {
        filename: 'src/unsafe.ts',
        status: 'added',
        patch: '@@ -0,0 +1,3 @@\n+export function run(input: string) {\n+  return eval(input);\n+}',
        additions: 3,
        deletions: 0,
        changes: 3
      }
    ];
    mock.setConfig(B, configFor());
    mock.seedContent(B, files, { 'src/unsafe.ts': unsafe });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'feat: add unsafe eval' }], files });
    const result = await runPushAction(mock, stateDir, A, B);
    assert.equal(result.mode, 'push');
    assert.equal(result.push?.checkConclusion, 'failure');
    assert.equal(result.push?.complete, true);
    assert.equal(result.push?.openCount, 1);
    assert.equal(result.push?.confirmedCount, 1);
    assert.equal(result.push?.advisoryCount, 0);
    const run = mock.pushRunsFor(B)[0]!;
    assert.equal(run.conclusion, 'failure');
    const output = outputsOf(run);
    assert.match(output.summary, /open: 1/);
    assert.match(output.summary, /high 1/);
    assert.match(output.summary, /confirmed: 1/);
    assert.match(output.summary, /conclusion: failure/);
    assert.match(output.text, /src\/unsafe\.ts:2/);
    assert.match(output.text, /confirmed · new/);
    assert.match(output.text, /Replace eval\(\) with explicit parsing/);
    assert.equal(output.annotations?.length, 1);
    const annotation = output.annotations![0]!;
    assert.equal(annotation.path, 'src/unsafe.ts');
    assert.equal(annotation.start_line, 2);
    assert.equal(annotation.annotation_level, 'failure');
    assert.match(String(annotation.title), /confirmed · high · security/);
    assert.match(String(annotation.message), /Recommendation:/);
  });
});

test('annotation limit and secret scanning are enforced for push findings', async () => {
  await withHarness(async (mock, stateDir) => {
    const content = 'const apiKey = "AKIAABCDEFGHIJKLMNOP";\nexport function run(x: string) { return eval(x); }\n';
    const files: MockFile[] = [
      {
        filename: 'src/secrets.ts',
        status: 'added',
        patch: '@@ -0,0 +1,2 @@\n+const apiKey = "AKIAABCDEFGHIJKLMNOP";\n+export function run(x: string) { return eval(x); }',
        additions: 2,
        deletions: 0,
        changes: 2
      }
    ];
    mock.setConfig(B, configFor({ pushLines: '  check_annotation_limit: 1\n' }));
    mock.seedContent(B, files, { 'src/secrets.ts': content });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'feat: add secret and eval' }], files });
    const result = await runPushAction(mock, stateDir, A, B);
    assert.equal(result.push?.checkConclusion, 'failure');
    assert.equal(result.push?.confirmedCount, 2);
    const output = outputsOf(mock.pushRunsFor(B)[0]!);
    assert.equal(output.annotations?.length, 1);
    assert.equal(output.annotations![0]!.start_line, 1);
    assert.equal(output.annotations![0]!.annotation_level, 'failure');
    assert.match(output.text, /AWS access key ID/);
    assert.match(output.text, /confirmed · new/);
  });
});

test('push analysis handles added, modified, renamed, and removed files', async () => {
  await withHarness(async (mock, stateDir) => {
    const files: MockFile[] = [
      {
        filename: 'src/added.ts',
        status: 'added',
        patch: '@@ -0,0 +1,1 @@\n+export const added = 1;',
        additions: 1,
        deletions: 0,
        changes: 1
      },
      {
        filename: 'src/modified.ts',
        status: 'modified',
        patch: '@@ -1 +1 @@\n-export const v = 1;\n+export const v = 2;',
        additions: 1,
        deletions: 1,
        changes: 2
      },
      {
        filename: 'src/new-name.ts',
        previous_filename: 'src/old-name.ts',
        status: 'renamed',
        patch: '@@ -1 +1 @@\n-export const old = 1;\n+export const renamed = 1;',
        additions: 1,
        deletions: 1,
        changes: 2
      },
      {
        filename: 'src/removed.ts',
        status: 'removed',
        patch: '@@ -1 +0,0 @@\n-export const removed = 1;',
        additions: 0,
        deletions: 1,
        changes: 1
      }
    ];
    mock.setConfig(B, configFor());
    mock.seedContent(B, files, {
      'src/added.ts': 'export const added = 1;\n',
      'src/modified.ts': 'export const v = 2;\n',
      'src/new-name.ts': 'export const renamed = 1;\n'
    });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'four file statuses' }], files });
    const result = await runPushAction(mock, stateDir, A, B);
    assert.equal(result.mode, 'push');
    assert.equal(result.push?.complete, true);
    assert.equal(result.push?.filesCount, 4);
    assert.equal(result.push?.analyzedFilesCount, 4);
    const output = outputsOf(mock.pushRunsFor(B)[0]!);
    assert.match(output.text, /`added` `src\/added\.ts`/);
    assert.match(output.text, /`modified` `src\/modified\.ts`/);
    assert.match(output.text, /`renamed` `src\/new-name\.ts` ← `src\/old-name\.ts`/);
    assert.match(output.text, /`removed` `src\/removed\.ts`/);
    assert.ok(mock.requests.some((request) => request.path.endsWith('/contents/src/new-name.ts')));
    assert.ok(!mock.requests.some((request) => request.path.endsWith('/contents/src/removed.ts')));
    assert.ok(!mock.requests.some((request) => request.path.endsWith('/contents/src/old-name.ts')));
  });
});

test('push check-run permission failure surfaces a useful GitHub API error', async () => {
  await withHarness(async (mock, stateDir) => {
    const files: MockFile[] = [
      {
        filename: 'src/safe.ts',
        status: 'added',
        patch: '@@ -0,0 +1,1 @@\n+export const answer = 42;',
        additions: 1,
        deletions: 0,
        changes: 1
      }
    ];
    mock.setConfig(B, configFor());
    mock.seedContent(B, files, { 'src/safe.ts': 'export const answer = 42;\n' });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'safe push' }], files });
    mock.checkRunWriteStatus = 403;
    await assert.rejects(
      () => runPushAction(mock, stateDir, A, B),
      /GitHub API POST \/repos\/XiONDiGiTaL\/protocol\/check-runs failed with HTTP 403: Checks write permission required/
    );
    assert.ok(mock.requests.some((request) => request.method === 'POST' && request.path === '/repos/XiONDiGiTaL/protocol/check-runs'));
    assert.equal(mock.pushRunsFor(B).length, 0);
  });
});

test('duplicate push analysis is suppressed and force reanalysis updates the existing check run', async () => {
  await withHarness(async (mock, stateDir) => {
    const files: MockFile[] = [
      {
        filename: 'src/unsafe.ts',
        status: 'added',
        patch: '@@ -0,0 +1,3 @@\n+export function run(input: string) {\n+  return eval(input);\n+}',
        additions: 3,
        deletions: 0,
        changes: 3
      }
    ];
    mock.setConfig(B, configFor());
    mock.seedContent(B, files, { 'src/unsafe.ts': 'export function run(input: string) {\n  return eval(input);\n}\n' });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'feat: add unsafe eval' }], files });
    const first = await runPushAction(mock, stateDir, A, B);
    assert.equal(first.push?.checkConclusion, 'failure');
    const firstRun = mock.pushRunsFor(B)[0]!;
    const firstId = firstRun.id;
    const beforeSecond = mock.requests.length;
    const second = await runPushAction(mock, stateDir, A, B);
    assert.equal(second.mode, 'skip');
    assert.equal(second.skipped, true);
    assert.equal(second.push?.duplicateSkipped, true);
    assert.match(second.reason ?? '', /duplicate analysis suppressed/);
    assert.equal(mock.pushRunsFor(B).length, 1);
    const secondRequests = mock.requests.slice(beforeSecond);
    assert.ok(secondRequests.every((request) => request.method === 'GET'));
    const forced = await runPushAction(mock, stateDir, A, B, {}, { INPUT_FORCE: 'true' });
    assert.equal(forced.mode, 'push');
    assert.equal(forced.push?.reanalyzed, true);
    assert.equal(forced.push?.checkRunId, firstId);
    assert.equal(mock.pushRunsFor(B).length, 1);
    const updatedRun = mock.pushRunsFor(B)[0]!;
    assert.equal(updatedRun.conclusion, 'failure');
    const updatedOutput = outputsOf(updatedRun);
    assert.equal(updatedOutput.annotations?.length, 1);
    assert.ok(mock.requests.some((request) => request.method === 'PATCH' && request.path.endsWith(`/check-runs/${firstId}`)));
  });
});

test('push history tracks recurring, resolved, and regression findings across commits', async () => {
  await withHarness(async (mock, stateDir) => {
    const unsafeFiles: MockFile[] = [
      {
        filename: 'src/unsafe.ts',
        status: 'added',
        patch: '@@ -0,0 +1,3 @@\n+export function run(input: string) {\n+  return eval(input);\n+}',
        additions: 3,
        deletions: 0,
        changes: 3
      }
    ];
    const safeOther: MockFile[] = [
      {
        filename: 'src/other.ts',
        status: 'added',
        patch: '@@ -0,0 +1,1 @@\n+export const other = true;',
        additions: 1,
        deletions: 0,
        changes: 1
      }
    ];
    const safeUnsafeFile: MockFile[] = [
      {
        filename: 'src/unsafe.ts',
        status: 'modified',
        patch: '@@ -1,3 +1,1 @@\n-export function run(input: string) {\n-  return eval(input);\n-}\n+export const run = (input: string) => input;',
        additions: 1,
        deletions: 3,
        changes: 4
      }
    ];
    for (const ref of [B, C, D, E, F]) mock.setConfig(ref, configFor());
    mock.seedContent(B, unsafeFiles, { 'src/unsafe.ts': 'export function run(input: string) {\n  return eval(input);\n}\n' });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'push 1: unsafe' }], files: unsafeFiles });
    mock.seedContent(C, safeOther, { 'src/other.ts': 'export const other = true;\n' });
    mock.addCompare(B, C, { commits: [{ sha: C, message: 'push 2: other file' }], files: safeOther });
    mock.seedContent(D, unsafeFiles, { 'src/unsafe.ts': 'export function run(input: string) {\n  return eval(input);\n}\n' });
    mock.addCompare(C, D, { commits: [{ sha: D, message: 'push 3: same finding recurs' }], files: unsafeFiles });
    mock.seedContent(E, safeUnsafeFile, { 'src/unsafe.ts': 'export const run = (input: string) => input;\n' });
    mock.addCompare(D, E, { commits: [{ sha: E, message: 'push 4: fix finding' }], files: safeUnsafeFile });
    mock.seedContent(F, unsafeFiles, { 'src/unsafe.ts': 'export function run(input: string) {\n  return eval(input);\n}\n' });
    mock.addCompare(E, F, { commits: [{ sha: F, message: 'push 5: reintroduce finding' }], files: unsafeFiles });

    const first = await runPushAction(mock, stateDir, A, B);
    assert.equal(first.push?.checkConclusion, 'failure');
    const firstHistory = parsePushHistory(outputsOf(mock.pushRunsFor(B)[0]!).text);
    assert.ok(firstHistory);
    const fingerprint = firstHistory.state.findings[0]!.fingerprint;
    assert.equal(firstHistory.state.findings[0]!.status, 'open');

    const second = await runPushAction(mock, stateDir, B, C);
    assert.equal(second.push?.checkConclusion, 'success');
    const secondHistory = parsePushHistory(outputsOf(mock.pushRunsFor(C)[0]!).text);
    assert.ok(secondHistory);
    const carried = secondHistory.state.findings.find((item) => item.fingerprint === fingerprint);
    assert.equal(carried?.status, 'open');

    const third = await runPushAction(mock, stateDir, C, D);
    assert.equal(third.push?.checkConclusion, 'failure');
    assert.equal(third.push?.recurringFindings, 1);
    assert.equal(third.push?.regressionFindings, 0);
    const thirdOutput = outputsOf(mock.pushRunsFor(D)[0]!);
    assert.match(thirdOutput.text, /confirmed · recurring/);
    const thirdHistory = parsePushHistory(thirdOutput.text);
    assert.equal(thirdHistory?.state.findings.find((item) => item.fingerprint === fingerprint)?.status, 'open');

    const fourth = await runPushAction(mock, stateDir, D, E);
    assert.equal(fourth.push?.checkConclusion, 'success');
    assert.equal(fourth.push?.resolvedFindings, 1);
    assert.equal(fourth.push?.openCount, 0);
    const fourthHistory = parsePushHistory(outputsOf(mock.pushRunsFor(E)[0]!).text);
    assert.equal(fourthHistory?.state.findings.find((item) => item.fingerprint === fingerprint)?.status, 'resolved');

    const fifth = await runPushAction(mock, stateDir, E, F);
    assert.equal(fifth.push?.checkConclusion, 'failure');
    assert.equal(fifth.push?.regressionFindings, 1);
    assert.equal(fifth.push?.openCount, 1);
    const fifthOutput = outputsOf(mock.pushRunsFor(F)[0]!);
    assert.match(fifthOutput.text, /regression/);
    const fifthHistory = parsePushHistory(fifthOutput.text);
    assert.equal(fifthHistory?.state.findings.find((item) => item.fingerprint === fingerprint)?.regression, true);
  });
});

test('empty ranges succeed and deletions, invalid SHAs, and non-branch refs skip without writes', async () => {
  await withHarness(async (mock, stateDir) => {
    mock.setConfig(B, configFor());
    const empty = await runPushAction(mock, stateDir, B, B);
    assert.equal(empty.mode, 'push');
    assert.equal(empty.push?.checkConclusion, 'success');
    assert.equal(empty.push?.complete, true);
    assert.equal(empty.push?.commitsCount, 0);
    const output = outputsOf(mock.pushRunsFor(B)[0]!);
    assert.match(output.text, /empty/i);
    assert.ok(!mock.requests.some((request) => request.path.includes('/compare/')));

    const before = mock.requests.length;
    const deleted = await runPushAction(mock, stateDir, A, '0'.repeat(40), { deleted: true });
    assert.equal(deleted.skipped, true);
    assert.match(deleted.reason ?? '', /deletion/i);
    const invalid = await runPushAction(mock, stateDir, A, 'not-a-sha');
    assert.equal(invalid.skipped, true);
    assert.match(invalid.reason ?? '', /valid resulting commit SHA/i);
    const tag = await runAction({
      env: {
        GITHUB_REPOSITORY: 'XiONDiGiTaL/protocol',
        GITHUB_API_URL: mock.baseUrl,
        INPUT_GITHUB_TOKEN: mock.token,
        INPUT_MODE: 'auto'
      },
      eventName: 'push',
      eventPayload: { ref: 'refs/tags/v1', before: A, after: B, deleted: false, forced: false }
    });
    assert.equal(tag.skipped, true);
    assert.match(tag.reason ?? '', /branch ref/i);
    assert.equal(mock.requests.length, before);
  });
});

test('push repository opt-in, branch guard, disable switch, and config validation run before writes', async () => {
  await withHarness(async (mock, stateDir) => {
    mock.setConfig(B, 'push_analysis:\n  enabled: true\n  branches: [main]\n');
    mock.addCommit(B, { message: 'commit', parents: [A], files: [] });
    const notOpted = await runPushAction(mock, stateDir, A, B);
    assert.equal(notOpted.skipped, true);
    assert.match(notOpted.reason ?? '', /not enabled for push analysis/);
    assert.equal(mock.pushRunsFor(B).length, 0);
    assert.ok(mock.requests.every((request) => request.method === 'GET'));

    const devBefore = mock.requests.length;
    mock.setConfig(B, configFor());
    const dev = await runAction({
      env: {
        GITHUB_REPOSITORY: 'XiONDiGiTaL/protocol',
        GITHUB_API_URL: mock.baseUrl,
        INPUT_GITHUB_TOKEN: mock.token,
        INPUT_MODE: 'push'
      },
      eventName: 'push',
      eventPayload: { ref: 'refs/heads/dev', before: A, after: B, deleted: false, forced: false }
    });
    assert.equal(dev.skipped, true);
    assert.match(dev.reason ?? '', /Branch dev is not enabled/);
    assert.equal(mock.pushRunsFor(B).length, 0);
    assert.ok(mock.requests.slice(devBefore).every((request) => request.method === 'GET'));

    mock.setConfig(B, configFor({ pushLines: '  enabled: false\n' }));
    const disabled = await runPushAction(mock, stateDir, A, B);
    assert.equal(disabled.skipped, true);
    assert.match(disabled.reason ?? '', /disabled in configuration/);

    const invalidBefore = mock.requests.length;
    mock.setConfig(B, configFor({ pushLines: '  check_annotation_limit: 99\n' }));
    await assert.rejects(
      () => runPushAction(mock, stateDir, A, B),
      /Invalid \.github\/protocol\.yml: push_analysis\.check_annotation_limit/
    );
    assert.ok(mock.requests.slice(invalidBefore).every((request) => request.method === 'GET'));
    assert.equal(mock.pushRunsFor(B).length, 0);
  });
});

test('compare commit pagination and 300-file supplementation cover large push ranges', async () => {
  await withHarness(async (mock, stateDir) => {
    const commits = Array.from({ length: 130 }, (_, index) => ({
      sha: index === 129 ? B : index.toString(16).padStart(40, 'a'),
      message: `commit ${index + 1}`
    }));
    const files: MockFile[] = [
      {
        filename: 'src/safe.ts',
        status: 'added',
        patch: '@@ -0,0 +1,1 @@\n+export const safe = true;',
        additions: 1,
        deletions: 0,
        changes: 1
      }
    ];
    mock.setConfig(B, configFor());
    mock.seedContent(B, files, { 'src/safe.ts': 'export const safe = true;\n' });
    mock.addCompare(A, B, { total_commits: 130, commits, files });
    const paginated = await runPushAction(mock, stateDir, A, B);
    assert.equal(paginated.push?.checkConclusion, 'success');
    assert.equal(paginated.push?.commitsCount, 130);
    assert.ok(mock.requests.some((request) => request.path.includes('/compare/') && request.query.page === '2'));
  });
  await withHarness(async (mock, stateDir) => {
    const compareFiles: MockFile[] = [];
    const contents: Record<string, string> = {};
    for (let index = 0; index < 299; index += 1) {
      const filename = `src/f${index}.ts`;
      const content = `export const v${index} = ${index};`;
      compareFiles.push({
        filename,
        status: 'added',
        patch: `@@ -0,0 +1,1 @@\n+${content}`,
        additions: 1,
        deletions: 0,
        changes: 1
      });
      contents[filename] = content;
    }
    compareFiles.push({ filename: 'assets/logo.png', status: 'added', patch: undefined });
    const extraFiles: MockFile[] = [0, 1].map((index) => {
      const filename = `src/extra-${index}.ts`;
      const content = `export const extra${index} = ${index};`;
      contents[filename] = content;
      return {
        filename,
        status: 'added' as const,
        patch: `@@ -0,0 +1,1 @@\n+${content}`,
        additions: 1,
        deletions: 0,
        changes: 1
      };
    });
    mock.setConfig(B, configFor({ pushLines: '  max_changed_files: 400\n' }));
    for (const [filename, content] of Object.entries(contents)) mock.addFile(B, filename, content);
    mock.addCompare(A, B, {
      commits: [{ sha: B, message: 'large change' }],
      files: compareFiles
    });
    mock.addCommit(B, { message: 'large change', parents: [A], files: [...compareFiles, ...extraFiles] });
    const supplemented = await runPushAction(mock, stateDir, A, B);
    assert.equal(supplemented.push?.checkConclusion, 'success');
    assert.equal(supplemented.push?.filesCount, 302);
    assert.equal(supplemented.push?.analyzedFilesCount, 302);
    assert.equal(supplemented.push?.complete, true);
    assert.ok(supplemented.push?.notes.some((note) => note.includes('300-file')));
    assert.ok(supplemented.push?.notes.some((note) => note.includes('binary')));
    assert.ok(mock.requests.some((request) => request.method === 'GET' && request.path === `/repos/XiONDiGiTaL/protocol/commits/${B}`));
    assert.ok(mock.requests.some((request) => request.path.endsWith('/contents/src/extra-1.ts') && request.query.ref === B));
  });
});

test('push limits mark analysis incomplete instead of silently truncating', async () => {
  await withHarness(async (mock, stateDir) => {
    const commits = ['1', '2', '3', '4', '5'].map((value) => ({
      sha: value === '5' ? B : value.repeat(40).slice(0, 40),
      message: `commit ${value}`
    }));
    const files: MockFile[] = [
      { filename: 'src/a.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+export const a = 1;' }
    ];
    mock.setConfig(B, configFor({ pushLines: '  max_commit_range: 2\n' }));
    mock.seedContent(B, files, { 'src/a.ts': 'export const a = 1;\n' });
    mock.addCompare(A, B, { total_commits: 5, commits, files });
    const range = await runPushAction(mock, stateDir, A, B);
    assert.equal(range.push?.checkConclusion, 'neutral');
    assert.equal(range.push?.complete, false);
    assert.equal(range.push?.analyzedFilesCount, 0);
    assert.match(range.push?.incompleteReasons.join(' ') ?? '', /max_commit_range/);
    const rangeOutput = outputsOf(mock.pushRunsFor(B)[0]!);
    assert.match(rangeOutput.summary, /completeness: incomplete/);
    assert.match(rangeOutput.text, /no files were analyzed/);
    assert.ok(!mock.requests.some((request) => request.path.includes('/contents/src/a.ts')));
  });
  await withHarness(async (mock, stateDir) => {
    const files: MockFile[] = [
      { filename: 'src/a.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+export const a = 1;' },
      { filename: 'src/b.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+export const b = 2;' }
    ];
    mock.setConfig(B, configFor({ pushLines: '  max_changed_files: 1\n' }));
    mock.seedContent(B, files, { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'two files' }], files });
    const changed = await runPushAction(mock, stateDir, A, B);
    assert.equal(changed.push?.checkConclusion, 'neutral');
    assert.equal(changed.push?.complete, false);
    assert.equal(changed.push?.filesCount, 2);
    assert.equal(changed.push?.analyzedFilesCount, 1);
    assert.match(changed.push?.incompleteReasons.join(' ') ?? '', /max_changed_files/);
    assert.match(outputsOf(mock.pushRunsFor(B)[0]!).summary, /1\/2/);
  });
  await withHarness(async (mock, stateDir) => {
    const padding = 'x'.repeat(560);
    const content = `export const padding = "${padding}";`;
    const files: MockFile[] = ['src/one.ts', 'src/two.ts', 'src/three.ts'].map((filename) => ({
      filename,
      status: 'added' as const,
      patch: `@@ -0,0 +1,1 @@\n+${content}`,
      additions: 1,
      deletions: 0,
      changes: 1
    }));
    mock.setConfig(B, configFor({ pushLines: '  max_retrieved_content: 1000\n' }));
    for (const file of files) mock.addFile(B, file.filename, content);
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'large content' }], files });
    const contentLimited = await runPushAction(mock, stateDir, A, B);
    assert.equal(contentLimited.push?.checkConclusion, 'neutral');
    assert.equal(contentLimited.push?.complete, false);
    assert.match(contentLimited.push?.incompleteReasons.join(' ') ?? '', /max_retrieved_content/);
    assert.ok(mock.requests.some((request) => request.path.endsWith('/contents/src/two.ts')));
    assert.ok(!mock.requests.some((request) => request.path.endsWith('/contents/src/three.ts')));
    assert.ok(contentLimited.push?.notes.some((note) => note.includes('not content-scanned')));
  });
});

test('force pushes use a parent fallback, and initial pushes analyze the full resulting tree', async () => {
  await withHarness(async (mock, stateDir) => {
    const parent = '8'.repeat(40);
    const files: MockFile[] = [
      { filename: 'src/a.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+export const a = 1;', additions: 1, deletions: 0, changes: 1 }
    ];
    mock.setConfig(B, configFor());
    mock.seedContent(B, files, { 'src/a.ts': 'export const a = 1;\n' });
    mock.addCommit(B, { message: 'force commit', parents: [parent], files });
    mock.addCommit(parent, { message: 'parent', parents: [A], files: [] });
    mock.addCompare(parent, B, { commits: [{ sha: B, message: 'force commit' }], files });
    const result = await runPushAction(mock, stateDir, A, B, { forced: true });
    assert.equal(result.push?.checkConclusion, 'neutral');
    assert.equal(result.push?.complete, false);
    assert.match(result.push?.incompleteReasons.join(' ') ?? '', /original base commit/);
    assert.ok(result.push?.notes.some((note) => note.includes('Force push')));
    assert.ok(mock.requests.some((request) => request.path.includes(`/compare/${parent}...${B}`)));
    assert.match(outputsOf(mock.pushRunsFor(B)[0]!).text, /incomplete/i);
  });
  await withHarness(async (mock, stateDir) => {
    const files: MockFile[] = [
      { filename: 'src/app.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+export const app = true;', additions: 1, deletions: 0, changes: 1 }
    ];
    mock.setConfig(B, configFor());
    mock.seedContent(B, files, { 'src/app.ts': 'export const app = true;\n' });
    mock.addCommit(B, { message: 'initial commit', parents: [], files });
    const result = await runPushAction(mock, stateDir, '0'.repeat(40), B);
    assert.equal(result.push?.checkConclusion, 'success');
    assert.equal(result.push?.complete, true);
    assert.equal(result.push?.commitsCount, 1);
    assert.equal(result.push?.filesCount, 2);
    assert.ok(result.push?.notes.some((note) => note.includes('Initial push')));
    assert.ok(!mock.requests.some((request) => request.path.includes('/compare/')));
    assert.match(outputsOf(mock.pushRunsFor(B)[0]!).text, /initial push/i);
  });
});

test('AI push findings remain advisory and unavailable AI marks deterministic analysis incomplete', async () => {
  await withHarness(async (mock, stateDir) => {
    const files: MockFile[] = [
      { filename: 'src/ai.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+export function run() { return 1; }', additions: 1, deletions: 0, changes: 1 }
    ];
    mock.setConfig(B, configFor({ pushAi: true, aiBaseUrl: `${mock.baseUrl}/ai` }));
    mock.seedContent(B, files, { 'src/ai.ts': 'export function run() { return 1; }\n' });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'ai check' }], files });
    mock.aiFindings = [
      {
        severity: 'high',
        category: 'correctness',
        path: 'src/ai.ts',
        line: 1,
        evidence: 'export function run() { return 1; }',
        description: 'AI suspects an off-by-one error',
        explanation: 'The model believes the bound should be exclusive.',
        consequences: 'Possible wrong value.',
        recommendation: 'Check the bounds in tests.',
        confidence: 0.9
      }
    ];
    mock.aiSummary = 'Advisory summary text';
    const result = await runPushAction(mock, stateDir, A, B, {}, { PROTOCOL_AI_API_KEY: 'test-ai-key' });
    assert.equal(result.push?.checkConclusion, 'neutral');
    assert.equal(result.push?.complete, true);
    assert.equal(result.push?.openCount, 1);
    assert.equal(result.push?.confirmedCount, 0);
    assert.equal(result.push?.advisoryCount, 1);
    assert.equal(result.push?.aiStatus?.used, true);
    const run = mock.pushRunsFor(B)[0]!;
    assert.equal(run.conclusion, 'neutral');
    const output = outputsOf(run);
    assert.match(output.summary, /confirmed: 0/);
    assert.match(output.summary, /advisory: 1/);
    assert.match(output.summary, /AI: available/);
    assert.match(output.text, /AI summary \(advisory\)/);
    assert.match(output.text, /advisory · new/);
    assert.equal(output.annotations?.length, 1);
    assert.equal(output.annotations![0]!.annotation_level, 'notice');
    assert.match(String(output.annotations![0]!.title), /advisory/);
    const prompt = JSON.stringify(mock.aiPrompts[0] ?? {});
    assert.match(prompt, /untrusted_repository_data/);
    assert.ok(!prompt.includes(mock.token));
    assert.ok(!prompt.includes('test-ai-key'));
  });
  await withHarness(async (mock, stateDir) => {
    const files: MockFile[] = [
      { filename: 'src/ai.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+export const ok = true;', additions: 1, deletions: 0, changes: 1 }
    ];
    mock.setConfig(B, configFor({ pushAi: true, aiBaseUrl: `${mock.baseUrl}/ai` }));
    mock.seedContent(B, files, { 'src/ai.ts': 'export const ok = true;\n' });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'ai unavailable' }], files });
    const result = await runPushAction(mock, stateDir, A, B);
    assert.equal(result.push?.checkConclusion, 'neutral');
    assert.equal(result.push?.complete, false);
    assert.equal(result.push?.aiStatus?.used, false);
    assert.match(result.push?.incompleteReasons.join(' ') ?? '', /AI advisory analysis was unavailable/);
    const output = outputsOf(mock.pushRunsFor(B)[0]!);
    assert.match(output.summary, /AI: unavailable/);
    assert.match(output.text, /AI: unavailable/);
  });
});

test('deterministic findings below the failure threshold keep a complete push check successful', async () => {
  await withHarness(async (mock, stateDir) => {
    const files: MockFile[] = [
      {
        filename: 'src/function.ts',
        status: 'added',
        patch: '@@ -0,0 +1,1 @@\n+export const f = new Function("return 1");',
        additions: 1,
        deletions: 0,
        changes: 1
      }
    ];
    mock.setConfig(B, configFor());
    mock.seedContent(B, files, { 'src/function.ts': 'export const f = new Function("return 1");\n' });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'medium finding' }], files });
    const result = await runPushAction(mock, stateDir, A, B);
    assert.equal(result.push?.checkConclusion, 'success');
    assert.equal(result.push?.complete, true);
    assert.equal(result.push?.openCount, 1);
    assert.equal(result.push?.confirmedCount, 1);
    const output = outputsOf(mock.pushRunsFor(B)[0]!);
    assert.match(output.summary, /medium 1/);
    assert.match(output.text, /confirmed · new/);
    assert.equal(output.annotations?.[0]?.annotation_level, 'warning');
  });
});

test('OSV dependency scanning is reused for changed pinned manifests in push mode', async () => {
  await withHarness(async (mock, stateDir) => {
    const content = '{"lockfileVersion":3,"packages":{"node_modules/bad@1.0.0":{"version":"1.0.0"}}}';
    const files: MockFile[] = [
      {
        filename: 'package-lock.json',
        status: 'modified',
        patch: `@@ -1 +1 @@\n-{}\n+${content}`,
        additions: 1,
        deletions: 1,
        changes: 2
      }
    ];
    const review = `  review:\n    semgrep:\n      enabled: false\n    dependency_scan:\n      enabled: true\n      endpoint: ${mock.baseUrl}/osv\n`;
    mock.setConfig(B, configFor({ review }));
    mock.seedContent(B, files, { 'package-lock.json': content });
    mock.addCompare(A, B, { commits: [{ sha: B, message: 'update deps' }], files });
    mock.osvVulns = [
      {
        id: 'GHSA-test-0001',
        summary: 'Test vulnerable dependency',
        database_specific: { severity: 'HIGH' },
        affected: []
      }
    ];
    const result = await runPushAction(mock, stateDir, A, B);
    assert.equal(result.push?.checkConclusion, 'failure');
    assert.equal(result.push?.confirmedCount, 1);
    assert.ok(result.push?.toolStatuses.some((tool) => tool.name === 'dependency-scan' && tool.status === 'executed'));
    const output = outputsOf(mock.pushRunsFor(B)[0]!);
    assert.match(output.text, /Vulnerable dependency/);
    assert.match(output.text, /upgrade/);
    assert.ok(mock.requests.some((request) => request.method === 'POST' && request.path === '/osv'));
  });
});
