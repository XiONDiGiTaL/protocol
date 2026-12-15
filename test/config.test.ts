import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ConfigError,
  defaultConfig,
  isBroadLabel,
  parseConfigText,
  validateConfig
} from '../src/config.js';

const SAMPLE = `version: 1

general:
  enabled: true

pull_requests:
  enabled: true

  review:
    categories:
      - correctness
      - security
      - performance
      - maintainability
      - testing

    minimum_severity: low
    duplicate_suppression: true

  ai:
    enabled: true
    provider: openrouter
    model: auto
    allow_paid_models: false

issues:
  enabled: true

  triggers:
    - opened

  existing_issues:
    modify: false
    backfill: false
    reclassify: false

  classification:
    minimum_confidence: 0.85
    allow_multiple_labels: true
    create_missing_labels: false
    post_comment: true

  labels:
    crash:
      description: Application crashes or terminates unexpectedly
    bug:
      description: Functional defect

reactions:
  enabled: true

  pull_requests:
    enabled: true
    in_progress: eyes
    approved: white_check_mark
    denied: x
    warning: warning
    remove_previous: true

  issues:
    enabled: true
    in_progress: eyes
    classified: white_check_mark
    uncertain: warning

  review_decisions:
    mode: comment_only
    approve_when_clean: false
    request_changes_on_high_severity: false

repository_intelligence:
  enabled: true
  recurring_issue_detection: true
  recurring_review_detection: true

security:
  least_privilege: true
  validate_inputs: true
  protect_secrets: true
`;

test('empty configuration returns safe defaults', () => {
  const config = parseConfigText('');
  assert.equal(config.version, 1);
  assert.equal(config.pull_requests.enabled, true);
  assert.equal(config.pull_requests.ai.provider, 'openrouter');
  assert.equal(config.pull_requests.ai.model, 'auto');
  assert.equal(config.pull_requests.ai.allow_paid_models, false);
  assert.deepEqual(config.issues.triggers, ['opened']);
  assert.equal(config.issues.classification.create_missing_labels, false);
  assert.equal(config.issues.existing_issues.modify, false);
  assert.equal(config.repository_intelligence.publish_report, false);
  assert.equal(config.reactions.enabled, true);
  assert.equal(config.reactions.pull_requests.enabled, true);
  assert.equal(config.reactions.pull_requests.in_progress, 'eyes');
  assert.equal(config.reactions.pull_requests.approved, 'white_check_mark');
  assert.equal(config.reactions.pull_requests.denied, 'x');
  assert.equal(config.reactions.pull_requests.warning, 'warning');
  assert.equal(config.reactions.pull_requests.remove_previous, true);
  assert.equal(config.reactions.issues.enabled, true);
  assert.equal(config.reactions.issues.in_progress, 'eyes');
  assert.equal(config.reactions.issues.classified, 'white_check_mark');
  assert.equal(config.reactions.issues.uncertain, 'warning');
  assert.equal(config.reactions.review_decisions.mode, 'comment_only');
  assert.equal(config.reactions.review_decisions.approve_when_clean, false);
  assert.equal(config.reactions.review_decisions.request_changes_on_high_severity, false);
});

test('the documented sample configuration validates', () => {
  const config = parseConfigText(SAMPLE);
  assert.equal(config.pull_requests.review.duplicate_suppression, true);
  assert.deepEqual(config.pull_requests.review.categories, [
    'correctness',
    'security',
    'performance',
    'maintainability',
    'testing'
  ]);
  assert.equal(config.issues.classification.minimum_confidence, 0.85);
  assert.equal(config.issues.labels.crash?.description, 'Application crashes or terminates unexpectedly');
  assert.equal(isBroadLabel('bug', config.issues.labels), true);
  assert.equal(isBroadLabel('crash', config.issues.labels), false);
});

test('existing issue modification can never be enabled', () => {
  for (const key of ['modify', 'backfill', 'reclassify']) {
    const yaml = `issues:\n  existing_issues:\n    ${key}: true\n`;
    assert.throws(() => parseConfigText(yaml), ConfigError);
  }
});

test('issue triggers are restricted to opened', () => {
  assert.throws(() => parseConfigText('issues:\n  triggers: [opened, edited]\n'), /only "opened" is supported/);
  assert.throws(() => parseConfigText('issues:\n  triggers: [reopened]\n'), ConfigError);
});

test('invalid configuration values produce clear paths', () => {
  assert.throws(() => parseConfigText('version: 2\n'), /version/);
  assert.throws(() => parseConfigText('pull_requests:\n  ai:\n    provider: paid-service\n'), /pull_requests\.ai\.provider/);
  assert.throws(() => parseConfigText('pull_requests:\n  ai:\n    provider: custom\n'), /base_url/);
  assert.throws(() => parseConfigText('security:\n  protect_secrets: false\n'), /security\.protect_secrets/);
  assert.throws(() => parseConfigText('pull_requests:\n  ai:\n    timeout_ms: 10\n'), /timeout_ms/);
  assert.throws(() => parseConfigText('unknown_section: true\n'), /unknown configuration key/);
  assert.throws(
    () => parseConfigText('issues:\n  classification:\n    minimum_confidence: 0.5\n    medium_confidence: 0.9\n'),
    /medium_confidence/
  );
});

test('reaction settings accept GitHub contents and documented aliases, and reject invalid values', () => {
  const config = parseConfigText(`reactions:
  enabled: true
  pull_requests:
    enabled: false
    in_progress: eyes
    approved: rocket
    denied: "-1"
    warning: confused
    remove_previous: false
  issues:
    enabled: false
    in_progress: mag
    classified: hooray
    uncertain: heart
  review_decisions:
    mode: comment_only
    approve_when_clean: false
    request_changes_on_high_severity: false
`);
  assert.equal(config.reactions.pull_requests.enabled, false);
  assert.equal(config.reactions.pull_requests.approved, 'rocket');
  assert.equal(config.reactions.pull_requests.denied, '-1');
  assert.equal(config.reactions.pull_requests.remove_previous, false);
  assert.equal(config.reactions.issues.in_progress, 'mag');
  assert.equal(config.reactions.issues.classified, 'hooray');
  assert.equal(config.reactions.issues.uncertain, 'heart');
  assert.throws(
    () => parseConfigText('reactions:\n  pull_requests:\n    approved: thumbsup\n'),
    /reactions\.pull_requests\.approved/
  );
  assert.throws(
    () => parseConfigText('reactions:\n  review_decisions:\n    mode: auto_approve\n'),
    /reactions\.review_decisions\.mode/
  );
  assert.throws(() => parseConfigText('reactions:\n  unknown: true\n'), /unknown configuration key/);
});

test('custom endpoints require https except for localhost', () => {
  const local = parseConfigText(
    'pull_requests:\n  ai:\n    provider: custom\n    model: local-model\n    base_url: http://127.0.0.1:11434/v1\n'
  );
  assert.equal(local.pull_requests.ai.base_url, 'http://127.0.0.1:11434/v1');
  assert.throws(
    () => parseConfigText('pull_requests:\n  ai:\n    provider: custom\n    base_url: http://example.com/v1\n'),
    /must use https/
  );
  const https = parseConfigText(
    'pull_requests:\n  ai:\n    provider: custom\n    base_url: https://llm.example.com/v1/\n'
  );
  assert.equal(https.pull_requests.ai.base_url, 'https://llm.example.com/v1');
});

test('custom label map replaces defaults and validates names', () => {
  const config = parseConfigText('issues:\n  labels:\n    custom-label:\n      description: Custom\n      broad: true\n');
  assert.deepEqual(Object.keys(config.issues.labels), ['custom-label']);
  assert.equal(isBroadLabel('custom-label', config.issues.labels), true);
  assert.throws(() => parseConfigText('issues:\n  labels:\n    "<bad>": {}\n'), /valid GitHub label name/);
});

test('repository protocol configuration validates with free-only AI defaults', () => {
  const repoConfig = parseConfigText(readFileSync('.github/protocol.yml', 'utf8'));
  assert.equal(repoConfig.pull_requests.ai.free_only, true);
  assert.deepEqual(repoConfig.pull_requests.ai.priority, ['openrouter', 'groq', 'nvidia']);
  assert.equal(repoConfig.pull_requests.ai.providers.openrouter?.model, 'openrouter/free');
  assert.equal(repoConfig.pull_requests.ai.providers.nvidia?.model, 'auto');
  assert.equal(repoConfig.pull_requests.ai.operations.review.enabled, true);
});

test('validateConfig is idempotent on defaults', () => {
  const config = validateConfig(defaultConfig());
  assert.deepEqual(config, defaultConfig());
});

test('free-only AI engine settings validate defaults, provider priority, per-operation settings, and invalid values', () => {
  const defaults = parseConfigText('');
  const ai = defaults.pull_requests.ai;
  assert.equal(ai.free_only, true);
  assert.equal(ai.allow_paid_models, false);
  assert.deepEqual(ai.priority, ['openrouter', 'groq']);
  assert.deepEqual(ai.fallback, ['groq']);
  assert.deepEqual(ai.providers, {});
  assert.equal(ai.max_context_chars, 60_000);
  assert.equal(ai.max_concurrency, 2);
  assert.equal(ai.cache.enabled, true);
  assert.equal(ai.cache.ttl_ms, 300_000);
  assert.equal(ai.fallback_behavior, 'next_provider');
  assert.equal(ai.operations.review.enabled, true);
  assert.equal(ai.operations.issues.enabled, true);
  assert.equal(ai.operations.intelligence.enabled, true);

  const configured = parseConfigText(`pull_requests:
  ai:
    enabled: true
    provider: openrouter
    model: auto
    free_only: true
    allow_paid_models: false
    priority: [groq, openrouter, nvidia]
    providers:
      openrouter:
        model: openrouter/free
        enabled: true
      groq:
        model: auto
        enabled: true
      nvidia:
        model: auto
        enabled: true
      custom:
        enabled: false
        free_confirmed: false
    fallback: [groq, nvidia]
    fallback_behavior: fail
    timeout_ms: 5000
    max_retries: 1
    max_retry_delay_ms: 500
    structured_retries: 0
    max_output_tokens: 2000
    max_context_chars: 10000
    max_concurrency: 1
    cache:
      enabled: true
      ttl_ms: 1000
      max_entries: 10
    operations:
      review:
        enabled: false
      issues:
        enabled: true
        model: test/free-model:free
      intelligence:
        enabled: true
        timeout_ms: 3000
        max_output_tokens: 1500
`);
  assert.deepEqual(configured.pull_requests.ai.priority, ['groq', 'openrouter', 'nvidia']);
  assert.equal(configured.pull_requests.ai.providers.openrouter?.model, 'openrouter/free');
  assert.equal(configured.pull_requests.ai.providers.nvidia?.model, 'auto');
  assert.equal(configured.pull_requests.ai.providers.custom?.enabled, false);
  assert.equal(configured.pull_requests.ai.fallback_behavior, 'fail');
  assert.equal(configured.pull_requests.ai.max_context_chars, 10_000);
  assert.equal(configured.pull_requests.ai.max_concurrency, 1);
  assert.equal(configured.pull_requests.ai.cache.max_entries, 10);
  assert.equal(configured.pull_requests.ai.operations.review.enabled, false);
  assert.equal(configured.pull_requests.ai.operations.issues.model, 'test/free-model:free');
  assert.equal(configured.pull_requests.ai.operations.intelligence.timeout_ms, 3_000);

  assert.throws(
    () => parseConfigText('pull_requests:\n  ai:\n    free_only: false\n'),
    /pull_requests\.ai\.free_only/
  );
  assert.throws(
    () => parseConfigText('pull_requests:\n  ai:\n    allow_paid_models: true\n'),
    /pull_requests\.ai\.allow_paid_models/
  );
  assert.throws(
    () => parseConfigText('pull_requests:\n  ai:\n    priority: []\n'),
    /pull_requests\.ai\.priority/
  );
  assert.throws(
    () => parseConfigText('pull_requests:\n  ai:\n    providers:\n      unknown:\n        model: x\n'),
    /pull_requests\.ai\.providers\.unknown/
  );
  assert.throws(
    () => parseConfigText('pull_requests:\n  ai:\n    operations:\n      unknown:\n        enabled: true\n'),
    /pull_requests\.ai\.operations\.unknown/
  );
  assert.throws(
    () => parseConfigText('pull_requests:\n  ai:\n    fallback_behavior: paid\n'),
    /pull_requests\.ai\.fallback_behavior/
  );
  assert.throws(
    () => parseConfigText('pull_requests:\n  ai:\n    operations:\n      review:\n        max_context_chars: 100\n'),
    /pull_requests\.ai\.operations\.review\.max_context_chars/
  );
});
