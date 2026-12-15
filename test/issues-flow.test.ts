import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAction } from '../src/action.js';
import { parseIssueMarker } from '../src/reporting.js';
import { startFakeAI, chatPrompt } from './helpers/fake-ai.js';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.js';

interface ClassificationResponse {
  labels: Array<{ name: string; confidence: number; reason: string }>;
  component?: string;
  summary?: string;
}

function issueConfigYaml(baseUrl: string, options: { createMissing?: boolean; postComment?: boolean } = {}): string {
  return `version: 1
pull_requests:
  ai:
    enabled: true
    provider: custom
    model: test-model
    allow_paid_models: false
    fallback: []
    timeout_ms: 5000
    max_retries: 0
    max_retry_delay_ms: 100
    structured_retries: 0
    base_url: ${baseUrl}
issues:
  enabled: true
  triggers: [opened]
  existing_issues:
    modify: false
    backfill: false
    reclassify: false
  classification:
    minimum_confidence: 0.85
    medium_confidence: 0.6
    allow_multiple_labels: true
    create_missing_labels: ${options.createMissing ? 'true' : 'false'}
    post_comment: ${options.postComment === false ? 'false' : 'true'}
    max_labels: 3
    max_issue_age_minutes: 1440
  labels:
    crash:
      description: Application crashes or terminates unexpectedly
    launch-failure:
      description: Application or game fails to launch
      broad: false
    bug:
      description: Functional defect
      broad: true
    ui:
      description: User interface issue
      broad: false
    performance:
      description: Performance or responsiveness issue
      broad: true
`;
}

function issueEnv(gh: FakeGitHub, stateDir: string, outputPath: string, summaryPath: string): NodeJS.ProcessEnv {
  return {
    GITHUB_REPOSITORY: `${gh.owner}/${gh.repo}`,
    GITHUB_API_URL: gh.baseUrl,
    INPUT_GITHUB_TOKEN: gh.token,
    INPUT_CONFIG_PATH: '.github/protocol.yml',
    INPUT_MODE: 'auto',
    PROTOCOL_AI_API_KEY: 'test-ai-key',
    PROTOCOL_STATE_DIR: stateDir,
    GITHUB_OUTPUT: outputPath,
    GITHUB_STEP_SUMMARY: summaryPath
  };
}

function seedIssueRepo(gh: FakeGitHub, configYaml: string): void {
  gh.seedDefaultConfig(configYaml);
  gh.addLabel('crash', 'Application crashes or terminates unexpectedly');
  gh.addLabel('launch-failure', 'Application or game fails to launch');
  gh.addLabel('bug', 'Functional defect');
  gh.addLabel('ui', 'User interface issue');
  gh.addLabel('documentation', 'Documentation issue');
}

function issuePayload(action: string, number: number): Record<string, unknown> {
  return { action, issue: { number } };
}

test('newly opened issue is classified once, preserves existing labels, and posts a concise marker comment', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-issues-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  let lastPrompt = '';
  const aiServer = await startFakeAI();
  aiServer.ai.onChat = (body) => {
    lastPrompt = chatPrompt(body);
    const response: ClassificationResponse = {
      labels: [
        { name: 'crash', confidence: 0.96, reason: 'The launcher terminates unexpectedly.' },
        { name: 'launch-failure', confidence: 0.93, reason: 'The termination happens during game startup.' },
        { name: 'ui', confidence: 0.55, reason: 'A button may be involved.' },
        { name: 'not-a-repo-label', confidence: 0.99, reason: 'Should never be created or applied.' }
      ],
      component: 'launcher',
      summary: 'The game launcher terminates unexpectedly during startup.'
    };
    return { content: JSON.stringify(response) };
  };

  const ghServer = await startFakeGitHub((gh) => {
    seedIssueRepo(gh, issueConfigYaml(aiServer.baseUrl));
    gh.addIssue({
      number: 10,
      title: 'Launcher crashes when starting a game',
      body: 'Steps to reproduce:\n1. Open EmblemWeave.\n2. Press Play.\n\nThe launcher closes without an error. Expected the game window to open.',
      labels: ['triage']
    });
  });

  try {
    const first = await runAction({
      env: issueEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'issues',
      eventPayload: issuePayload('opened', 10),
      sleepFn: async () => {}
    });
    assert.equal(first.ok, true);
    assert.equal(first.mode, 'issues');
    assert.equal(first.skipped, false);
    assert.deepEqual(first.labelsApplied, ['crash', 'launch-failure']);
    assert.deepEqual(first.issues?.labelsAdded, ['crash', 'launch-failure']);
    assert.deepEqual(first.issues?.missingLabels, ['not-a-repo-label']);
    assert.equal(first.issues?.commentPosted, true);
    assert.equal(first.issues?.labelsCreated.length, 0);
    assert.equal(ghServer.gh.labels.has('not-a-repo-label'), false);

    assert.deepEqual(ghServer.gh.issueLabels(10), ['triage', 'crash', 'launch-failure']);
    assert.equal(ghServer.gh.issues.get(10)?.labels?.includes('ui'), false);

    const comments = ghServer.gh.issueComments.get(10) ?? [];
    assert.equal(comments.length, 1);
    const commentBody = comments[0]?.body ?? '';
    assert.match(commentBody, /PRØTOCOL classified this issue with the labels `crash`, `launch-failure`/);
    assert.match(commentBody, /does not diagnose or resolve the issue/);
    const marker = parseIssueMarker(commentBody);
    assert.ok(marker);
    assert.deepEqual(marker.labels, ['crash', 'launch-failure']);
    assert.equal(marker.component, 'launcher');

    // The AI prompt sees untrusted issue data and existing labels, never runtime keys.
    assert.ok(lastPrompt.includes('untrusted_issue_data'));
    assert.ok(lastPrompt.includes('Launcher crashes when starting a game'));
    assert.ok(lastPrompt.includes('existing_repository_labels'));
    assert.ok(lastPrompt.includes('selectable_labels'));
    assert.ok(lastPrompt.includes('allow_create_missing_labels'));
    assert.ok(lastPrompt.includes('crash'));
    assert.ok(!lastPrompt.includes('test-ai-key'));
    assert.ok(!lastPrompt.includes('test-github-token'));
    assert.equal(
      ghServer.gh.requestLog.some((request) => request.method === 'DELETE' && !request.path.includes('/reactions/')),
      false,
      'no non-reaction resources are deleted'
    );
    assert.equal(
      ghServer.gh.requestLog.some(
        (request) => request.method === 'POST' && request.path === '/repos/XiONDiGiTaL/protocol/labels'
      ),
      false,
      'missing labels are not created by default'
    );
    assert.deepEqual(
      ghServer.gh.issueReactions(10).filter((reaction) => reaction.user.login === ghServer.gh.bot.login).map((reaction) => reaction.content),
      ['rocket'],
      'classified issue keeps only the resolved GitHub completion reaction'
    );

    const outputs = await readFile(outputPath, 'utf8');
    assert.match(outputs, /labels_applied=crash,launch-failure/);
    const state = JSON.parse(await readFile(path.join(stateDir, 'issues-classified.json'), 'utf8')) as { issues: Record<string, unknown> };
    assert.ok(state.issues['XiONDiGiTaL/protocol#10']);

    // Re-running the same event does not reclassify or post another comment.
    const beforeCount = ghServer.gh.requestLog.length;
    const rerun = await runAction({
      env: issueEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'issues',
      eventPayload: issuePayload('opened', 10),
      sleepFn: async () => {}
    });
    assert.equal(rerun.skipped, true);
    assert.equal(ghServer.gh.issueComments.get(10)?.length, 1);
    assert.equal(aiServer.ai.chatBodies.length, 1, 'no second AI call');
    assert.ok(ghServer.gh.requestLog.slice(beforeCount).every((request) => request.method === 'GET'));
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('issue confidence thresholds, missing labels, and comment toggle follow policy', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-issues-policy-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  let response: ClassificationResponse = { labels: [] };
  const aiServer = await startFakeAI();
  aiServer.ai.onChat = () => ({ content: JSON.stringify(response) });
  const ghServer = await startFakeGitHub((gh) => {
    seedIssueRepo(gh, issueConfigYaml(aiServer.baseUrl));
    gh.addIssue({ number: 20, title: 'Crash report with low confidence', body: 'Something seems wrong but details are unclear.' });
    gh.addIssue({ number: 21, title: 'Broad bug report', body: 'The export button does not work.' });
    gh.addIssue({ number: 22, title: 'Slow rendering report', body: 'The editor lags when typing.' });
    gh.addIssue({ number: 23, title: 'UI issue with existing label', body: 'The play button is grayed out.', labels: ['ui'] });
    gh.addIssue({ number: 24, title: 'Reported crash', body: 'The program stopped unexpectedly.' });
  });
  const env = issueEnv(ghServer.gh, stateDir, outputPath, summaryPath);

  try {
    // Low-confidence specific label: apply nothing and do not comment.
    response = { labels: [{ name: 'crash', confidence: 0.7, reason: 'Some symptoms match a crash.' }] };
    const low = await runAction({ env, eventName: 'issues', eventPayload: issuePayload('opened', 20), sleepFn: async () => {} });
    assert.deepEqual(low.labelsApplied, []);
    assert.equal(ghServer.gh.issueLabels(20).length, 0);
    assert.equal((ghServer.gh.issueComments.get(20) ?? []).length, 0);

    // Medium-confidence unambiguous broad label: apply only the broad category.
    response = { labels: [{ name: 'bug', confidence: 0.72, reason: 'The report describes broken functionality.' }] };
    const medium = await runAction({ env, eventName: 'issues', eventPayload: issuePayload('opened', 21), sleepFn: async () => {} });
    assert.deepEqual(medium.labelsApplied, ['bug']);
    assert.deepEqual(ghServer.gh.issueLabels(21), ['bug']);

    // Missing configured label is skipped when create_missing_labels is false.
    response = { labels: [{ name: 'performance', confidence: 0.95, reason: 'The report describes lag.' }] };
    const missing = await runAction({ env, eventName: 'issues', eventPayload: issuePayload('opened', 22), sleepFn: async () => {} });
    assert.deepEqual(missing.labelsApplied, []);
    assert.deepEqual(missing.issues?.missingLabels, ['performance']);
    assert.equal(ghServer.gh.labels.has('performance'), false);
    assert.deepEqual(ghServer.gh.issueLabels(22), []);
    assert.equal((ghServer.gh.issueComments.get(22) ?? []).length, 0);

    // Existing manually applied labels are preserved when another label is added.
    response = { labels: [{ name: 'crash', confidence: 0.95, reason: 'The program terminated.' }] };
    const preserved = await runAction({ env, eventName: 'issues', eventPayload: issuePayload('opened', 23), sleepFn: async () => {} });
    assert.deepEqual(preserved.labelsApplied, ['crash']);
    assert.deepEqual(ghServer.gh.issueLabels(23), ['ui', 'crash']);

    // Explicitly enabling missing-label creation creates only configured labels and applies them.
    ghServer.gh.setContent(
      ghServer.gh.mainSha,
      '.github/protocol.yml',
      issueConfigYaml(aiServer.baseUrl, { createMissing: true, postComment: false })
    );
    response = {
      labels: [
        { name: 'performance', confidence: 0.95, reason: 'The program freezes.' },
        { name: 'totally-unknown', confidence: 0.99, reason: 'Not configured.' }
      ]
    };
    const created = await runAction({ env, eventName: 'issues', eventPayload: issuePayload('opened', 24), sleepFn: async () => {} });
    assert.deepEqual(created.labelsApplied, ['performance']);
    assert.deepEqual(created.issues?.labelsCreated, ['performance']);
    assert.equal(ghServer.gh.labels.get('performance')?.description, 'Performance or responsiveness issue');
    assert.equal(ghServer.gh.labels.has('totally-unknown'), false);
    assert.deepEqual(ghServer.gh.issueLabels(24), ['performance']);
    assert.equal(created.issues?.commentPosted, false);
    assert.equal((ghServer.gh.issueComments.get(24) ?? []).length, 0);

    // State prevents a second pass even when comments are disabled.
    const rerun = await runAction({ env, eventName: 'issues', eventPayload: issuePayload('opened', 24), sleepFn: async () => {} });
    assert.equal(rerun.skipped, true);
    assert.equal(ghServer.gh.issueComments.get(24)?.length ?? 0, 0);
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('old issues are never classified and edited or reopened events never modify labels', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-issues-guard-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  let aiCalls = 0;
  const aiServer = await startFakeAI();
  aiServer.ai.onChat = () => {
    aiCalls += 1;
    return { content: JSON.stringify({ labels: [{ name: 'crash', confidence: 0.99, reason: 'Crash' }] }) };
  };
  const oldDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000).toISOString();
  const ghServer = await startFakeGitHub((gh) => {
    seedIssueRepo(gh, issueConfigYaml(aiServer.baseUrl));
    gh.addIssue({ number: 30, title: 'Old crash report', body: 'Crashed yesterday.', created_at: oldDate, updated_at: oldDate });
    gh.addIssue({ number: 31, title: 'Existing open issue', body: 'The app crashes.' });
  });
  const env = issueEnv(ghServer.gh, stateDir, outputPath, summaryPath);
  try {
    const old = await runAction({ env, eventName: 'issues', eventPayload: issuePayload('opened', 30), sleepFn: async () => {} });
    assert.equal(old.skipped, true);
    assert.match(old.reason ?? '', /never reclassifies existing issues/);
    assert.deepEqual(ghServer.gh.issueLabels(30), []);
    assert.equal((ghServer.gh.issueComments.get(30) ?? []).length, 0);
    assert.equal(aiCalls, 0);

    const before = ghServer.gh.requestLog.length;
    const edited = await runAction({ env, eventName: 'issues', eventPayload: issuePayload('edited', 31), sleepFn: async () => {} });
    const reopened = await runAction({ env, eventName: 'issues', eventPayload: issuePayload('reopened', 31), sleepFn: async () => {} });
    const labeled = await runAction({ env, eventName: 'issues', eventPayload: issuePayload('labeled', 31), sleepFn: async () => {} });
    assert.equal(edited.skipped, true);
    assert.equal(reopened.skipped, true);
    assert.equal(labeled.skipped, true);
    assert.match(edited.reason ?? '', /only issues\.opened/);
    assert.equal(ghServer.gh.requestLog.length, before, 'ignored actions make no API requests');
    assert.deepEqual(ghServer.gh.issueLabels(31), []);
    assert.equal(aiCalls, 0);
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('issue classification fails gracefully when AI is unavailable and never guesses labels', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-issues-ai-down-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const aiServer = await startFakeAI({ onChat: () => ({ status: 500, raw: { error: { message: 'down' } } }) });
  const ghServer = await startFakeGitHub((gh) => {
    seedIssueRepo(gh, issueConfigYaml(aiServer.baseUrl));
    gh.addIssue({ number: 40, title: 'Launcher crash', body: 'The launcher crashes on start.' });
  });
  try {
    const result = await runAction({
      env: issueEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'issues',
      eventPayload: issuePayload('opened', 40),
      sleepFn: async () => {}
    });
    assert.equal(result.mode, 'issues');
    assert.equal(result.skipped, false);
    assert.deepEqual(result.labelsApplied, []);
    assert.match(result.reason ?? '', /AI classification was unavailable/);
    assert.equal(result.issues?.aiStatus?.used, false);
    assert.deepEqual(ghServer.gh.issueLabels(40), []);
    assert.equal((ghServer.gh.issueComments.get(40) ?? []).length, 0);
    assert.equal(
      ghServer.gh.requestLog.some((request) => request.method === 'POST' && !request.path.endsWith('/reactions')),
      false
    );
    assert.deepEqual(
      ghServer.gh.issueReactions(40).filter((reaction) => reaction.user.login === ghServer.gh.bot.login).map((reaction) => reaction.content),
      ['confused'],
      'uncertain classification replaces the in-progress reaction without using a negative vote'
    );
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
