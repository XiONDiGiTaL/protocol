import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAction } from '../src/action.js';
import { startFakeAI, chatPrompt, type ChatResponse } from './helpers/fake-ai.js';
import { startFakeGitHub, type FakeGitHub, type FakePullFile } from './helpers/fake-github.js';
import { parseStateMarker } from '../src/reporting.js';

const SECRET_TOKEN = `ghp_${'A1b2C3d4E5f6'.repeat(3)}`;

function reviewConfigYaml(baseUrl: string, overrides: { policy?: string; aiEnabled?: boolean } = {}): string {
  return `version: 1
pull_requests:
  enabled: true
  review:
    categories: [correctness, security, performance, maintainability, testing]
    minimum_severity: low
    duplicate_suppression: true
    policy: ${overrides.policy ?? 'comment'}
    request_changes_on: high
    fail_check_on: high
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
    enabled: ${overrides.aiEnabled === false ? 'false' : 'true'}
    provider: custom
    model: test-model
    allow_paid_models: false
    fallback: []
    timeout_ms: 5000
    max_retries: 0
    max_retry_delay_ms: 100
    structured_retries: 0
    min_confidence: 0.6
    base_url: ${baseUrl}
issues:
  enabled: true
`;
}

function appContent(withSecret: boolean, withTodo: boolean): string {
  const lines = [
    "import { buildQuery } from './helper';",
    'export function findUser(db: any, name: string) {',
    "  return db.query(`SELECT * FROM users WHERE name = '${name}'`);"
  ];
  if (withTodo) lines.push('  // TODO: handle missing rows');
  if (withSecret) lines.push(`  const token = '${SECRET_TOKEN}';`);
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

function appPatch(withSecret: boolean, withTodo: boolean): string {
  const count = appContent(withSecret, withTodo).trimEnd().split('\n').length;
  const added = appContent(withSecret, withTodo)
    .trimEnd()
    .split('\n')
    .map((line) => `+${line}`)
    .join('\n');
  return `@@ -0,0 +1,${count} @@\n${added}`;
}

function baseEnv(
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

function basePullPayload(gh: FakeGitHub, headSha: string, number = 1): Record<string, unknown> {
  return {
    action: 'opened',
    pull_request: {
      number,
      base: { sha: gh.mainSha },
      head: { sha: headSha }
    }
  };
}

function seedBaseContext(gh: FakeGitHub, configYaml: string): void {
  gh.seedDefaultConfig(configYaml);
  gh.setContent(gh.mainSha, 'src/helper.ts', "export function buildQuery(name: string) { return { text: 'SELECT 1', values: [name] }; }\n");
  gh.setContent(gh.mainSha, 'src/app.test.ts', "import { findUser } from './app';\n// tests for findUser\n");
  gh.setContent(gh.mainSha, 'package.json', JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
}

function reviewResponse(findings: unknown[]): ChatResponse {
  return {
    content: JSON.stringify({
      summary: findings.length > 0 ? 'The change needs attention before merge.' : 'No new issues found.',
      findings
    })
  };
}

test('review flow: base config, redaction, inline comments, dedupe, resolution, and regression', async () => {
  const aiServer = await startFakeAI();
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-review-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  let aiFindings: unknown[] = [
    {
      severity: 'medium',
      category: 'correctness',
      path: 'src/app.ts',
      line: 4,
      evidence: '// TODO: handle missing rows',
      description: 'Missing handling for an empty result.',
      explanation: 'The added function does not show how it handles a missing user row.',
      consequences: 'Callers may receive an unexpected value.',
      recommendation: 'Return null or throw a defined error when no row is found.',
      suggestedPatch: 'if (!row) return null;',
      confidence: 0.82
    }
  ];
  aiServer.ai.onChat = () => reviewResponse(aiFindings);

  const ghServer = await startFakeGitHub((gh) => {
    seedBaseContext(gh, reviewConfigYaml(aiServer.baseUrl));
    // The head branch carries a different config. It must NOT be used for review.
    gh.setContent('0edcb9b9489be2dbfd472a3ea9d3faf1d67b374e', '.github/protocol.yml', reviewConfigYaml(aiServer.baseUrl, { policy: 'approve_when_clean', aiEnabled: false }));
    gh.setContent('0edcb9b9489be2dbfd472a3ea9d3faf1d67b374e', 'src/app.ts', appContent(true, true));
    gh.addIssue({
      number: 7,
      title: 'Find user query returns wrong rows',
      body: 'The user lookup returns unrelated rows when the name is missing.',
      labels: ['bug']
    });
    gh.addCheckRun('0edcb9b9489be2dbfd472a3ea9d3faf1d67b374e', { name: 'unit-tests', status: 'completed', conclusion: 'success' });
    const files: FakePullFile[] = [
      { filename: 'src/app.ts', status: 'added', additions: 6, patch: appPatch(true, true) }
    ];
    gh.addPull({
      number: 1,
      title: 'Add user lookup',
      body: 'Fixes #7\n\nAdds a user lookup helper.',
      baseSha: gh.mainSha,
      headSha: '0edcb9b9489be2dbfd472a3ea9d3faf1d67b374e',
      files
    });
  });

  try {
    const first = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: basePullPayload(ghServer.gh, '0edcb9b9489be2dbfd472a3ea9d3faf1d67b374e'),
      sleepFn: async () => {}
    });

    assert.equal(first.ok, true);
    assert.equal(first.mode, 'review');
    assert.equal(first.skipped, false);
    assert.ok(first.review);
    assert.equal(first.review.reviewEvent, 'COMMENT', 'base config policy is comment; head config must be ignored');
    assert.equal(first.review.checkConclusion, 'failure');
    assert.equal(first.review.openCount, 3);
    assert.equal(first.review.inlineComments, 3);
    assert.equal(first.review.aiStatus?.used, true);
    assert.equal(first.review.aiStatus?.providers[0]?.provider, 'custom');
    assert.equal(ghServer.gh.reviews.get(1)?.length, 1);

    const review = ghServer.gh.reviews.get(1)?.[0];
    assert.ok(review);
    assert.match(review.body, /## PRØTOCOL Review/);
    assert.match(review.body, /unit-tests: completed\/success/);
    assert.match(review.body, /The change needs attention before merge\./);
    const state = parseStateMarker(review.body);
    assert.ok(state);
    assert.equal(state.headSha, '0edcb9b9489be2dbfd472a3ea9d3faf1d67b374e');
    assert.equal(state.findings.filter((item) => item.status === 'open').length, 3);

    const comments = ghServer.gh.reviewComments.get(1) ?? [];
    assert.equal(comments.length, 3);
    const byLine = new Map(comments.map((comment) => [comment.line, comment]));
    assert.match(byLine.get(3)?.body ?? '', /deterministic finding/);
    assert.match(byLine.get(3)?.body ?? '', /SQL text is built with template interpolation/);
    assert.match(byLine.get(4)?.body ?? '', /AI suggestion · unverified/);
    assert.match(byLine.get(4)?.body ?? '', /Evidence \/ observed code/);
    assert.match(byLine.get(5)?.body ?? '', /GitHub access token appears/);
    assert.ok(comments.every((comment) => comment.side === 'RIGHT'));
    assert.ok(comments.every((comment) => !comment.body.includes(SECRET_TOKEN)));
    assert.ok(comments.every((comment) => !comment.body.includes('test-ai-key')));
    assert.ok(comments.every((comment) => !comment.body.includes('test-github-token')));

    const prompt = chatPrompt(aiServer.ai.chatBodies[0]!);
    assert.ok(prompt.includes('untrusted_repository_data'));
    assert.ok(prompt.includes('Find user query returns wrong rows'));
    assert.ok(prompt.includes('buildQuery'), 'related context from src/helper.ts is included');
    assert.ok(prompt.includes('src/app.test.ts'), 'related test file is included');
    assert.ok(!prompt.includes(SECRET_TOKEN), 'secret value is redacted before the AI request');
    assert.ok(!prompt.includes('test-github-token'));
    assert.ok(!prompt.includes('test-ai-key'));

    const protocolCheck = (ghServer.gh.checkRuns.get('0edcb9b9489be2dbfd472a3ea9d3faf1d67b374e') ?? []).find((check) => check.name === 'PRØTOCOL / Review');
    assert.ok(protocolCheck);
    assert.equal(protocolCheck.conclusion, 'failure');

    const outputs = await readFile(outputPath, 'utf8');
    assert.match(outputs, /findings_count=3/);
    assert.match(outputs, /check_conclusion=failure/);
    assert.match(outputs, /review_event=COMMENT/);
    const summary = await readFile(summaryPath, 'utf8');
    assert.match(summary, /PRØTOCOL Review/);
    assert.ok(ghServer.gh.requestLog.some((request) => request.path.endsWith('/contents/.github/protocol.yml') && request.query.ref === ghServer.gh.mainSha));

    // The same commit must not be reviewed twice.
    const repeated = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: basePullPayload(ghServer.gh, '0edcb9b9489be2dbfd472a3ea9d3faf1d67b374e'),
      sleepFn: async () => {}
    });
    assert.equal(repeated.skipped, true);
    assert.match(repeated.reason ?? '', /already reviewed/);
    assert.equal(ghServer.gh.reviews.get(1)?.length, 1);
    assert.equal((ghServer.gh.checkRuns.get('0edcb9b9489be2dbfd472a3ea9d3faf1d67b374e') ?? []).filter((check) => check.name === 'PRØTOCOL / Review').length, 1);

    // Second commit resolves the secret and AI finding; the SQL finding is suppressed as a duplicate inline comment.
    aiFindings = [];
    const head3 = '404833540c4c9b2a3e4dc4b2845a8225b9e19f3a';
    ghServer.gh.setContent(head3, 'src/app.ts', appContent(false, false));
    ghServer.gh.addPull({
      number: 1,
      title: 'Add user lookup',
      body: 'Fixes #7\n\nAdds a user lookup helper.',
      baseSha: ghServer.gh.mainSha,
      headSha: head3,
      files: [{ filename: 'src/app.ts', status: 'added', additions: 5, patch: appPatch(false, false) }]
    });
    const second = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: { action: 'synchronize', pull_request: { number: 1, base: { sha: ghServer.gh.mainSha }, head: { sha: head3 } } },
      sleepFn: async () => {}
    });
    assert.equal(second.mode, 'review');
    assert.ok(second.review);
    assert.equal(second.review.resolvedFindings, 2);
    assert.equal(second.review.inlineComments, 0, 'existing deterministic finding is not posted again');
    assert.equal(second.review.openCount, 1);
    assert.equal(second.review.checkConclusion, 'failure', 'the still-open high finding keeps the check failing');
    assert.equal(ghServer.gh.reviews.get(1)?.length, 2);
    const review2 = ghServer.gh.reviews.get(1)?.[1];
    assert.ok(review2);
    assert.match(review2.body, /Resolved since the previous review/);
    assert.equal(ghServer.gh.reviewComments.get(1)?.length, 3, 'no duplicate inline comments were posted');
    const state2 = parseStateMarker(review2.body);
    assert.ok(state2);
    assert.equal(state2.findings.find((item) => item.ruleId === 'protocol/secret-scan/github-token')?.status, 'resolved');
    assert.equal(state2.findings.find((item) => item.source === 'ai')?.status, 'resolved');
    assert.equal(state2.findings.find((item) => item.ruleId === 'protocol/pattern/sql-template-interpolation')?.status, 'open');

    // Third commit reintroduces the removed secret: it must be flagged as a regression.
    const head4 = '92e2e9b16c58c693403bb0bb85aca4af7bade772';
    ghServer.gh.setContent(head4, 'src/app.ts', appContent(true, false));
    ghServer.gh.addPull({
      number: 1,
      title: 'Add user lookup',
      body: 'Fixes #7\n\nAdds a user lookup helper.',
      baseSha: ghServer.gh.mainSha,
      headSha: head4,
      files: [{ filename: 'src/app.ts', status: 'added', additions: 5, patch: appPatch(true, false) }]
    });
    const third = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: { action: 'synchronize', pull_request: { number: 1, base: { sha: ghServer.gh.mainSha }, head: { sha: head4 } } },
      sleepFn: async () => {}
    });
    assert.ok(third.review);
    assert.equal(third.review.inlineComments, 1);
    const review3 = ghServer.gh.reviews.get(1)?.[2];
    assert.ok(review3);
    assert.match(review3.body, /Regression/);
    const lastComment = ghServer.gh.reviewComments.get(1)?.at(-1);
    assert.ok(lastComment);
    assert.match(lastComment.body, /Regression:\*\* this finding was previously reported as resolved/);
    assert.equal(lastComment.line, 4);
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('provider outages do not stop deterministic checks or review posting', async () => {
  const aiServer = await startFakeAI({ onChat: () => ({ status: 500, raw: { error: { message: 'upstream down' } } }) });
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-review-outage-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const ghServer = await startFakeGitHub((gh) => {
    seedBaseContext(gh, reviewConfigYaml(aiServer.baseUrl));
    gh.setContent('c299a4ba1a1f21cea8b61d5019ee49a8c86c9216', 'src/secret.ts', `export const leaked = '${SECRET_TOKEN}';\n`);
    gh.addPull({
      number: 2,
      title: 'Add secret accidentally',
      body: 'No linked issue.',
      baseSha: gh.mainSha,
      headSha: 'c299a4ba1a1f21cea8b61d5019ee49a8c86c9216',
      files: [{ filename: 'src/secret.ts', status: 'added', additions: 1, patch: `@@ -0,0 +1,1 @@\n+export const leaked = '${SECRET_TOKEN}';` }]
    });
  });
  try {
    const result = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: basePullPayload(ghServer.gh, 'c299a4ba1a1f21cea8b61d5019ee49a8c86c9216', 2),
      sleepFn: async () => {}
    });
    assert.equal(result.mode, 'review');
    assert.ok(result.review);
    assert.equal(result.review.aiStatus?.used, false);
    assert.equal(result.review.aiStatus?.providers[0]?.outcome, 'error');
    assert.equal(result.review.aiStatus?.providers[0]?.cause, 'provider');
    assert.equal(result.review.openCount, 1);
    assert.equal(result.review.checkConclusion, 'failure');
    assert.equal(ghServer.gh.reviews.get(2)?.length, 1);
    const body = ghServer.gh.reviews.get(2)?.[0]?.body ?? '';
    assert.match(body, /AI: unavailable for this run/);
    assert.match(body, /Deterministic finding/);
    assert.match(body, /provider-imposed/);
    assert.equal(ghServer.gh.reviewComments.get(2)?.length, 1);
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('review policies: approve clean PRs and fall back when GitHub rejects request-changes', async () => {
  const aiServer = await startFakeAI();
  aiServer.ai.onChat = () => reviewResponse([]);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-review-policy-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');

  const ghServer = await startFakeGitHub((gh) => {
    seedBaseContext(gh, reviewConfigYaml(aiServer.baseUrl, { policy: 'approve_when_clean' }));
    gh.setContent('7057b7962c60a9401d2008233576bbd6958b8db6', 'src/clean.ts', 'export const answer = 42;\n');
    gh.addPull({
      number: 3,
      title: 'Add constant',
      body: 'Safe change.',
      baseSha: gh.mainSha,
      headSha: '7057b7962c60a9401d2008233576bbd6958b8db6',
      files: [{ filename: 'src/clean.ts', status: 'added', additions: 1, patch: '@@ -0,0 +1,1 @@\n+export const answer = 42;' }]
    });
    gh.addPull({
      number: 4,
      title: 'Request changes target',
      body: 'Introduces SQL interpolation.',
      baseSha: gh.mainSha,
      headSha: '7057b7962c60a9401d2008233576bbd6958b8db6',
      files: [
        {
          filename: 'src/clean.ts',
          status: 'added',
          additions: 1,
          patch: '@@ -0,0 +1,1 @@\n+const q = db.query(`SELECT * FROM t WHERE id = ${id}`);'
        }
      ]
    });
  });
  try {
    const approved = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: basePullPayload(ghServer.gh, '7057b7962c60a9401d2008233576bbd6958b8db6', 3),
      sleepFn: async () => {}
    });
    assert.ok(approved.review);
    assert.equal(approved.review.reviewEvent, 'APPROVE');
    assert.equal(approved.review.checkConclusion, 'success');
    assert.equal(approved.review.openCount, 0);
    assert.equal(ghServer.gh.reviews.get(3)?.[0]?.event, 'APPROVE');

    // Configure request_changes for PR 4; fake GitHub rejects the event and PRØTOCOL must fall back to COMMENT.
    ghServer.gh.setContent(ghServer.gh.mainSha, '.github/protocol.yml', reviewConfigYaml(aiServer.baseUrl, { policy: 'request_changes' }));
    ghServer.gh.setContent('7057b7962c60a9401d2008233576bbd6958b8db6', 'src/clean.ts', 'const q = db.query(`SELECT * FROM t WHERE id = ${id}`);\n');
    ghServer.gh.rejectReviewEvents.add('REQUEST_CHANGES');
    const changed = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: { action: 'opened', pull_request: { number: 4, base: { sha: ghServer.gh.mainSha }, head: { sha: '7057b7962c60a9401d2008233576bbd6958b8db6' } } },
      sleepFn: async () => {}
    });
    assert.ok(changed.review);
    assert.equal(changed.review.reviewEvent, 'COMMENT');
    assert.equal(changed.review.checkConclusion, 'failure');
    const fallbackReview = ghServer.gh.reviews.get(4)?.[0];
    assert.ok(fallbackReview);
    assert.equal(fallbackReview.event, 'COMMENT');
    assert.match(fallbackReview.body, /policy event was rejected by GitHub/);
    assert.equal(fallbackReview.comments.length, 1);
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('review flow: zero changed files marks AI skipped and outcome incomplete, not a successful review', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-review-empty-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const aiServer = await startFakeAI();
  let aiCalls = 0;
  aiServer.ai.onChat = () => {
    aiCalls += 1;
    return { content: JSON.stringify({ summary: 'should not run', findings: [] }) };
  };
  const ghServer = await startFakeGitHub((gh) => {
    seedBaseContext(gh, reviewConfigYaml(aiServer.baseUrl));
    gh.addPull({
      number: 8,
      title: 'Empty pull request',
      body: 'No changed files.',
      baseSha: gh.mainSha,
      headSha: '8888888888888888888888888888888888888888',
      files: []
    });
  });
  try {
    const result = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: basePullPayload(ghServer.gh, '8888888888888888888888888888888888888888', 8),
      sleepFn: async () => {}
    });
    assert.equal(result.mode, 'review');
    assert.ok(result.review);
    assert.equal(result.review.outcome, 'incomplete');
    assert.equal(result.review.checkConclusion, 'neutral');
    assert.equal(result.review.analysisComplete, false);
    assert.equal(result.review.aiStatus?.used, false);
    assert.equal(result.review.aiStatus?.skipped, true);
    assert.equal(aiCalls, 0, 'AI must not be called when there are no changed files');
    const body = ghServer.gh.reviews.get(8)?.[0]?.body ?? '';
    assert.match(body, /Outcome:\*\* No changed files to analyze/);
    assert.match(body, /AI: skipped - No applicable changed files to analyze/);
    assert.match(body, /No code review or AI review was performed/);
    assert.match(body, /`ai-review`: skipped/);
    assert.doesNotMatch(body, /AI: unavailable/);
    assert.doesNotMatch(body, /No actionable issues were identified in this review/);
    const outputs = await readFile(outputPath, 'utf8');
    assert.match(outputs, /analysis_outcome=incomplete/);
    assert.match(outputs, /ai_status=AI skipped/);
    assert.match(outputs, /analysis_complete=false/);
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('review flow: AI findings with invalid line references are discarded and zero AI findings are reported as completed', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-review-invalid-line-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const aiServer = await startFakeAI();
  aiServer.ai.onChat = () =>
    reviewResponse([
      {
        severity: 'medium',
        category: 'correctness',
        path: 'src/ok.ts',
        line: 999,
        evidence: 'export const ok = true;',
        description: 'References a line that does not exist in the file.',
        explanation: 'The model fabricated an out-of-range line reference.',
        consequences: 'None; this must be discarded.',
        recommendation: 'Do not post.',
        confidence: 0.9
      }
    ]);
  const headSha = '9999999999999999999999999999999999999999';
  const ghServer = await startFakeGitHub((gh) => {
    seedBaseContext(gh, reviewConfigYaml(aiServer.baseUrl));
    gh.setContent(headSha, 'src/ok.ts', 'export const ok = true;\nexport const value = 1;\n');
    gh.addPull({
      number: 9,
      title: 'Add constants',
      body: 'Adds two constants.',
      baseSha: gh.mainSha,
      headSha,
      files: [
        {
          filename: 'src/ok.ts',
          status: 'added',
          additions: 2,
          patch: '@@ -0,0 +1,2 @@\n+export const ok = true;\n+export const value = 1;'
        }
      ]
    });
  });
  try {
    const result = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: basePullPayload(ghServer.gh, headSha, 9),
      sleepFn: async () => {}
    });
    assert.ok(result.review);
    assert.equal(result.review.outcome, 'passed');
    assert.equal(result.review.openCount, 0);
    assert.equal(result.review.analysisComplete, true);
    assert.equal(result.review.aiStatus?.used, true);
    const body = ghServer.gh.reviews.get(9)?.[0]?.body ?? '';
    assert.match(body, /AI: completed with no findings/);
    assert.match(body, /AI open: \*\*0\*\*/);
    assert.match(body, /`ai-review`: executed/);
    assert.equal(ghServer.gh.reviewComments.get(9)?.length ?? 0, 0);
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('review flow: AI response missing required evidence is marked failed, not successful', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-review-missing-evidence-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const aiServer = await startFakeAI();
  aiServer.ai.onChat = () =>
    reviewResponse([
      {
        severity: 'medium',
        category: 'correctness',
        path: 'src/ok.ts',
        line: 1,
        description: 'Claim without evidence.',
        explanation: 'No evidence field was returned.',
        consequences: 'Unknown.',
        recommendation: 'Add evidence.',
        confidence: 0.9
      }
    ]);
  const headSha = 'abababababababababababababababababababab';
  const ghServer = await startFakeGitHub((gh) => {
    seedBaseContext(gh, reviewConfigYaml(aiServer.baseUrl));
    gh.setContent(headSha, 'src/ok.ts', 'export const ok = true;\n');
    gh.addPull({
      number: 10,
      title: 'Add constant',
      body: 'Adds one constant.',
      baseSha: gh.mainSha,
      headSha,
      files: [
        {
          filename: 'src/ok.ts',
          status: 'added',
          additions: 1,
          patch: '@@ -0,0 +1,1 @@\n+export const ok = true;'
        }
      ]
    });
  });
  try {
    const result = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: basePullPayload(ghServer.gh, headSha, 10),
      sleepFn: async () => {}
    });
    assert.ok(result.review);
    assert.equal(result.review.outcome, 'incomplete');
    assert.equal(result.review.openCount, 0);
    assert.equal(result.review.analysisComplete, false);
    assert.equal(result.review.aiStatus?.used, false);
    assert.equal(result.review.aiStatus?.providers[0]?.outcome, 'invalid_response');
    assert.match(String(result.review.aiStatus?.providers[0]?.detail), /evidence must be a string/);
    const body = ghServer.gh.reviews.get(10)?.[0]?.body ?? '';
    assert.match(body, /AI: failed for this run/);
    assert.match(body, /AI analysis was unavailable/);
    assert.match(body, /`ai-review`: failed/);
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('unsupported pull request and issue actions are skipped before any write', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-skip-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const ghServer = await startFakeGitHub((gh) => seedBaseContext(gh, reviewConfigYaml('http://127.0.0.1:1/v1')));
  try {
    const closed = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'pull_request_target',
      eventPayload: { action: 'closed', pull_request: { number: 1, base: { sha: ghServer.gh.mainSha }, head: { sha: 'x' } } }
    });
    assert.equal(closed.skipped, true);
    assert.match(closed.reason ?? '', /not supported/);

    const edited = await runAction({
      env: baseEnv(ghServer.gh, stateDir, outputPath, summaryPath, { INPUT_MODE: 'issues' }),
      eventName: 'issues',
      eventPayload: { action: 'edited', issue: { number: 1 } }
    });
    assert.equal(edited.skipped, true);
    assert.match(edited.reason ?? '', /only issues\.opened/);
    assert.equal(ghServer.gh.requestLog.length, 0, 'skipped events make no API calls');
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
