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
  const job = getJob(workflow, 'review');
  assert.ok(job['if'].includes("github.event_name == 'pull_request'"), 'keeps compatibility with pull_request callers');
  assert.ok(job['if'].includes("github.event_name == 'pull_request_target'"));
  const step = (job.steps as Array<Record<string, any>>)[0]!;
  assert.ok(String(step.uses).startsWith('XiONDiGiTaL/protocol@'));
  assert.equal(step.with.mode, 'review');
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
