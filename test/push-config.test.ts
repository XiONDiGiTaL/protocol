import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, defaultConfig, parseConfigText, validateConfig } from '../src/config.js';

test('push analysis defaults are safe and scoped to EmblemWeave main', () => {
  const config = parseConfigText('');
  assert.equal(config.push_analysis.enabled, true);
  assert.deepEqual(config.push_analysis.repositories, ['XiONDiGiTaL/EmblemWeave']);
  assert.deepEqual(config.push_analysis.branches, ['main']);
  assert.equal(config.push_analysis.minimum_severity, 'low');
  assert.equal(config.push_analysis.fail_check_on, 'high');
  assert.equal(config.push_analysis.ai.enabled, true);
  assert.equal(config.push_analysis.max_changed_files, 300);
  assert.equal(config.push_analysis.max_retrieved_content, 2_000_000);
  assert.equal(config.push_analysis.max_commit_range, 250);
  assert.equal(config.push_analysis.duplicate_suppression, true);
  assert.equal(config.push_analysis.check_annotation_limit, 50);
  assert.equal(config.push_analysis.reanalysis, 'version_change');
  assert.equal(config.pull_requests.ai.operations.push.enabled, true);
  assert.deepEqual(validateConfig(defaultConfig()), defaultConfig());
});

test('push analysis configuration validates all documented settings', () => {
  const config = parseConfigText(`push_analysis:
  enabled: false
  repositories: [XiONDiGiTaL/EmblemWeave, example/repo]
  branches: [main, release/1.x]
  minimum_severity: medium
  fail_check_on: critical
  ai:
    enabled: false
  max_changed_files: 100
  max_retrieved_content: 500000
  max_commit_range: 50
  duplicate_suppression: false
  check_annotation_limit: 10
  reanalysis: always
pull_requests:
  ai:
    operations:
      push:
        enabled: false
        timeout_ms: 10000
`);
  assert.equal(config.push_analysis.enabled, false);
  assert.deepEqual(config.push_analysis.repositories, ['XiONDiGiTaL/EmblemWeave', 'example/repo']);
  assert.deepEqual(config.push_analysis.branches, ['main', 'release/1.x']);
  assert.equal(config.push_analysis.minimum_severity, 'medium');
  assert.equal(config.push_analysis.fail_check_on, 'critical');
  assert.equal(config.push_analysis.ai.enabled, false);
  assert.equal(config.push_analysis.max_changed_files, 100);
  assert.equal(config.push_analysis.max_retrieved_content, 500_000);
  assert.equal(config.push_analysis.max_commit_range, 50);
  assert.equal(config.push_analysis.duplicate_suppression, false);
  assert.equal(config.push_analysis.check_annotation_limit, 10);
  assert.equal(config.push_analysis.reanalysis, 'always');
  assert.equal(config.pull_requests.ai.operations.push.enabled, false);
  assert.equal(config.pull_requests.ai.operations.push.timeout_ms, 10_000);
  assert.equal(parseConfigText('push_analysis:\n  fail_check_on: none\n').push_analysis.fail_check_on, 'none');
});

test('push analysis configuration rejects invalid settings with paths', () => {
  const invalid: Array<[string, RegExp]> = [
    ['push_analysis:\n  enabled: maybe\n', /push_analysis\.enabled/],
    ['push_analysis:\n  repositories: []\n', /push_analysis\.repositories/],
    ['push_analysis:\n  repositories: [not-a-repo]\n', /push_analysis\.repositories/],
    ['push_analysis:\n  branches: []\n', /push_analysis\.branches/],
    ['push_analysis:\n  branches: ["bad branch"]\n', /push_analysis\.branches/],
    ['push_analysis:\n  minimum_severity: urgent\n', /push_analysis\.minimum_severity/],
    ['push_analysis:\n  fail_check_on: urgent\n', /push_analysis\.fail_check_on/],
    ['push_analysis:\n  ai:\n    enabled: nope\n', /push_analysis\.ai\.enabled/],
    ['push_analysis:\n  max_changed_files: 5000\n', /push_analysis\.max_changed_files/],
    ['push_analysis:\n  max_retrieved_content: 10\n', /push_analysis\.max_retrieved_content/],
    ['push_analysis:\n  max_commit_range: 0\n', /push_analysis\.max_commit_range/],
    ['push_analysis:\n  duplicate_suppression: nope\n', /push_analysis\.duplicate_suppression/],
    ['push_analysis:\n  check_annotation_limit: 51\n', /push_analysis\.check_annotation_limit/],
    ['push_analysis:\n  reanalysis: sometimes\n', /push_analysis\.reanalysis/],
    ['push_analysis:\n  unknown_setting: true\n', /unknown configuration key/]
  ];
  for (const [yaml, pattern] of invalid) {
    assert.throws(() => parseConfigText(yaml), pattern);
    try {
      parseConfigText(yaml);
    } catch (error) {
      assert.ok(error instanceof ConfigError);
    }
  }
});
