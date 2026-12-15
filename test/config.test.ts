import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('validateConfig is idempotent on defaults', () => {
  const config = validateConfig(defaultConfig());
  assert.deepEqual(config, defaultConfig());
});
