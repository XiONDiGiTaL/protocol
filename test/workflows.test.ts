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
  'templates/protocol.yml#triage': {
    contents: 'read',
    metadata: 'read',
    issues: 'read',
    'pull-requests': 'read'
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

const SEMGREP_VERSION = '1.190.0';
const SEMGREP_INSTALL_STEP_NAME = 'Install Semgrep (optional)';
const SEMGREP_INSTALL_CONDITION = "${{ vars.PROTOCOL_INSTALL_SEMGREP != 'false' }}";
const SEMGREP_REUSABLE_CONDITION = "${{ inputs.install_semgrep }}";
const SEMGREP_INSTALL_COMMAND = [
  "export PIPX_HOME=\"$HOME/.local/pipx\"",
  "export PIPX_BIN_DIR=\"$HOME/.local/bin\"",
  "pipx install --force \"semgrep==1.190.0\"",
  "echo \"$PIPX_BIN_DIR\" >> \"$GITHUB_PATH\"",
  "\"$PIPX_BIN_DIR/semgrep\" --version",
].join('\n');

function assertPinnedSemgrepStep(
  step: Record<string, any> | undefined,
  location: string,
  expectedCondition: string
): void {
  assert.ok(step, `${location} must have the pinned Semgrep install step`);
  assert.equal(step.name, SEMGREP_INSTALL_STEP_NAME, `${location} Semgrep step name`);
  assert.equal(step.uses, undefined, `${location} Semgrep step must use run`);
  assert.equal(step.env, undefined, `${location} Semgrep step must not receive environment values`);
  assert.equal(String(step.run ?? '').trim(), SEMGREP_INSTALL_COMMAND, `${location} Semgrep install must use the exact pinned command`);
  assert.match(String(step.run ?? ''), /semgrep==1\.190\.0/);
  assert.equal(String(step.if ?? '').trim(), expectedCondition, `${location} Semgrep install condition`);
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
    let semgrepInstallSteps = 0;
    for (const step of steps) {
      if (step.run !== undefined) {
        assertPinnedSemgrepStep(
          step,
          `${relativePath}#${options.jobName}`,
          options.workflowCall ? SEMGREP_REUSABLE_CONDITION : SEMGREP_INSTALL_CONDITION
        );
        semgrepInstallSteps += 1;
      }
      assert.equal(String(step.uses ?? '').startsWith('actions/checkout'), false, `${relativePath} must not check out PR code`);
    }
    assert.equal(
      semgrepInstallSteps,
      1,
      `${relativePath}#${options.jobName} must include the pinned Semgrep install step`
    );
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
  assert.ok(on.workflow_dispatch.inputs.mode.options.includes('triage'), 'manual triage mode available');
  const triageJob = getJob(workflow, 'triage');
  assert.deepEqual(triageJob.permissions, { contents: 'read', issues: 'read', 'pull-requests': 'read' });
  const triageStep = triageJob.steps.find((step: Record<string, any>) => String(step.uses ?? '').startsWith('XiONDiGiTaL/protocol@'));
  assert.equal(triageStep?.with?.mode, 'triage');
  assert.equal(triageStep?.with?.issue_number, '${{ github.event.inputs.issue_number }}');
  const triageUpload = triageJob.steps.find((step: Record<string, any>) => step.uses?.startsWith('actions/upload-artifact'));
  assert.equal(triageUpload?.with?.path, '.protocol-state/triage-report.md');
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

test('review templates do not contain stale head-repository guards or arbitrary shell steps', () => {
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
            assertPinnedSemgrepStep(
              step,
              `${file}#${jobName}`,
              file === '.github/workflows/review.yml' ? SEMGREP_REUSABLE_CONDITION : SEMGREP_INSTALL_CONDITION
            );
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

test('templates install pinned Semgrep before token creation with a repository switch', () => {
  const single = loadWorkflow('templates/protocol.yml');
  for (const jobName of ['review', 'push']) {
    const job = getJob(single, jobName);
    const steps = job.steps as Array<Record<string, any>>;
    const install = steps.find((step) => step.name === SEMGREP_INSTALL_STEP_NAME);
    assertPinnedSemgrepStep(install, `templates/protocol.yml#${jobName}`, SEMGREP_INSTALL_CONDITION);
    const appIndex = steps.findIndex((step) => String(step.uses ?? '').startsWith('actions/create-github-app-token@'));
    assert.ok(appIndex >= 0, `templates/protocol.yml#${jobName} must have the App token step`);
    assert.ok(steps.indexOf(install!) < appIndex, `templates/protocol.yml#${jobName} must install Semgrep before token creation`);
    const actionIndex = steps.findIndex((step) => String(step.uses ?? '').startsWith('XiONDiGiTaL/protocol@'));
    assert.ok(actionIndex >= 0, `templates/protocol.yml#${jobName} must run PRØTOCOL`);
    assert.ok(steps.indexOf(install!) < actionIndex, `templates/protocol.yml#${jobName} must install Semgrep before PRØTOCOL`);
  }
  const pushTemplate = loadWorkflow('templates/protocol-push.yml');
  const pushJob = getJob(pushTemplate, 'push');
  const pushSteps = pushJob.steps as Array<Record<string, any>>;
  const pushInstall = pushSteps.find((step) => step.name === SEMGREP_INSTALL_STEP_NAME);
  assertPinnedSemgrepStep(pushInstall, 'templates/protocol-push.yml#push', SEMGREP_INSTALL_CONDITION);
  const pushAppIndex = pushSteps.findIndex((step) => String(step.uses ?? '').startsWith('actions/create-github-app-token@'));
  assert.ok(pushAppIndex >= 0);
  assert.ok(pushSteps.indexOf(pushInstall!) < pushAppIndex);
  const reusable = loadWorkflow('.github/workflows/review.yml');
  const input = reusable.on?.workflow_call?.inputs?.install_semgrep;
  assert.ok(input, 'reusable review workflow must expose install_semgrep');
  assert.equal(input.type, 'boolean');
  assert.equal(input.required, false);
  assert.equal(input.default, true);
  const reusableJob = getJob(reusable, 'review');
  const reusableSteps = reusableJob.steps as Array<Record<string, any>>;
  const reusableInstall = reusableSteps.find((step) => step.name === SEMGREP_INSTALL_STEP_NAME);
  assertPinnedSemgrepStep(reusableInstall, '.github/workflows/review.yml#review', SEMGREP_REUSABLE_CONDITION);
  const reusableAppIndex = reusableSteps.findIndex((step) => String(step.uses ?? '').startsWith('actions/create-github-app-token@'));
  assert.ok(reusableAppIndex >= 0);
  assert.ok(reusableSteps.indexOf(reusableInstall!) < reusableAppIndex);
  for (const [file, jobName] of [
    ['templates/protocol-review.yml', 'protocol'],
    ['templates/protocol-review-target.yml', 'protocol'],
    ['.github/workflows/self-review.yml', 'review']
  ] as const) {
    const caller = loadWorkflow(file);
    const job = getJob(caller, jobName);
    assert.ok(String(job.uses).includes('.github/workflows/review.yml@'));
    assert.equal(job.with?.install_semgrep, SEMGREP_INSTALL_CONDITION, `${file} must forward PROTOCOL_INSTALL_SEMGREP to the reusable workflow`);
  }
  for (const jobName of ['issues', 'intelligence']) {
    const job = getJob(single, jobName);
    const steps = job.steps as Array<Record<string, any>>;
    assert.equal(steps.some((step) => step.name === SEMGREP_INSTALL_STEP_NAME), false, `${jobName} job must not install Semgrep`);
  }
});
