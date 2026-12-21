import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

const REQUIRED_PR_ACTIONS = [
  'opened',
  'reopened',
  'synchronize',
  'ready_for_review',
  'converted_to_draft',
  'review_requested'
];
const REVIEW_PERMISSIONS = {
  contents: 'read',
  'pull-requests': 'write',
  issues: 'write',
  checks: 'write'
};
const APP_TOKEN_PERMISSIONS: Record<string, Record<string, string>> = {
  '.github/workflows/review.yml#review': {
    contents: 'read',
    metadata: 'read',
    'pull-requests': 'write',
    issues: 'write',
    checks: 'write'
  },
  '.github/workflows/issues.yml#classify': {
    contents: 'read',
    metadata: 'read',
    issues: 'write'
  },
  '.github/workflows/intelligence.yml#intelligence': {
    contents: 'read',
    metadata: 'read',
    'pull-requests': 'read',
    issues: 'write'
  },
  'templates/protocol.yml#review': {
    contents: 'read',
    metadata: 'read',
    'pull-requests': 'write',
    issues: 'write',
    checks: 'write'
  },
  'templates/protocol.yml#issues': {
    contents: 'read',
    metadata: 'read',
    issues: 'write'
  },
  'templates/protocol.yml#intelligence': {
    contents: 'read',
    metadata: 'read',
    'pull-requests': 'read',
    issues: 'write'
  },
  'templates/protocol.yml#push': {
    contents: 'read',
    metadata: 'read',
    checks: 'write'
  },
  'templates/protocol-push.yml#push': {
    contents: 'read',
    metadata: 'read',
    checks: 'write'
  }
};

type Workflow = Record<string, any>;
type Job = Record<string, any>;

function loadWorkflow(relativePath: string): Workflow {
  return parse(readFileSync(path.resolve(relativePath), 'utf8')) as Workflow;
}

function getJob(workflow: Workflow, name: string): Job {
  const job = workflow.jobs?.[name] as Job | undefined;
  assert.ok(job, `Expected job ${name}`);
  return job;
}

function assertReviewWorkflowIsSafe(
  relativePath: string,
  options: { jobName: string; reusable?: boolean; workflowCall?: boolean } = { jobName: 'review' }
): Workflow {
  const workflow = loadWorkflow(relativePath);
  const on = workflow.on as Record<string, any>;
  if (!options.workflowCall) {
    assert.ok(on.pull_request_target, `${relativePath} must trigger on pull_request_target`);
    const types = on.pull_request_target.types as string[];
    for (const action of REQUIRED_PR_ACTIONS) {
      assert.ok(types.includes(action), `${relativePath} must include ${action}`);
    }
    assert.equal(on.pull_request, undefined, `${relativePath} must not use the unprivileged pull_request event for review`);
  }
  assert.deepEqual(workflow.permissions, {}, `${relativePath} needs top-level permissions: {}`);

  const job = getJob(workflow, options.jobName);
  const jobIf = typeof job['if'] === 'string' ? job['if'] : '';
  assert.equal(jobIf.includes('head.repo'), false, `${relativePath} must not filter by head repository`);
  assert.ok(
    jobIf === '' || jobIf.includes("github.event_name == 'pull_request_target'"),
    `${relativePath} review condition must accept pull_request_target when present`
  );
  assert.deepEqual(job.permissions, REVIEW_PERMISSIONS);
  assert.equal(job.concurrency?.['cancel-in-progress'], true, `${relativePath} must cancel stale in-flight reviews`);
  assert.match(job.concurrency?.group ?? '', /pull_request\.number/, `${relativePath} concurrency must key by PR number`);

  if (options.reusable) {
    assert.ok(String(job.uses).startsWith('XiONDiGiTaL/protocol/.github/workflows/review.yml@'));
  } else {
    const steps = job.steps as Array<Record<string, any>>;
    assert.ok(Array.isArray(steps) && steps.length > 0);
    for (const step of steps) {
      assert.equal(step.run, undefined, `${relativePath} must not execute shell/PR code`);
      assert.equal(String(step.uses ?? '').startsWith('actions/checkout'), false, `${relativePath} must not check out PR code`);
    }
  }
  return workflow;
}

test('single-workflow template uses the API-only pull_request_target lane for every PR', () => {
  const workflow = assertReviewWorkflowIsSafe('templates/protocol.yml', { jobName: 'review' });
  const on = workflow.on as Record<string, any>;
  assert.ok(on.push, 'push trigger preserved');
  assert.ok(on.issues, 'issues trigger preserved');
  assert.ok(on.schedule, 'schedule trigger preserved');
  assert.ok(on.workflow_dispatch, 'manual trigger preserved');
  const reviewJob = getJob(workflow, 'review');
  const steps = reviewJob.steps as Array<Record<string, any>>;
  assert.ok(steps.some((step) => String(step.uses ?? '').startsWith('XiONDiGiTaL/protocol@')));
  const upload = getJob(workflow, 'intelligence').steps.find((step: Record<string, any>) => step.uses?.startsWith('actions/upload-artifact'));
  assert.match(String(upload?.uses), /^actions\/upload-artifact@[0-9a-f]{40}$/);
});

test('reusable pull request review caller and explicit target caller are fork-safe and fork-eligible', () => {
  assertReviewWorkflowIsSafe('templates/protocol-review.yml', { jobName: 'protocol', reusable: true });
  assertReviewWorkflowIsSafe('templates/protocol-review-target.yml', { jobName: 'protocol', reusable: true });
});

test('reusable review workflow accepts internal and fork events without head-repository guards', () => {
  const workflow = assertReviewWorkflowIsSafe('.github/workflows/review.yml', { jobName: 'review', workflowCall: true });
  const on = workflow.on as Record<string, any>;
  assert.ok(on.workflow_call, 'must remain callable as a reusable workflow');
  assert.equal(on.workflow_call.secrets?.PROTOCOL_APP_ID?.required, false);
  assert.equal(on.workflow_call.secrets?.PROTOCOL_APP_PRIVATE_KEY?.required, false);
  const job = getJob(workflow, 'review');
  assert.ok(job['if'].includes("github.event_name == 'pull_request'"), 'keeps compatibility with pull_request callers');
  assert.ok(job['if'].includes("github.event_name == 'pull_request_target'"));
  const steps = job.steps as Array<Record<string, any>>;
  const step = steps.find((item) => String(item.uses ?? '').startsWith('XiONDiGiTaL/protocol@'));
  assert.ok(step, 'must run the PRØTOCOL action');
  assert.equal(step.with.mode, 'review');
});

test('PRØTOCOL jobs use the GitHub App token when configured and fall back to GITHUB_TOKEN', () => {
  const files = Array.from(new Set(Object.keys(APP_TOKEN_PERMISSIONS).map((key) => key.split('#')[0]!)));
  for (const file of files) {
    const workflow = loadWorkflow(file);
    const secrets = (workflow.on as Record<string, any>)?.workflow_call?.secrets;
    if (secrets) {
      assert.equal(secrets.PROTOCOL_APP_ID?.required, false, `${file} must declare optional PROTOCOL_APP_ID`);
      assert.equal(
        secrets.PROTOCOL_APP_PRIVATE_KEY?.required,
        false,
        `${file} must declare optional PROTOCOL_APP_PRIVATE_KEY`
      );
    }
    for (const [jobName, rawJob] of Object.entries(workflow.jobs ?? {})) {
      const job = rawJob as Job;
      const key = `${file}#${jobName}`;
      const expected = APP_TOKEN_PERMISSIONS[key];
      const steps = Array.isArray(job.steps) ? (job.steps as Array<Record<string, any>>) : [];
      const protocolSteps = steps.filter((step) => String(step.uses ?? '').startsWith('XiONDiGiTaL/protocol@'));
      if (!expected) {
        assert.equal(protocolSteps.length, 0, `${key} unexpectedly runs the PRØTOCOL action without an expected token policy`);
        continue;
      }
      assert.equal(protocolSteps.length, 1, `${key} must run the PRØTOCOL action once`);
      const protocolStep = protocolSteps[0]!;
      const appStep = steps.find((step) => String(step.uses ?? '').startsWith('actions/create-github-app-token@'));
      assert.ok(appStep, `${key} must create a PRØTOCOL GitHub App token`);
      assert.match(
        String(appStep.uses),
        /^actions\/create-github-app-token@[0-9a-f]{40}$/,
        `${key} app token action must be SHA-pinned`
      );
      assert.ok(appStep.id, `${key} app token step needs an id`);
      assert.equal(appStep.if, "${{ env.PROTOCOL_APP_CONFIGURED == 'true' }}");
      assert.equal(appStep.with?.['app-id'], '${{ secrets.PROTOCOL_APP_ID }}');
      assert.equal(appStep.with?.['private-key'], '${{ secrets.PROTOCOL_APP_PRIVATE_KEY }}');
      const jobEnv = job.env as Record<string, any> | undefined;
      assert.match(String(jobEnv?.PROTOCOL_APP_CONFIGURED ?? ''), /PROTOCOL_APP_ID/);
      assert.match(String(jobEnv?.PROTOCOL_APP_CONFIGURED ?? ''), /PROTOCOL_APP_PRIVATE_KEY/);
      for (const [permission, level] of Object.entries(expected)) {
        assert.equal(appStep.with?.[`permission-${permission}`], level, `${key} permission-${permission}`);
      }
      const permissionKeys = Object.keys(appStep.with ?? {}).filter((name) => name.startsWith('permission-'));
      assert.deepEqual(
        permissionKeys.sort(),
        Object.keys(expected)
          .map((permission) => `permission-${permission}`)
          .sort(),
        `${key} must request only the expected App token permissions`
      );
      assert.equal(
        protocolStep.with?.github_token,
        '${{ steps.' + String(appStep.id) + '.outputs.token || github.token }}'
      );
      assert.ok(
        steps.indexOf(appStep) < steps.indexOf(protocolStep),
        `${key} must create the App token before running PRØTOCOL`
      );
    }
  }
});

test('self-review workflow uses the same owner-independent pull_request_target lane', () => {
  assertReviewWorkflowIsSafe('.github/workflows/self-review.yml', { jobName: 'review', reusable: true });
});

test('review templates do not contain stale head-repository guards or checkout/run steps', () => {
  const files = [
    'templates/protocol.yml',
    'templates/protocol-review.yml',
    'templates/protocol-review-target.yml',
    '.github/workflows/review.yml',
    '.github/workflows/self-review.yml'
  ];
  for (const file of files) {
    const text = readFileSync(path.resolve(file), 'utf8');
    assert.equal(/head\.repo\.full_name\s*==\s*github\.repository/.test(text), false, `${file} still contains a head-repository guard`);
    const workflow = loadWorkflow(file);
    const jobNames = Object.keys(workflow.jobs ?? {});
    for (const jobName of jobNames) {
      const job = getJob(workflow, jobName);
      if (Array.isArray(job.steps)) {
        for (const step of job.steps as Array<Record<string, any>>) {
          if (String(step.uses ?? '').startsWith('actions/checkout')) {
            assert.fail(`${file} job ${jobName} must not check out code in a review workflow`);
          }
          if (step.run !== undefined && ['protocol', 'review'].includes(jobName)) {
            assert.fail(`${file} job ${jobName} must not run shell commands`);
          }
        }
      }
    }
  }
});

test('third-party GitHub Actions are pinned to immutable commit SHAs in workflows and templates', () => {
  const files = [
    ...readdirSync(path.resolve('.github/workflows')).filter((name) => name.endsWith('.yml')).map((name) => path.join('.github/workflows', name)),
    ...readdirSync(path.resolve('templates')).filter((name) => name.endsWith('.yml')).map((name) => path.join('templates', name))
  ];
  let checked = 0;
  for (const file of files) {
    const text = readFileSync(path.resolve(file), 'utf8');
    for (const match of text.matchAll(/uses:\s*([^\s#]+)/g)) {
      const reference = match[1] ?? '';
      if (!reference.startsWith('actions/')) continue;
      checked += 1;
      assert.match(reference, /^actions\/[a-z0-9-]+@[0-9a-f]{40}$/, `${file} has unpinned third-party action ${reference}`);
    }
  }
  assert.ok(checked >= 4, 'expected to verify checkout, setup-node, and upload-artifact references');
});
