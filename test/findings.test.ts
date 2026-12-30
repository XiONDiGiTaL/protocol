import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDiffIndex } from '../src/diff.js';
import {
  computeFingerprint,
  dedupeCurrentFindings,
  finalizeFindings,
  reconcileFindings,
  type AnalysisCompleteness
} from '../src/findings.js';
import { defaultConfig } from '../src/config.js';
import {
  encodeStateMarker,
  findLatestReviewState,
  formatInlineComment,
  formatReviewSummary,
  parseStateMarker
} from '../src/reporting.js';
import type { Finding, RawFinding, ReviewState } from '../src/types.js';
import { redactSensitiveText, sanitizeModelText } from '../src/util.js';

const DIFF = buildDiffIndex([
  {
    filename: 'src/app.ts',
    status: 'modified',
    additions: 2,
    deletions: 0,
    changes: 2,
    patch: ['@@ -1,2 +1,4 @@', ' const header = true;', '+const query = buildQuery(name);', '+export { query };', ' export { header };'].join('\n')
  }
]);

function raw(overrides: Partial<RawFinding> = {}): RawFinding {
  return {
    source: 'ai',
    category: 'correctness',
    severity: 'medium',
    path: 'src/app.ts',
    line: 2,
    description: 'The query is built without checking for an empty name.',
    explanation: 'An empty name reaches the query builder.',
    consequences: 'The function may return an unexpected result.',
    recommendation: 'Validate name before calling buildQuery.',
    confidence: 0.8,
    ...overrides
  };
}

function finding(overrides: Partial<Finding> = {}): Finding {
  const base = raw(overrides);
  const finalized = finalizeFindings([base], { commitSha: 'sha1', diff: DIFF })[0];
  assert.ok(finalized);
  return { ...finalized, ...overrides };
}

test('fingerprints stay stable when the same line moves and change when the code changes', () => {
  const a = computeFingerprint(raw(), 'const query = buildQuery(name);');
  const b = computeFingerprint(raw(), '   const query =   buildQuery(name);  ');
  const c = computeFingerprint(raw(), 'const query = buildQuerySafe(name);');
  assert.equal(a, b);
  assert.notEqual(a, c);
  const deterministicA = computeFingerprint(raw({ source: 'deterministic', ruleId: 'rule-1' }), 'eval(x)');
  const deterministicB = computeFingerprint(raw({ source: 'deterministic', ruleId: 'rule-2' }), 'eval(x)');
  assert.notEqual(deterministicA, deterministicB);
});

test('deterministic findings win over AI findings at the same location', () => {
  const deterministic = finding({
    source: 'deterministic',
    ruleId: 'protocol/pattern/example',
    category: 'security',
    severity: 'high'
  });
  const ai = finding({
    source: 'ai',
    category: 'security',
    severity: 'high',
    description: 'AI repeats the same location.'
  });
  const deduped = dedupeCurrentFindings([ai, deterministic]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0]?.source, 'deterministic');
});

test('finalizeFindings drops paths outside the diff and marks inline capability', () => {
  const result = finalizeFindings(
    [
      raw({ path: 'src/app.ts', line: 2 }),
      raw({ path: 'src/other.ts', line: 1 }),
      raw({ path: '../escape.ts', line: 1 }),
      raw({ path: 'src/app.ts', line: 1 })
    ],
    { commitSha: 'sha1', diff: DIFF }
  );
  assert.equal(result.length, 2);
  assert.equal(result.find((item) => item.line === 2)?.inline, true);
});

test('reconciliation tracks new, existing, resolved, persisting, and regression states', () => {
  const secret = finding({
    source: 'deterministic',
    category: 'security',
    severity: 'critical',
    ruleId: 'protocol/secret-scan/github-token',
    description: 'A GitHub token appears in the pull request.',
    confidence: 0.98
  });
  const ai = finding({ description: 'AI finding on the added line.' });

  const first = reconcileFindings({
    previous: null,
    current: [secret, ai],
    headSha: 'sha1',
    completeness: { ai: true, secretScan: true, patternScan: true, semgrep: false, dependencyScan: false } satisfies AnalysisCompleteness,
    now: '2026-01-01T00:00:00.000Z'
  });
  assert.deepEqual(first.classified.map((item) => item.state).sort(), ['new', 'new']);
  assert.equal(first.state.run, 1);
  assert.equal(first.state.findings.length, 2);

  // AI unavailable, secret scanner ran: secret is resolved, AI finding persists untouched.
  const second = reconcileFindings({
    previous: first.state,
    current: [],
    headSha: 'sha2',
    completeness: { ai: false, secretScan: true, patternScan: true, semgrep: false, dependencyScan: false },
    now: '2026-01-02T00:00:00.000Z'
  });
  const secretSecond = second.classified.find((item) => item.finding.source === 'deterministic');
  const aiSecond = second.classified.find((item) => item.finding.source === 'ai');
  assert.equal(secretSecond?.state, 'resolved');
  assert.equal(aiSecond?.state, 'persisting');
  assert.equal(second.actionableOpen.length, 1, 'persisting AI finding remains open');
  const secretState = second.state.findings.find((item) => item.source === 'deterministic');
  const aiState = second.state.findings.find((item) => item.source === 'ai');
  assert.equal(secretState?.status, 'resolved');
  assert.equal(aiState?.status, 'open');
  assert.equal(aiState?.lastSeenSha, 'sha1', 'persisting finding is not marked as seen at the new SHA');

  // Both reappear after being resolved/previously seen.
  const third = reconcileFindings({
    previous: second.state,
    current: [secret, ai],
    headSha: 'sha3',
    completeness: { ai: true, secretScan: true, patternScan: true, semgrep: false, dependencyScan: false },
    now: '2026-01-03T00:00:00.000Z'
  });
  assert.equal(third.classified.find((item) => item.finding.source === 'deterministic')?.state, 'regression');
  assert.equal(third.classified.find((item) => item.finding.source === 'ai')?.state, 'existing');
  assert.equal(third.state.run, 3);
});

test('known false positives are tracked, suppressed, and can be re-enabled', () => {
  const ai = finding();
  const first = reconcileFindings({
    previous: null,
    current: [ai],
    headSha: 'sha1',
    completeness: { ai: true, secretScan: false, patternScan: false, semgrep: false, dependencyScan: false },
    falsePositiveFingerprints: new Set([ai.fingerprint])
  });
  assert.equal(first.classified[0]?.state, 'false_positive');
  assert.equal(first.actionableOpen.length, 0);
  assert.equal(first.state.findings[0]?.status, 'false_positive');

  // Removing it from the false-positive list makes it visible again without inventing a regression.
  const second = reconcileFindings({
    previous: first.state,
    current: [ai],
    headSha: 'sha2',
    completeness: { ai: true, secretScan: false, patternScan: false, semgrep: false, dependencyScan: false },
    falsePositiveFingerprints: new Set()
  });
  assert.equal(second.classified[0]?.state, 'existing');
  assert.equal(second.actionableOpen.length, 1);
  assert.equal(second.state.findings[0]?.status, 'open');
});

test('analysis that did not run never resolves earlier findings', () => {
  const ai = finding();
  const first = reconcileFindings({
    previous: null,
    current: [ai],
    headSha: 'sha1',
    completeness: { ai: true, secretScan: false, patternScan: false, semgrep: false, dependencyScan: false }
  });
  const second = reconcileFindings({
    previous: first.state,
    current: [],
    headSha: 'sha2',
    completeness: { ai: false, secretScan: false, patternScan: false, semgrep: false, dependencyScan: false }
  });
  assert.equal(second.classified[0]?.state, 'persisting');
  assert.equal(second.state.findings[0]?.status, 'open');
});

test('review state markers round-trip through compressed markers and reject garbage', () => {
  const state: ReviewState = {
    version: 1,
    headSha: 'abc123',
    reviewedAt: '2026-01-01T00:00:00.000Z',
    run: 2,
    findings: [
      {
        fingerprint: 'fp-1',
        source: 'deterministic',
        category: 'security',
        severity: 'critical',
        path: 'src/app.ts',
        line: 2,
        description: 'A secret appears in the diff.',
        recommendation: 'Remove and rotate it.',
        confidence: 0.98,
        ruleId: 'protocol/secret-scan/github-token',
        firstSeenSha: 'sha1',
        lastSeenSha: 'sha2',
        status: 'open'
      }
    ]
  };
  const marker = encodeStateMarker(state);
  assert.match(marker, /^<!-- protocol:state:v2:/);
  assert.deepEqual(parseStateMarker(`review body\n\n${marker}`), state);
  assert.equal(parseStateMarker('<!-- protocol:state:v2:not-valid -->'), null);
  assert.equal(parseStateMarker(marker.replace('protocol:state:v2:', 'protocol:state:v9:')), null);
});

test('only trusted authors can supply stored review history', () => {
  const valid: ReviewState = {
    version: 1,
    headSha: 'sha1',
    reviewedAt: '2026-01-01T00:00:00.000Z',
    run: 1,
    findings: []
  };
  const marker = encodeStateMarker(valid);
  const reviews = [
    {
      body: marker,
      user: { login: 'github-actions[bot]', type: 'Bot' }
    },
    {
      body: encodeStateMarker({ ...valid, headSha: 'attacker-sha' }),
      user: { login: 'attacker', type: 'User' }
    }
  ];
  assert.equal(findLatestReviewState(reviews, 'github-actions[bot]')?.headSha, 'sha1');
  assert.equal(findLatestReviewState(reviews, 'attacker')?.headSha, 'attacker-sha');
  assert.equal(findLatestReviewState(reviews, 'another-user')?.headSha, 'sha1');
});

test('model text is sanitized against marker injection, mentions, and scripts', () => {
  const dirty = 'Hi @maintainer <script>alert(1)</script> <!-- protocol:state:v2:AAAA --> #123\n\u0000end';
  const clean = sanitizeModelText(dirty);
  assert.ok(!clean.includes('<!--'));
  assert.ok(!clean.includes('<script'));
  assert.ok(!clean.includes('@maintainer'));
  assert.ok(!clean.includes('\u0000'));
  assert.match(clean, /@\u200bmaintainer/);
  assert.match(clean, /#\u200b123/);
});

test('credential redaction removes tokens, quoted assignments, and runtime secrets', () => {
  const token = 'ghp_' + 'a'.repeat(36);
  const text = `token = "${token}"\nconst apiKey = "super-secret-value-123456"\nheader ${'runtime-secret-value'}`;
  const redacted = redactSensitiveText(text, ['runtime-secret-value']);
  assert.ok(!redacted.includes(token));
  assert.ok(!redacted.includes('super-secret-value-123456'));
  assert.ok(!redacted.includes('runtime-secret-value'));
  assert.ok(redacted.includes('[REDACTED]'));
});

test('review summary includes severities, analysis status, AI distinction, and a state marker', () => {
  const config = defaultConfig();
  const deterministic = finding({
    source: 'deterministic',
    category: 'security',
    severity: 'high',
    ruleId: 'protocol/pattern/sql-template-interpolation',
    description: 'SQL text is built with template interpolation.'
  });
  const ai = finding({
    source: 'ai',
    category: 'correctness',
    severity: 'medium',
    line: 3,
    description: 'The return value may be undefined.',
    suggestedPatch: 'return query ?? null;'
  });
  const reconciled = reconcileFindings({
    previous: null,
    current: [deterministic, ai],
    headSha: 'abc1234567890',
    completeness: { ai: true, secretScan: false, patternScan: true, semgrep: false, dependencyScan: false }
  });
  const summary = formatReviewSummary({
    classified: reconciled.classified,
    state: reconciled.state,
    headSha: 'abc1234567890',
    aiStatus: {
      enabled: true,
      used: false,
      detail: 'No provider responded.',
      providers: [
        { provider: 'openrouter', outcome: 'rate_limited', cause: 'provider', detail: 'HTTP 429' }
      ]
    },
    toolStatuses: [
      { name: 'pattern-scan', status: 'executed', detail: '2 files scanned', findings: 1 },
      { name: 'dependency-scan', status: 'skipped', detail: 'Disabled in configuration.' }
    ],
    checks: [{ name: 'unit-tests', status: 'completed', conclusion: 'success' }],
    config,
    aiSummary: 'One possible issue.',
    reviewEvent: 'COMMENT',
    checkConclusion: 'failure',
    skippedSensitive: ['.env']
  });
  assert.match(summary, /## PRØTOCOL Review/);
  assert.match(summary, /High \| 1/);
  assert.match(summary, /AI findings are suggestions, not confirmed defects/);
  assert.match(summary, /unit-tests: completed\/success/);
  assert.match(summary, /provider-imposed/);
  assert.match(summary, /Sensitive file content was omitted/);
  const parsed = parseStateMarker(summary);
  assert.ok(parsed);
  assert.equal(parsed.headSha, 'abc1234567890');
  assert.equal(parsed.findings.length, 2);
});

test('inline comments validate line anchoring and mark AI suggestions clearly', () => {
  const ai = finding({ source: 'ai', line: 2, suggestedPatch: 'const value = validate(name);' });
  const reconciled = reconcileFindings({
    previous: null,
    current: [ai],
    headSha: 'sha1',
    completeness: { ai: true, secretScan: false, patternScan: false, semgrep: false, dependencyScan: false }
  });
  const body = formatInlineComment(reconciled.classified[0]!);
  assert.match(body, /AI suggestion · unverified/);
  assert.match(body, /Verification:\*\* unverified/);
  assert.match(body, /Suggested patch \(review before applying\)/);
  assert.doesNotMatch(body, /<!-- protocol:/);
});
