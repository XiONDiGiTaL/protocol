import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAction } from '../src/action.js';
import { PR_SUMMARY_MARKER } from '../src/reporting.js';
import { startFakeAI } from './helpers/fake-ai.js';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.js';

type ReactionOptions = {
  reactionsEnabled?: boolean;
  prReactionsEnabled?: boolean;
  issueReactionsEnabled?: boolean;
  inProgress?: string;
  approved?: string;
  denied?: string;
  warning?: string;
  removePrevious?: boolean;
  policy?: string;
  failCheckOn?: string;
  decisionMode?: string;
  approveWhenClean?: boolean;
  requestChangesOnHigh?: boolean;
};

function bool(value: boolean | undefined, fallback: boolean): string {
  return String(value ?? fallback);
}

function reviewConfig(options: ReactionOptions = {}): string {
  return `version: 1
pull_requests:
  enabled: true
  review:
    categories: [correctness, security, performance, maintainability, testing]
    minimum_severity: low
    duplicate_suppression: true
    policy: ${options.policy ?? 'comment'}
    request_changes_on: high
    fail_check_on: ${options.failCheckOn ?? 'high'}
    max_inline_comments: 10
    max_context_files: 6
    context_char_budget: 15000
    secret_scan:
      enabled: true
    pattern_scan:
      enabled: true
    semgrep:
      enabled: false
    dependency_scan:
      enabled: false
    include_existing_checks: true
  ai:
    enabled: false
reactions:
  enabled: ${bool(options.reactionsEnabled, true)}
  pull_requests:
    enabled: ${bool(options.prReactionsEnabled, true)}
    in_progress: ${options.inProgress ?? 'eyes'}
    approved: ${options.approved ?? 'white_check_mark'}
    denied: ${options.denied ?? 'x'}
    warning: ${options.warning ?? 'warning'}
    remove_previous: ${bool(options.removePrevious, true)}
  issues:
    enabled: ${bool(options.issueReactionsEnabled, true)}
  review_decisions:
    mode: ${options.decisionMode ?? 'comment_only'}
    approve_when_clean: ${bool(options.approveWhenClean, false)}
    request_changes_on_high_severity: ${bool(options.requestChangesOnHigh, false)}
`;
}

function issueConfig(baseUrl: string, options: ReactionOptions = {}): string {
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
  classification:
    minimum_confidence: 0.85
    medium_confidence: 0.6
    allow_multiple_labels: true
    create_missing_labels: false
    post_comment: true
  labels:
    crash:
      description: Application crashes or terminates unexpectedly
    bug:
      description: Functional defect
      broad: true
reactions:
  enabled: ${bool(options.reactionsEnabled, true)}
  pull_requests:
    enabled: ${bool(options.prReactionsEnabled, false)}
  issues:
    enabled: ${bool(options.issueReactionsEnabled, true)}
    in_progress: eyes
    classified: white_check_mark
    uncertain: warning
`;
}

function envFor(
  gh: FakeGitHub,
  stateDir: string,
  outputPath: string,
  summaryPath: string,
  extra: Record<string, string> = {}
): NodeJS.ProcessEnv {
  return {
    GITHUB_REPOSITORY: `${gh.owner}/${gh.repo}`,
    GITHUB_API_URL: gh.baseUrl,
    INPUT_GITHUB_TOKEN: gh.token,
    INPUT_CONFIG_PATH: '.github/protocol.yml',
    INPUT_MODE: 'auto',
    PROTOCOL_AI_API_KEY: 'test-ai-key',
    PROTOCOL_STATE_DIR: stateDir,
    GITHUB_OUTPUT: outputPath,
    GITHUB_STEP_SUMMARY: summaryPath,
    ...extra
  };
}

function seedRepo(gh: FakeGitHub, configYaml: string): void {
  gh.seedDefaultConfig(configYaml);
  gh.setContent(gh.mainSha, 'package.json', JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
}

function addPullWithContent(
  gh: FakeGitHub,
  number: number,
  headSha: string,
  filename: string,
  content: string,
  extra: { user?: string } = {}
): void {
  gh.setContent(headSha, filename, content);
  const lines = content.trimEnd().split('\n');
  const patch = `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}`;
  gh.addPull({
    number,
    title: `Reaction test PR #${number}`,
    body: '',
    baseSha: gh.mainSha,
    headSha,
    ...(extra.user ? { user: extra.user } : {}),
    files: [
      {
        filename,
        status: 'added',
        additions: lines.length,
        deletions: 0,
        changes: lines.length,
        patch
      }
    ]
  });
}

function pullPayload(action: string, number: number, headSha: string, baseSha: string): Record<string, unknown> {
  return {
    action,
    pull_request: {
      number,
      base: { sha: baseSha },
      head: { sha: headSha }
    }
  };
}

function summaryComments(gh: FakeGitHub, prNumber: number): Array<{ id: number; body: string }> {
  return (gh.issueComments.get(prNumber) ?? []).filter((comment) => comment.body.includes(PR_SUMMARY_MARKER));
}

function botReactions(list: Array<{ content: string; user: Record<string, unknown> }>, botLogin: string): string[] {
  return list.filter((reaction) => reaction.user.login === botLogin).map((reaction) => reaction.content);
}

const CLEAN = 'export const answer = 42;\n';
const HIGH_FINDING = 'export function run(input: string) { return eval(input); }\n';
const WARNING_FINDING = "export const factory = new Function('return 1');\n";

test('clean review creates a summary comment with in-progress eyes, then replaces it with completion reaction and badge', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-reactions-clean-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const ghServer = await startFakeGitHub((gh) => {
    seedRepo(gh, reviewConfig());
    addPullWithContent(gh, 1, '7057b7962c60a9401d2008233576bbd6958b8db6', 'src/clean.ts', CLEAN);
  });
  try {
    const result = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 1, '7057b7962c60a9401d2008233576bbd6958b8db6', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.equal(result.ok, true);
    assert.ok(result.review);
    assert.equal(result.review.reviewEvent, 'COMMENT', 'comment-only mode must not approve');
    assert.equal(result.review.checkConclusion, 'success');
    assert.equal(result.review.reactions?.outcome, 'clean');
    assert.equal(result.review.reactions?.statusEmoji, '✅');
    assert.equal(result.review.reactions?.inProgressReaction, 'eyes');
    assert.equal(result.review.reactions?.finalReaction, 'rocket');
    assert.equal(result.review.reactions?.summaryCommentUpdated, true);

    const summaries = summaryComments(ghServer.gh, 1);
    assert.equal(summaries.length, 1);
    const summary = summaries[0]!;
    assert.match(summary.body, /^## ✅ PRØTOCOL Review — No actionable findings detected/m);
    assert.match(summary.body, /No actionable issues were identified in this review\. This review does not guarantee that the code is bug-free\./);
    assert.deepEqual(botReactions(ghServer.gh.issueCommentReactions(summary.id), ghServer.gh.bot.login), ['rocket']);

    const posts = ghServer.gh.requestLog
      .filter((request) => request.method === 'POST' && request.path.endsWith('/reactions'))
      .map((request) => (request.body as Record<string, unknown>).content);
    assert.deepEqual(posts, ['eyes', 'rocket'], 'eyes is posted first, then removed before the final reaction');
    const deleted = ghServer.gh.requestLog.filter((request) => request.method === 'DELETE' && request.path.includes('/reactions/'));
    assert.equal(deleted.length, 1);
    assert.match(deleted[0]!.path, /\/reactions\/\d+$/);

    const review = ghServer.gh.reviews.get(1)?.[0];
    assert.ok(review);
    assert.equal(review.event, 'COMMENT');
    assert.match(review.body, /No actionable issues were identified in this review\. This does not guarantee that the code is bug-free\./);
    assert.equal(ghServer.gh.reviews.get(1)?.some((item) => item.event === 'APPROVE' || item.event === 'REQUEST_CHANGES'), false);

    // Repeated execution of the same commit skips before starting a new cycle.
    const requestCountBefore = ghServer.gh.requestLog.length;
    const repeated = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 1, '7057b7962c60a9401d2008233576bbd6958b8db6', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.equal(repeated.skipped, true);
    assert.equal(summaryComments(ghServer.gh, 1).length, 1);
    assert.deepEqual(botReactions(ghServer.gh.issueCommentReactions(summary.id), ghServer.gh.bot.login), ['rocket']);
    assert.equal(
      ghServer.gh.requestLog
        .slice(requestCountBefore)
        .some((request) => ['POST', 'PATCH', 'DELETE'].includes(request.method)),
      false,
      'skipped duplicate execution does not add or change reactions'
    );
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('blocking findings use the denied reaction and warning-only findings use the warning reaction without native decisions', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-reactions-outcomes-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const ghServer = await startFakeGitHub((gh) => {
    seedRepo(gh, reviewConfig());
    addPullWithContent(gh, 2, '474b188182f4780d1f7e882a72adcfff0b1ccad0', 'src/eval.ts', HIGH_FINDING);
    addPullWithContent(gh, 3, '80eaa206e78cc2aa8e40ac9bf4b3162832d1b66a', 'src/warn.ts', WARNING_FINDING);
  });
  try {
    const denied = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 2, '474b188182f4780d1f7e882a72adcfff0b1ccad0', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.ok(denied.review);
    assert.equal(denied.review.reviewEvent, 'COMMENT', 'comment-only mode must not request changes');
    assert.equal(denied.review.checkConclusion, 'failure');
    assert.equal(denied.review.reactions?.outcome, 'changes_required');
    assert.equal(denied.review.reactions?.statusEmoji, '❌');
    assert.equal(denied.review.reactions?.finalReaction, 'confused');
    const deniedSummary = summaryComments(ghServer.gh, 2)[0]!;
    assert.match(deniedSummary.body, /^## ❌ PRØTOCOL Review — Changes required/m);
    assert.match(deniedSummary.body, /Changes are required before merge\./);
    assert.match(deniedSummary.body, /\| High \| 1 \|/);
    assert.match(deniedSummary.body, /\[detailed review and inline findings\]\(https:\/\/github\.com\/XiONDiGiTaL\/protocol\/pull\/2#pullrequestreview-\d+\)/);
    assert.deepEqual(botReactions(ghServer.gh.issueCommentReactions(deniedSummary.id), ghServer.gh.bot.login), ['confused']);
    assert.equal(ghServer.gh.reviews.get(2)?.[0]?.event, 'COMMENT');

    const warning = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 3, '80eaa206e78cc2aa8e40ac9bf4b3162832d1b66a', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.ok(warning.review);
    assert.equal(warning.review.reviewEvent, 'COMMENT');
    assert.equal(warning.review.checkConclusion, 'success', 'medium warning stays non-blocking at the default check threshold');
    assert.equal(warning.review.reactions?.outcome, 'warning');
    assert.equal(warning.review.reactions?.statusEmoji, '⚠️');
    assert.equal(warning.review.reactions?.finalReaction, 'confused');
    const warningSummary = summaryComments(ghServer.gh, 3)[0]!;
    assert.match(warningSummary.body, /^## ⚠️ PRØTOCOL Review — Warnings only/m);
    assert.match(warningSummary.body, /Only lower-severity concerns or non-blocking recommendations were identified\./);
    assert.match(warningSummary.body, /No critical or high-severity blocking defects were detected/);
    assert.match(warningSummary.body, /\| Medium \| 1 \|/);
    assert.deepEqual(botReactions(ghServer.gh.issueCommentReactions(warningSummary.id), ghServer.gh.bot.login), ['confused']);
    assert.equal(ghServer.gh.reviews.get(3)?.[0]?.event, 'COMMENT');
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('new commits reuse the summary comment, replace outdated reactions, preserve human reactions, and mark findings resolved', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-reactions-update-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const ghServer = await startFakeGitHub((gh) => {
    seedRepo(gh, reviewConfig());
    addPullWithContent(gh, 4, '25c25b2a59496ab3130e545dde379d194750e7d2', 'src/app.ts', CLEAN);
  });
  try {
    const first = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 4, '25c25b2a59496ab3130e545dde379d194750e7d2', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.equal(first.review?.reactions?.outcome, 'clean');
    const summary = summaryComments(ghServer.gh, 4)[0]!;
    assert.ok(summary);
    assert.deepEqual(botReactions(ghServer.gh.issueCommentReactions(summary.id), ghServer.gh.bot.login), ['rocket']);

    const humanRocket = ghServer.gh.addIssueCommentReaction(summary.id, 'rocket', { login: 'human-reviewer', type: 'User' });
    const humanEyes = ghServer.gh.addIssueCommentReaction(summary.id, 'eyes', { login: 'human-reviewer', type: 'User' });

    // A new commit introduces a blocking finding. The old completion reaction must not remain.
    addPullWithContent(ghServer.gh, 4, 'dd3abccf56c9bbd1e5f8552b7fe4e03a09a63310', 'src/app.ts', HIGH_FINDING);
    const second = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('synchronize', 4, 'dd3abccf56c9bbd1e5f8552b7fe4e03a09a63310', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.ok(second.review);
    assert.equal(second.review.reactions?.outcome, 'changes_required');
    assert.equal(second.review.reactions?.statusEmoji, '❌');
    assert.equal(second.review.reactions?.summaryCommentId, first.review.reactions?.summaryCommentId);
    assert.equal(summaryComments(ghServer.gh, 4).length, 1, 'the same summary comment is updated');
    const updated = summaryComments(ghServer.gh, 4)[0]!;
    assert.equal(updated.id, summary.id);
    assert.match(updated.body, /^## ❌ PRØTOCOL Review — Changes required/m);
    assert.deepEqual(botReactions(ghServer.gh.issueCommentReactions(summary.id), ghServer.gh.bot.login), ['confused']);
    const afterSecond = ghServer.gh.issueCommentReactions(summary.id);
    assert.ok(afterSecond.some((reaction) => reaction.id === humanRocket.id), 'human rocket reaction remains');
    assert.ok(afterSecond.some((reaction) => reaction.id === humanEyes.id), 'human eyes reaction remains');
    assert.equal(ghServer.gh.reviews.get(4)?.length, 2);

    // A later commit resolves the finding and refreshes the reaction again.
    addPullWithContent(ghServer.gh, 4, 'd71a61c5d09e43436d55cb5bfcc7bfd99dc82818', 'src/app.ts', CLEAN);
    const third = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('synchronize', 4, 'd71a61c5d09e43436d55cb5bfcc7bfd99dc82818', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.ok(third.review);
    assert.equal(third.review.resolvedFindings, 1);
    assert.equal(third.review.reactions?.outcome, 'clean');
    assert.equal(third.review.reactions?.statusEmoji, '✅');
    assert.equal(third.review.reactions?.summaryCommentId, first.review.reactions?.summaryCommentId);
    assert.equal(summaryComments(ghServer.gh, 4).length, 1);
    assert.match(summaryComments(ghServer.gh, 4)[0]!.body, /^## ✅ PRØTOCOL Review — No actionable findings detected/m);
    assert.deepEqual(botReactions(ghServer.gh.issueCommentReactions(summary.id), ghServer.gh.bot.login), ['rocket']);
    const afterThird = ghServer.gh.issueCommentReactions(summary.id);
    assert.ok(afterThird.some((reaction) => reaction.id === humanRocket.id));
    assert.ok(afterThird.some((reaction) => reaction.id === humanEyes.id));
    assert.equal(ghServer.gh.requestLog.some((request) => request.method === 'DELETE' && request.path.includes('/reactions/') && request.path.endsWith(`/${humanRocket.id}`)), false);
    assert.equal(ghServer.gh.requestLog.some((request) => request.method === 'DELETE' && request.path.includes('/reactions/') && request.path.endsWith(`/${humanEyes.id}`)), false);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('review decisions are separate from reactions, support approve and request changes, and block self-approval and duplicates', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-reactions-decisions-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const ghServer = await startFakeGitHub((gh) => {
    seedRepo(
      gh,
      reviewConfig({
        decisionMode: 'approve_when_clean',
        approveWhenClean: true
      })
    );
    addPullWithContent(gh, 10, '1ff0a1f36ef926bcc16560e1e8872f740480fe99', 'src/clean.ts', CLEAN);
    addPullWithContent(gh, 11, '243f0533257416f84058a3b74ad34a6dea99c6d2', 'src/clean.ts', CLEAN, { user: 'github-actions[bot]' });
  });
  try {
    const approved = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 10, '1ff0a1f36ef926bcc16560e1e8872f740480fe99', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.ok(approved.review);
    assert.equal(approved.review.reviewEvent, 'APPROVE');
    assert.equal(approved.review.reactions?.outcome, 'clean');
    assert.equal(ghServer.gh.reviews.get(10)?.[0]?.event, 'APPROVE');
    assert.equal(ghServer.gh.reviews.get(10)?.[0]?.state, 'APPROVED');

    // A forced re-review of the same commit must not issue a second approval.
    const forced = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath, { INPUT_FORCE: 'true' }),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 10, '1ff0a1f36ef926bcc16560e1e8872f740480fe99', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.ok(forced.review);
    assert.equal(forced.review.reviewEvent, 'COMMENT');
    assert.equal(ghServer.gh.reviews.get(10)?.filter((review) => review.event === 'APPROVE').length, 1);
    assert.equal(ghServer.gh.reviews.get(10)?.at(-1)?.event, 'COMMENT');
    assert.equal(summaryComments(ghServer.gh, 10).length, 1);

    const self = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 11, '243f0533257416f84058a3b74ad34a6dea99c6d2', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.ok(self.review);
    assert.equal(self.review.reviewEvent, 'COMMENT', 'PRØTOCOL must not approve its own pull request');
    assert.equal(ghServer.gh.reviews.get(11)?.[0]?.event, 'COMMENT');
    assert.equal(self.review.reactions?.outcome, 'clean');

    // Explicit request-changes configuration with comment-only default mode.
    ghServer.gh.setContent(
      ghServer.gh.mainSha,
      '.github/protocol.yml',
      reviewConfig({ requestChangesOnHigh: true })
    );
    addPullWithContent(ghServer.gh, 12, '474b188182f4780d1f7e882a72adcfff0b1ccad0', 'src/eval.ts', HIGH_FINDING);
    addPullWithContent(ghServer.gh, 13, '80eaa206e78cc2aa8e40ac9bf4b3162832d1b66a', 'src/warn.ts', WARNING_FINDING);
    const changes = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 12, '474b188182f4780d1f7e882a72adcfff0b1ccad0', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.equal(changes.review?.reviewEvent, 'REQUEST_CHANGES');
    assert.equal(ghServer.gh.reviews.get(12)?.[0]?.event, 'REQUEST_CHANGES');
    assert.equal(ghServer.gh.reviews.get(12)?.[0]?.state, 'CHANGES_REQUESTED');
    assert.equal(changes.review?.reactions?.outcome, 'changes_required');

    const forcedChanges = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath, { INPUT_FORCE: 'true' }),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 12, '474b188182f4780d1f7e882a72adcfff0b1ccad0', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.equal(forcedChanges.review?.reviewEvent, 'COMMENT');
    assert.equal(ghServer.gh.reviews.get(12)?.filter((review) => review.event === 'REQUEST_CHANGES').length, 1);
    assert.equal(ghServer.gh.reviews.get(12)?.at(-1)?.event, 'COMMENT');

    const warning = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 13, '80eaa206e78cc2aa8e40ac9bf4b3162832d1b66a', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.equal(warning.review?.reviewEvent, 'COMMENT', 'medium finding does not meet the high-severity request-changes gate');
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('reaction failures do not prevent the review or check from completing', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-reactions-failure-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const ghServer = await startFakeGitHub((gh) => {
    seedRepo(gh, reviewConfig());
    addPullWithContent(gh, 20, 'eec3022ecaf5c39bba51cf2da9b7e0be8caa8692', 'src/eval.ts', HIGH_FINDING);
    gh.failReactionsStatus = 500;
  });
  try {
    const result = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: pullPayload('opened', 20, 'eec3022ecaf5c39bba51cf2da9b7e0be8caa8692', ghServer.gh.mainSha),
      sleepFn: async () => {}
    });
    assert.equal(result.ok, true);
    assert.equal(result.skipped, false);
    assert.ok(result.review);
    assert.equal(ghServer.gh.reviews.get(20)?.length, 1);
    assert.ok((ghServer.gh.checkRuns.get('eec3022ecaf5c39bba51cf2da9b7e0be8caa8692') ?? []).some((check) => check.name === 'PRØTOCOL / Review'));
    assert.equal(result.review.reactions?.outcome, 'changes_required');
    assert.equal(result.review.reactions?.summaryCommentUpdated, true);
    assert.match(result.review.reactions?.error ?? '', /Reaction service unavailable/);
    assert.equal(result.review.reactions?.finalReaction, undefined);
    const summary = summaryComments(ghServer.gh, 20)[0]!;
    assert.match(summary.body, /^## ❌ PRØTOCOL Review — Changes required/m);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('issue reactions are independent, preserve human reactions, and use classified or uncertain status results', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-reactions-issues-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  let response: { labels: Array<{ name: string; confidence: number; reason: string }>; summary?: string } = {
    labels: [{ name: 'crash', confidence: 0.96, reason: 'The program crashes.' }],
    summary: 'The program crashes on startup.'
  };
  const aiServer = await startFakeAI();
  aiServer.ai.onChat = () => ({ content: JSON.stringify(response) });
  const ghServer = await startFakeGitHub((gh) => {
    seedRepo(gh, issueConfig(aiServer.baseUrl));
    gh.addLabel('crash', 'Application crashes or terminates unexpectedly');
    gh.addLabel('bug', 'Functional defect');
    gh.addIssue({ number: 50, title: 'Launcher crashes', body: 'It closes on launch.' });
    gh.addIssue({ number: 51, title: 'Unclear problem', body: 'Something is wrong.' });
    gh.addIssue({ number: 52, title: 'Reaction toggle test', body: 'The app crashes.' });
  });
  try {
    const human = ghServer.gh.addIssueReaction(50, 'eyes', { login: 'human-reviewer', type: 'User' });
    const env = envFor(ghServer.gh, stateDir, outputPath, summaryPath);
    const classified = await runAction({
      env,
      eventName: 'issues',
      eventPayload: { action: 'opened', issue: { number: 50 } },
      sleepFn: async () => {}
    });
    assert.equal(classified.mode, 'issues');
    assert.deepEqual(classified.labelsApplied, ['crash']);
    assert.equal(classified.issues?.reactions?.outcome, 'classified');
    assert.equal(classified.issues?.reactions?.statusEmoji, '✅');
    assert.equal(classified.issues?.reactions?.inProgressReaction, 'eyes');
    assert.equal(classified.issues?.reactions?.finalReaction, 'rocket');
    const issue50Reactions = ghServer.gh.issueReactions(50);
    assert.ok(issue50Reactions.some((reaction) => reaction.id === human.id), 'human issue reaction is untouched');
    assert.deepEqual(botReactions(issue50Reactions, ghServer.gh.bot.login), ['rocket']);
    assert.equal(
      ghServer.gh.requestLog.some((request) => request.method === 'POST' && request.path.endsWith('/pulls/1/comments')),
      false,
      'PR reactions are disabled independently'
    );

    // Low-confidence classification is uncertain: warning status, never a negative vote.
    response = { labels: [] };
    const uncertain = await runAction({
      env,
      eventName: 'issues',
      eventPayload: { action: 'opened', issue: { number: 51 } },
      sleepFn: async () => {}
    });
    assert.equal(uncertain.issues?.reactions?.outcome, 'uncertain');
    assert.equal(uncertain.issues?.reactions?.statusEmoji, '⚠️');
    assert.equal(uncertain.issues?.reactions?.finalReaction, 'confused');
    assert.deepEqual(botReactions(ghServer.gh.issueReactions(51), ghServer.gh.bot.login), ['confused']);
    assert.equal(
      ghServer.gh.requestLog.some((request) => request.method === 'POST' && request.path.includes('/reactions') && ['x', '-1'].includes(String((request.body as Record<string, unknown>).content))),
      false,
      'issue classification never uses a negative vote or invalid x reaction'
    );

    // Disabling issue reactions stops them independently while labels still apply.
    ghServer.gh.setContent(ghServer.gh.mainSha, '.github/protocol.yml', issueConfig(aiServer.baseUrl, { issueReactionsEnabled: false }));
    response = { labels: [{ name: 'crash', confidence: 0.97, reason: 'Crash reported.' }] };
    const before = ghServer.gh.requestLog.length;
    const disabled = await runAction({
      env,
      eventName: 'issues',
      eventPayload: { action: 'opened', issue: { number: 52 } },
      sleepFn: async () => {}
    });
    assert.deepEqual(disabled.labelsApplied, ['crash']);
    assert.equal(disabled.issues?.reactions, undefined);
    assert.equal(
      ghServer.gh.requestLog.slice(before).some((request) => request.path.includes('/reactions')),
      false,
      'issues reaction toggle is independent'
    );

    // Reaction API failures do not block issue classification.
    ghServer.gh.setContent(ghServer.gh.mainSha, '.github/protocol.yml', issueConfig(aiServer.baseUrl));
    ghServer.gh.addIssue({ number: 53, title: 'Crash with reaction failure', body: 'It crashes.' });
    ghServer.gh.failReactionsStatus = 500;
    const failedReaction = await runAction({
      env,
      eventName: 'issues',
      eventPayload: { action: 'opened', issue: { number: 53 } },
      sleepFn: async () => {}
    });
    assert.deepEqual(failedReaction.labelsApplied, ['crash']);
    assert.ok(failedReaction.issues?.reactions?.error);
    assert.deepEqual(ghServer.gh.issueLabels(53), ['crash']);
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
