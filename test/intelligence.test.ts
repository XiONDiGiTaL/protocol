import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAction } from '../src/action.js';
import {
  INTELLIGENCE_MARKER,
  INTELLIGENCE_REPORT_TITLE,
  encodeIssueMarker,
  encodeStateMarker
} from './helpers/reporting-bridge.js';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.js';
import { startFakeAI } from './helpers/fake-ai.js';
import type { ReviewState, ReviewStateFinding } from '../src/types.js';

function intelligenceConfigYaml(publishReport = false): string {
  return `version: 1
pull_requests:
  ai:
    enabled: false
issues:
  labels:
    crash:
      description: Application crashes or terminates unexpectedly
    ui:
      description: User interface issue
    performance:
      description: Performance or responsiveness issue
    security:
      description: Security vulnerability
repository_intelligence:
  enabled: true
  recurring_issue_detection: true
  recurring_review_detection: true
  publish_report: ${publishReport ? 'true' : 'false'}
  lookback_days: 180
  max_issues: 50
  max_prs: 20
  max_comment_lookups: 50
  min_similarity: 0.35
`;
}

function envFor(gh: FakeGitHub, stateDir: string, outputPath: string, summaryPath: string): NodeJS.ProcessEnv {
  return {
    GITHUB_REPOSITORY: `${gh.owner}/${gh.repo}`,
    GITHUB_API_URL: gh.baseUrl,
    INPUT_GITHUB_TOKEN: gh.token,
    INPUT_CONFIG_PATH: '.github/protocol.yml',
    INPUT_MODE: 'auto',
    PROTOCOL_STATE_DIR: stateDir,
    GITHUB_OUTPUT: outputPath,
    GITHUB_STEP_SUMMARY: summaryPath
  };
}

function finding(overrides: Partial<ReviewStateFinding> & Pick<ReviewStateFinding, 'fingerprint' | 'path' | 'line' | 'description'>): ReviewStateFinding {
  return {
    source: 'deterministic',
    category: 'security',
    severity: 'high',
    recommendation: 'Fix the issue.',
    confidence: 0.9,
    ruleId: 'protocol/pattern/sql-template-interpolation',
    firstSeenSha: 'sha-a',
    lastSeenSha: 'sha-a',
    status: 'open',
    ...overrides
  };
}

function reviewState(prNumber: number, headSha: string, findings: ReviewStateFinding[]): string {
  const state: ReviewState = {
    version: 1,
    headSha,
    reviewedAt: new Date().toISOString(),
    run: 1,
    findings
  };
  return encodeStateMarker(state);
}

function seedIntelligenceRepo(gh: FakeGitHub, publishReport = false): void {
  gh.seedDefaultConfig(intelligenceConfigYaml(publishReport));
  const now = new Date().toISOString();
  // Two crash reports that share a classified component.
  gh.addIssue({
    number: 1,
    title: 'Launcher crashes when starting a game',
    body: 'The launcher closes immediately when I press Play. See PR #10.',
    labels: ['crash'],
    created_at: now,
    updated_at: now
  });
  gh.addIssueComment(
    1,
    encodeIssueMarker({
      version: 1,
      issue: 1,
      labels: ['crash'],
      component: 'launcher',
      summary: 'The launcher terminates during startup.',
      classifiedAt: now,
      sha: ''
    })
  );
  gh.addIssue({
    number: 2,
    title: 'Game launcher crash on Play',
    body: 'The launcher terminates after Play is pressed. Related to #11.',
    labels: ['crash'],
    created_at: now,
    updated_at: now
  });
  gh.addIssueComment(
    2,
    encodeIssueMarker({
      version: 1,
      issue: 2,
      labels: ['crash'],
      component: 'launcher',
      summary: 'Launcher crashes after pressing Play.',
      classifiedAt: now,
      sha: ''
    })
  );
  gh.addIssue({
    number: 3,
    title: 'Settings button is grayed out',
    body: 'The settings button cannot be clicked.',
    labels: ['ui'],
    created_at: now,
    updated_at: now
  });
  gh.addIssueComment(
    3,
    encodeIssueMarker({
      version: 1,
      issue: 3,
      labels: ['ui'],
      component: 'settings',
      summary: 'Settings button disabled.',
      classifiedAt: now,
      sha: ''
    })
  );
  gh.addIssue({
    number: 4,
    title: 'Documentation typo',
    body: 'A small typo in the readme.',
    labels: ['documentation'],
    created_at: now,
    updated_at: now
  });
  gh.addIssue({
    number: 5,
    title: 'Renderer lag while typing',
    body: 'The editor renderer becomes slow when typing.',
    labels: ['performance'],
    created_at: now,
    updated_at: now
  });
  gh.addIssueComment(
    5,
    encodeIssueMarker({
      version: 1,
      issue: 5,
      labels: ['performance'],
      component: 'renderer',
      summary: 'Typing lag in the renderer.',
      classifiedAt: now,
      sha: ''
    })
  );
  gh.addIssue({
    number: 6,
    title: 'Renderer freezes on large files',
    body: 'The editor renderer freezes with large documents.',
    labels: ['performance'],
    created_at: now,
    updated_at: now
  });
  gh.addIssueComment(
    6,
    encodeIssueMarker({
      version: 1,
      issue: 6,
      labels: ['performance'],
      component: 'renderer',
      summary: 'Renderer freezes for large files.',
      classifiedAt: now,
      sha: ''
    })
  );

  gh.addPull({
    number: 10,
    title: 'Add launcher startup',
    body: 'Fixes #1 and #2.',
    baseSha: gh.mainSha,
    headSha: 'pr10-sha',
    files: [{ filename: 'src/launcher/query.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }],
    updated_at: now
  });
  const state10 = reviewState(10, 'pr10-sha', [
    finding({
      fingerprint: 'sql-10',
      path: 'src/launcher/query.ts',
      line: 10,
      description: 'SQL text is built with template interpolation.'
    }),
    finding({
      fingerprint: 'ai-sec-10',
      source: 'ai',
      category: 'security',
      severity: 'high',
      path: 'src/launcher/main.ts',
      line: 4,
      description: 'Possible token exposure in launcher logging.',
      recommendation: 'Redact the token before logging.',
      ruleId: undefined,
      confidence: 0.75
    }),
    finding({
      fingerprint: 'sql-reg-10',
      path: 'src/launcher/auth.ts',
      line: 7,
      description: 'SQL text is built with template interpolation.',
      regression: true
    })
  ]);
  gh.addPullReview(10, { body: `Previous review\n${state10}`, event: 'COMMENT' });

  gh.addPull({
    number: 11,
    title: 'Update launcher queries',
    body: 'Fixes #2.',
    baseSha: gh.mainSha,
    headSha: 'pr11-sha',
    files: [{ filename: 'src/launcher/query.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }],
    updated_at: now
  });
  const state11 = reviewState(11, 'pr11-sha', [
    finding({
      fingerprint: 'sql-11',
      path: 'src/launcher/query.ts',
      line: 12,
      description: 'SQL text is built with template interpolation.'
    })
  ]);
  gh.addPullReview(11, { body: `Previous review\n${state11}`, event: 'COMMENT' });
}

test('repository intelligence finds recurring patterns and leaves all existing issues untouched', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-intel-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const reportPath = path.join(stateDir, 'report.md');
  const ghServer = await startFakeGitHub((gh) => seedIntelligenceRepo(gh, false));
  try {
    const result = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'schedule',
      eventPayload: {},
      now: new Date(),
      stateDir,
      reportPath
    });
    assert.equal(result.mode, 'intelligence');
    assert.equal(result.skipped, false);
    assert.ok(result.intelligence);
    assert.deepEqual(result.intelligence.summary, {
      issuesScanned: 6,
      prsScanned: 2,
      classifiedIssues: 5,
      reviewedPrs: 2,
      issuePatterns: 2,
      reviewPatterns: 1,
      unresolvedSecurity: 4,
      relationships: 3,
      regressions: 1
    });

    const report = await readFile(reportPath, 'utf8');
    assert.match(report, /# PRØTOCOL Repository Intelligence/);
    assert.match(report, /Repeated crash reports/);
    assert.match(report, /Repeated performance reports/);
    assert.match(report, /Potential recurring issue patterns: \*\*2\*\*/);
    assert.match(report, /component `launcher`/);
    assert.match(report, /Same label `crash` and component `launcher`/);
    assert.match(report, /\[#1\]/);
    assert.match(report, /\[#2\]/);
    assert.match(report, /possible pattern, not a confirmed root cause/);
    assert.match(report, /not a confirmed root cause/i);
    assert.match(report, /## Recurring review findings/);
    assert.match(report, /protocol\/pattern\/sql-template-interpolation/);
    assert.match(report, /Distinct pull requests:\*\* 2/);
    assert.match(report, /## Unresolved review findings/);
    assert.match(report, /## Unresolved security findings/);
    assert.match(report, /AI suggestion, unconfirmed/);
    assert.match(report, /deterministic finding/);
    assert.match(report, /## Regression patterns/);
    assert.match(report, /previously resolved finding reappeared/);
    assert.match(report, /Issue #1 ↔ \[PR #10\]/);
    assert.match(report, /Issue #2 ↔ \[PR #11\]/);
    assert.match(report, /Frequently affected components/);
    assert.match(report, /`src\/launcher`/);
    assert.match(report, /Existing issues are not modified/);
    assert.match(report, /Method and limits/);

    const summary = await readFile(summaryPath, 'utf8');
    assert.match(summary, /PRØTOCOL Repository Intelligence/);
    const outputs = await readFile(outputPath, 'utf8');
    assert.match(outputs, new RegExp(`report_path=${reportPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

    // No write methods may be used when publish_report is false.
    assert.ok(ghServer.gh.requestLog.every((request) => request.method === 'GET'));
    assert.deepEqual(ghServer.gh.issueLabels(1), ['crash']);
    assert.deepEqual(ghServer.gh.issueLabels(2), ['crash']);
    assert.equal(ghServer.gh.issueComments.get(1)?.length, 1);
    assert.equal(ghServer.gh.issueComments.get(2)?.length, 1);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('publish_report updates only the dedicated report issue, never classified issues', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-intel-publish-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const reportPath = path.join(stateDir, 'report.md');
  const ghServer = await startFakeGitHub((gh) => {
    seedIntelligenceRepo(gh, true);
    gh.addIssue({
      number: 99,
      title: INTELLIGENCE_REPORT_TITLE,
      body: `${INTELLIGENCE_MARKER}\n\nOld report`,
      labels: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
  });
  try {
    const firstIssueBefore = JSON.stringify(ghServer.gh.issues.get(1));
    const result = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'schedule',
      eventPayload: {},
      now: new Date(),
      stateDir,
      reportPath
    });
    assert.ok(result.intelligence);
    assert.match(result.intelligence.reportIssueUrl ?? '', /\/issues\/99$/);
    assert.equal(result.intelligence.summary.issuesScanned, 6, 'the dedicated report issue is excluded from analysis');
    const reportIssue = ghServer.gh.issues.get(99);
    assert.ok(reportIssue);
    assert.match(reportIssue.body ?? '', /PRØTOCOL Repository Intelligence/);
    assert.match(reportIssue.body ?? '', /Repeated crash reports/);
    assert.equal(JSON.stringify(ghServer.gh.issues.get(1)), firstIssueBefore, 'classified issue #1 is untouched');

    const writes = ghServer.gh.requestLog.filter((request) => request.method !== 'GET');
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.method, 'PATCH');
    assert.equal(writes[0]?.path, '/repos/XiONDiGiTaL/protocol/issues/99');

    // When no dedicated report issue exists, a new one is created.
    ghServer.gh.issues.delete(99);
    const second = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'schedule',
      eventPayload: {},
      now: new Date(),
      stateDir,
      reportPath
    });
    assert.ok(second.intelligence);
    const created = [...ghServer.gh.issues.values()].find((issue) => issue.title === INTELLIGENCE_REPORT_TITLE);
    assert.ok(created);
    assert.match(created.body ?? '', /PRØTOCOL Repository Intelligence/);
    assert.ok(created.body?.includes(INTELLIGENCE_MARKER));
    const posts = ghServer.gh.requestLog.filter((request) => request.method === 'POST' && request.path.endsWith('/issues'));
    assert.equal(posts.length, 1);
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('repository intelligence routes AI insights through the provider manager and keeps deterministic output when AI is unavailable', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-intel-ai-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const reportPath = path.join(stateDir, 'report.md');
  const aiServer = await startFakeAI({
    onChat: () => ({
      content: JSON.stringify({
        summary: 'Recurring launcher crashes and repeated SQL findings are potential priorities.',
        priorities: [
          {
            title: 'Investigate launcher crashes',
            reason: 'Two crash reports share the launcher component.',
            evidence: 'Issues #1 and #2'
          }
        ],
        recommendations: [
          { title: 'Add regression coverage', reason: 'Verify the launcher startup path before changing labels.' }
        ]
      })
    })
  });
  const ghServer = await startFakeGitHub((gh) => {
    seedIntelligenceRepo(gh, false);
    gh.setContent(
      gh.mainSha,
      '.github/protocol.yml',
      `version: 1
pull_requests:
  ai:
    enabled: true
    provider: custom
    model: test-model
    base_url: ${aiServer.baseUrl}
    fallback: []
    max_retries: 0
    structured_retries: 0
issues:
  labels:
    crash:
      description: Application crashes or terminates unexpectedly
    ui:
      description: User interface issue
    performance:
      description: Performance or responsiveness issue
    security:
      description: Security vulnerability
repository_intelligence:
  enabled: true
  recurring_issue_detection: true
  recurring_review_detection: true
  publish_report: false
  lookback_days: 180
  max_issues: 50
  max_prs: 20
  max_comment_lookups: 50
  min_similarity: 0.35
`
    );
  });
  try {
    const env = {
      ...envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      PROTOCOL_AI_API_KEY: 'test-ai-key'
    };
    const result = await runAction({
      env,
      eventName: 'schedule',
      eventPayload: {},
      now: new Date(),
      stateDir,
      reportPath
    });
    assert.ok(result.intelligence);
    assert.equal(result.intelligence.aiStatus?.used, true);
    assert.equal(aiServer.ai.chatBodies[0]?.model, 'test-model');
    const report = await readFile(reportPath, 'utf8');
    assert.match(report, /## AI insights \(unconfirmed\)/);
    assert.match(report, /Investigate launcher crashes/);
    assert.match(report, /Add regression coverage/);
    assert.match(report, /not confirmed root causes/i);
    assert.match(report, /## Recurring issue patterns/);
    const outputs = await readFile(outputPath, 'utf8');
    assert.match(outputs, /ai_status=AI available/);

    aiServer.ai.onChat = () => ({ status: 500, raw: { error: { message: 'temporarily unavailable' } } });
    const unavailable = await runAction({
      env,
      eventName: 'schedule',
      eventPayload: {},
      now: new Date(),
      stateDir,
      reportPath
    });
    assert.ok(unavailable.intelligence);
    assert.equal(unavailable.intelligence.aiStatus?.used, false);
    const fallbackReport = await readFile(reportPath, 'utf8');
    assert.match(fallbackReport, /AI insights were unavailable/);
    assert.match(fallbackReport, /## Recurring issue patterns/);
    assert.match(fallbackReport, /## Unresolved security findings/);
  } finally {
    await ghServer.close();
    await aiServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('repository intelligence is disabled cleanly when configured off', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'protocol-intel-off-'));
  const outputPath = path.join(stateDir, 'output.txt');
  const summaryPath = path.join(stateDir, 'summary.md');
  const ghServer = await startFakeGitHub((gh) => {
    seedIntelligenceRepo(gh, false);
    gh.setContent(
      gh.mainSha,
      '.github/protocol.yml',
      intelligenceConfigYaml(false).replace('enabled: true\n  recurring_issue_detection', 'enabled: false\n  recurring_issue_detection')
    );
  });
  try {
    const result = await runAction({
      env: envFor(ghServer.gh, stateDir, outputPath, summaryPath),
      eventName: 'schedule',
      eventPayload: {},
      stateDir
    });
    assert.equal(result.skipped, true);
    assert.match(result.reason ?? '', /disabled in configuration/);
    assert.ok(ghServer.gh.requestLog.every((request) => request.method === 'GET'));
  } finally {
    await ghServer.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
