import { readFileSync, writeFileSync } from 'node:fs';

function read(p) { return readFileSync(p, 'utf8'); }
function write(p, s) { writeFileSync(p, s, 'utf8'); }
function replaceLiteral(path, search, replacement, label) {
  const text = read(path);
  const count = text.split(search).length - 1;
  if (count !== 1) throw new Error(label + ': expected 1 literal match, got ' + count);
  write(path, text.replace(search, () => replacement));
}
function append(path, addition) {
  const text = read(path);
  write(path, (text.endsWith('\n') ? text : text + '\n') + addition);
}

replaceLiteral(
  'action.yml',
  'auto, review, issues, intelligence, or push. Issue classification is rejected outside issues.opened events. Push analysis requires a push event.',
  'auto, review, issues, intelligence, push, or app-health. Issue classification is rejected outside issues.opened events. Push analysis requires a push event. App health check requires workflow_dispatch.',
  'action.yml mode'
);
const appHealthOutputs = [
  '  app_health_status:',
  `    description: 'App health check result: healthy, unhealthy, or skipped.'`,
  '  app_token_created:',
  `    description: 'true when the PRØTOCOL GitHub App token step created a token.'`,
  '  app_installation_verified:',
  `    description: 'true when the App installation includes the target repository.'`,
  '  app_permissions_verified:',
  `    description: 'true when the App token has the required permissions.'`,
  '  app_bot_attribution:',
  `    description: 'Verified App bot attribution (protocol-reviews[bot]), actual attribution, or not_verified.'`
].join('\n');
replaceLiteral(
  'action.yml',
  `\n\nruns:\n  using: 'node24'`,
  `\n${appHealthOutputs}\n\nruns:\n  using: 'node24'`,
  'action.yml outputs'
);

replaceLiteral(
  'src/action.ts',
  `import { runRepositoryIntelligence } from './intelligence.js';`,
  `import { runRepositoryIntelligence } from './intelligence.js';\nimport { runAppHealth } from './app-health.js';`,
  'action.ts import'
);
replaceLiteral(
  'src/action.ts',
  `export type ActionMode = 'auto' | 'review' | 'issues' | 'intelligence' | 'push';`,
  `export type ActionMode = 'auto' | 'review' | 'issues' | 'intelligence' | 'push' | 'app-health';`,
  'action.ts ActionMode'
);
replaceLiteral(
  'src/action.ts',
  `export type ActionRunMode = 'review' | 'issues' | 'intelligence' | 'push' | 'skip';`,
  `export type ActionRunMode = 'review' | 'issues' | 'intelligence' | 'push' | 'app-health' | 'skip';`,
  'action.ts ActionRunMode'
);
replaceLiteral(
  'src/action.ts',
  `  intelligence?: Awaited<ReturnType<typeof runRepositoryIntelligence>>;\n}`,
  `  intelligence?: Awaited<ReturnType<typeof runRepositoryIntelligence>>;\n  appHealth?: Awaited<ReturnType<typeof runAppHealth>>;\n}`,
  'action.ts result'
);
{
  const oldModes = `['auto', 'review', 'issues', 'intelligence', 'push']`;
  const newModes = `['auto', 'review', 'issues', 'intelligence', 'push', 'app-health']`;
  const text = read('src/action.ts');
  const count = text.split(oldModes).length - 1;
  if (count !== 2) throw new Error('action.ts mode list expected 2, got ' + count);
  write('src/action.ts', text.split(oldModes).join(newModes));
}
replaceLiteral(
  'src/action.ts',
  'mode must be one of: auto, review, issues, intelligence, push.',
  'mode must be one of: auto, review, issues, intelligence, push, app-health.',
  'action.ts mode error'
);
replaceLiteral(
  'src/action.ts',
  `let planned: 'review' | 'issues' | 'intelligence' | 'push' | 'skip' = 'skip';`,
  `let planned: 'review' | 'issues' | 'intelligence' | 'push' | 'app-health' | 'skip' = 'skip';`,
  'action.ts planned'
);
replaceLiteral(
  'src/action.ts',
  `const supportedPullActions = new Set<string>(SUPPORTED_PULL_ACTIONS);\n  if (requestedMode === 'review') {`,
  `const supportedPullActions = new Set<string>(SUPPORTED_PULL_ACTIONS);
  if (requestedMode === 'app-health') {
    if (eventName !== 'workflow_dispatch') {
      planned = 'skip';
      skipReason = 'App health check runs only on workflow_dispatch.';
    } else {
      planned = 'app-health';
    }
  } else if (requestedMode === 'review') {`,
  'action.ts planning'
);
replaceLiteral(
  'src/action.ts',
  `if (dispatchInput.trim().toLowerCase() === 'push') {`,
  `if (dispatchInput.trim().toLowerCase() === 'app-health') {
      planned = 'app-health';
    } else if (dispatchInput.trim().toLowerCase() === 'push') {`,
  'action.ts dispatch mode'
);
const healthBlock = [
  `  if (planned === 'app-health') {`,
  `    const health = await runAppHealth({`,
  `      client,`,
  `      owner: repository.owner,`,
  `      repo: repository.repo,`,
  `      env,`,
  `      logger`,
  `    });`,
  `    appendSummary(summaryPath, health.markdown);`,
  `    writeGitHubOutput(outputsPath, 'app_health_status', health.healthy ? 'healthy' : 'unhealthy');`,
  `    writeGitHubOutput(outputsPath, 'app_token_created', String(health.token.created));`,
  `    writeGitHubOutput(outputsPath, 'app_installation_verified', String(health.installation.ok));`,
  `    writeGitHubOutput(outputsPath, 'app_permissions_verified', String(health.permissions.ok));`,
  `    writeGitHubOutput(outputsPath, 'app_bot_attribution', health.attribution.actualBotLogin);`,
  `    if (!health.healthy) {`,
  `      throw new Error('PRØTOCOL App health check failed for ' + repository.owner + '/' + repository.repo + ': ' + health.failureReasons.join(' '));`,
  `    }`,
  `    return { ok: true, mode: 'app-health', skipped: false, appHealth: health };`,
  `  }`,
  `'
].join('\n');
replaceLiteral('src/action.ts', `  let configRef = '';`, healthBlock + `  let configRef = '';`, 'action.ts health branch');

replaceLiteral(
  'test/helpers/fake-github.ts',
  `  app: Record<string, unknown> = { id: 15368, slug: 'github-actions', name: 'GitHub Actions' };`,
  `  app: Record<string, unknown> = { id: 15368, slug: 'github-actions', name: 'GitHub Actions' };\n  installationRepositories: Array<{ full_name: string }> = [];`,
  'fake-github property'
);
replaceLiteral(
  'test/helpers/fake-github.ts',
  `    this.labels.set('triage', { name: 'triage', description: 'Needs triage', color: 'ededed' });`,
  `    this.labels.set('triage', { name: 'triage', description: 'Needs triage', color: 'ededed' });\n    this.installationRepositories = [{ full_name: this.owner + '/' + this.repo }];`,
  'fake-github constructor'
);
replaceLiteral(
  'test/helpers/fake-github.ts',
  `      if (method === 'GET' && path === '/user') {`,
  [
    `      if (method === 'GET' && path === '/installation/repositories') {`,
    `        return this.send(res, 200, {`,
    `          total_count: this.installationRepositories.length,`,
    `          repositories: paginate(this.installationRepositories, query)`,
    `        });`,
    `      }`,
    ``,
    `      if (method === 'GET' && path === '/user') {`
  ].join('\n'),
  'fake-github installation route'
);

const mapEntry = [
  `  '.github/workflows/app-health.yml#health': {`,
  `    contents: 'read',`,
  `    metadata: 'read',`,
  `    'pull-requests': 'write',`,
  `    issues: 'write',`,
  `    checks: 'write'`,
  `  },`,
  ``
].join('\n');
replaceLiteral(
  'test/workflows.test.ts',
  [
    `  '.github/workflows/intelligence.yml#intelligence': {`,
    `    contents: 'read',`,
    `    metadata: 'read',`,
    `    'pull-requests': 'read',`,
    `    issues: 'write'`,
    `  },`,
    ``
  ].join('\n'),
  [
    `  '.github/workflows/intelligence.yml#intelligence': {`,
    `    contents: 'read',`,
    `    metadata: 'read',`,
    `    'pull-requests': 'read',`,
    `    issues: 'write'`,
    `  },`,
    ``
  ].join('\n') + mapEntry,
  'workflows map'
);
append('test/workflows.test.ts', [
  `test('manual App health workflow checks secrets, token creation, installation, permissions, and attribution', () => {`,
  `  const reusable = loadWorkflow('.github/workflows/app-health.yml');`,
  `  const on = reusable.on as Record<string, any>;`,
  `  assert.ok(on.workflow_call, 'App health reusable workflow must use workflow_call');`,
  `  assert.equal(on.pull_request_target, undefined);`,
  `  assert.equal(on.push, undefined);`,
  `  assert.equal(on.workflow_call.secrets?.PROTOCOL_APP_ID?.required, false);`,
  `  assert.equal(on.workflow_call.secrets?.PROTOCOL_APP_PRIVATE_KEY?.required, false);`,
  `  assert.deepEqual(reusable.permissions, {});`,
  `  const job = getJob(reusable, 'health');`,
  `  assert.match(String(job.if ?? ''), /workflow_dispatch/);`,
  `  assert.deepEqual(job.permissions, { contents: 'read' });`,
  `  const steps = job.steps as Array<Record<string, any>>;`,
  `  assert.equal(steps.some((step) => String(step.uses ?? '').startsWith('actions/checkout')), false);`,
  `  const tokenStep = steps.find((step) => String(step.uses ?? '').startsWith('actions/create-github-app-token@'));`,
  `  assert.ok(tokenStep, 'App health workflow must create an App token');`,
  `  assert.equal(tokenStep.continue_on_error, true);`,
  `  assert.match(String(tokenStep.if ?? ''), /PROTOCOL_APP_CONFIGURED == 'true'/);`,
  `  const actionStep = steps.find((step) => String(step.uses ?? '').startsWith('XiONDiGiTaL/protocol@'));`,
  `  assert.ok(actionStep, 'App health workflow must run PRØTOCOL');`,
  `  assert.equal(actionStep.with?.mode, 'app-health');`,
  `  assert.match(String(actionStep.with?.github_token ?? ''), /steps\.protocol-app\.outputs\.token \|\| github\.token/);`,
  `  const actionEnv = actionStep.env as Record<string, any>;`,
  `  assert.match(String(actionEnv?.PROTOCOL_APP_ID_PRESENT ?? ''), /PROTOCOL_APP_ID/);`,
  `  assert.match(String(actionEnv?.PROTOCOL_APP_PRIVATE_KEY_PRESENT ?? ''), /PROTOCOL_APP_PRIVATE_KEY/);`,
  `  assert.match(String(actionEnv?.PROTOCOL_APP_TOKEN_OUTCOME ?? ''), /steps\.protocol-app\.outcome/);`,
  `  assert.match(String(actionEnv?.PROTOCOL_APP_SLUG ?? ''), /steps\.protocol-app\.outputs\.app-slug/);`,
  `  assert.match(String(actionEnv?.PROTOCOL_APP_INSTALLATION_ID ?? ''), /steps\.protocol-app\.outputs\.installation-id/);`,
  `  for (const [file, jobName] of [`,
  `    ['templates/protocol-app-health.yml', 'health'],`,
  `    ['.github/workflows/self-app-health.yml', 'health']`,
  `  ] as const) {`,
  `    const caller = loadWorkflow(file);`,
  `    const callerOn = caller.on as Record<string, any>;`,
  `    assert.ok(Object.prototype.hasOwnProperty.call(callerOn, 'workflow_dispatch'), file + ' must be workflow_dispatch only');`,
  `    assert.equal(callerOn.pull_request_target, undefined);`,
  `    assert.equal(callerOn.push, undefined);`,
  `    assert.deepEqual(caller.permissions, {});`,
  `    const callerJob = getJob(caller, jobName);`,
  `    assert.deepEqual(callerJob.permissions, { contents: 'read' });`,
  `    assert.ok(String(callerJob.uses).startsWith('XiONDiGiTaL/protocol/.github/workflows/app-health.yml@'));`,
  `    assert.equal(callerJob.secrets, 'inherit');`,
  `    assert.equal(callerJob.steps, undefined);`,
  `  }`,
  `});`,
  ``
].join('\n'));

const readmeSection = [
  `### App health check`,
  ``,
  `Run the manual **PRØTOCOL App Health Check** workflow to check the App setup for this repository. It reports:`,
  `- whether the \`PROTOCOL_APP_ID\` and \`PROTOCOL_APP_PRIVATE_KEY\` repository secrets are present; it never prints their values;`,
  `- whether the pinned token step creates a GitHub App installation token;`,
  `- whether the App installation includes the repository;`,
  `- whether the required App permissions are granted;`,
  `- which bot account authors a neutral \`PRØTOCOL / App Health Check\` check run.`,
  ``,
  `For this repository, run **Actions → PRØTOCOL Self App Health Check → Run workflow**. For another repository, copy [\`templates/protocol-app-health.yml\`](templates/protocol-app-health.yml) to \`.github/workflows/protocol-app-health.yml\`, then run **Actions → PRØTOCOL App Health Check → Run workflow** or:`,
  ``,
  '```bash',
  `gh workflow run protocol-app-health.yml --repo OWNER/REPO`,
  '```',
  ``,
  `The job fails when a check fails and explains the cause in the run summary. It does not check out or execute repository or pull request code. See [docs/WORKFLOWS.md](docs/WORKFLOWS.md#run-the-manual-app-health-check) for details and troubleshooting.`
].join('\n');
replaceLiteral('README.md', '## Configuration', readmeSection + '\n\n## Configuration', 'README App health section');

const docsSection = [
  `### Run the manual App health check`,
  ``,
  `\`templates/protocol-app-health.yml\` and the repository self caller \`.github/workflows/self-app-health.yml\` call the reusable \`.github/workflows/app-health.yml\` workflow. It runs only on \`workflow_dispatch\` and has no required inputs.`,
  ``,
  `1. Add \`PROTOCOL_APP_ID\` and \`PROTOCOL_APP_PRIVATE_KEY\` repository secrets as described above and install the PRØTOCOL Reviews App on the repository with the required permissions.`,
  `2. For another repository, copy [\`templates/protocol-app-health.yml\`](../templates/protocol-app-health.yml) to \`.github/workflows/protocol-app-health.yml\`. This repository already includes \`.github/workflows/self-app-health.yml\`.`,
  `3. Run the workflow from **Actions → PRØTOCOL App Health Check → Run workflow** (or **PRØTOCOL Self App Health Check** in this repository), or with GitHub CLI:`,
  `   \`\`\`bash`,
  `   gh workflow run protocol-app-health.yml --repo OWNER/REPO`,
  `   \`\`\``,
  `4. Open the run summary. The job fails when any check fails and states what to fix.`,
  ``,
  `| Check | What it verifies | Healthy result |`,
  `| --- | --- | --- |`,
  `| Secrets presence | Workflow compares repository secret values with empty strings; values are never passed to the action, logged, or printed | \`PROTOCOL_APP_ID\` and \`PROTOCOL_APP_PRIVATE_KEY\` are both present |`,
  `| Token creation | The pinned \`actions/create-github-app-token\` step requests the full PRØTOCOL Reviews permission set for this repository | The token step reports success and an installation token is created |`,
  `| Installation | The App token calls \`GET /installation/repositories\` and searches for this repository | The repository is listed in the accessible repositories for the App installation |`,
  `| Permissions | Successful token creation confirms the installation grants the requested permissions; the action probes metadata, contents, pull requests, issues, and check-run read endpoints | The required App permissions are \`metadata: read\`, \`contents: read\`, \`pull-requests: write\`, \`issues: write\`, and \`checks: write\`; every probe is allowed |`,
  `| Bot attribution | The App token creates one neutral \`PRØTOCOL / App Health Check\` check run on the default branch head; the action checks the response App slug and ID | The check run is attributed to \`protocol-reviews[bot]\` (App ID \`6325744\`) |`,
  ``,
  `The action exposes outputs \`app_health_status\` (\`healthy\`, \`unhealthy\`), \`app_token_created\`, \`app_installation_verified\`, \`app_permissions_verified\`, and \`app_bot_attribution\`. When secrets are missing or token creation fails, later checks report \`not checked\` and no check run is created.`,
  ``,
  `The job grants the workflow \`GITHUB_TOKEN\` only \`contents: read\`. The private key is passed only to the pinned \`actions/create-github-app-token\` step, and the action receives the short-lived installation token. The workflow does not check out or execute repository or pull request code. The only write is the neutral attribution check run created with the App token.`,
  ``,
  `If the check fails:`,
  `- **Missing secrets:** add both repository secrets and run the workflow again.`,
  `- **Token creation failed:** confirm the App is installed on the repository, the App ID and private key are correct, and the installation grants all required permissions (including after permission changes, accept the pending installation update).`,
  `- **Installation failed:** verify the repository is selected for the App installation and the App can read repository metadata.`,
  `- **Permissions failed:** grant the missing repository permission on the PRØTOCOL Reviews App, accept the installation permission update, and rerun. A 403 in a probe means the App token could not read that resource.`,
  `- **Bot attribution failed:** confirm the token step uses the PRØTOCOL Reviews App (slug \`protocol-reviews\`, App ID \`6325744\`). The summary and \`app_bot_attribution\` output show the actual App or bot login from the check run response.`
].join('\n');
replaceLiteral('docs/WORKFLOWS.md', '### Troubleshooting', docsSection + '\n\n### Troubleshooting', 'WORKFLOWS health section');

const securityNeedle = 'Set repository variable `PROTOCOL_INSTALL_SEMGREP` to `false` to skip it.';
const securityBullet = 'The manual App health check workflow runs only on `workflow_dispatch` and does not check out repository or pull request code. The job grants `github.token` only `contents: read`; the private key is passed only to the pinned token action, and the action receives only the short-lived App installation token. The App token creates one neutral `PRØTOCOL / App Health Check` check run to verify `protocol-reviews[bot]` attribution; secret presence checks expose only booleans, never secret values.';
replaceLiteral('SECURITY.md', securityNeedle, securityNeedle + '\n- ' + securityBullet, 'SECURITY health bullet');

const changelogEntry = [
  `- **Manual PRØTOCOL App health check** (\`.github/workflows/app-health.yml\`, \`templates/protocol-app-health.yml\`, \`.github/workflows/self-app-health.yml\`, \`src/app-health.ts\`, \`src/action.ts\`, \`action.yml\`, \`test/app-health.test.ts\`, \`test/workflows.test.ts\`)`,
  `  - Adds a manual \`workflow_dispatch\` health check that reports App secrets presence, token creation, installation, required permissions, and bot attribution for the repository; creates one neutral \`PRØTOCOL / App Health Check\` check run with the App token to verify \`protocol-reviews[bot]\` attribution.`,
  `  - Documents how to run it with \`gh workflow run protocol-app-health.yml\` or from the Actions UI; adds README and \`docs/WORKFLOWS.md\` instructions, outputs, security properties, and troubleshooting.`
].join('\n');
replaceLiteral('CHANGELOG.md', '## [Unreleased]\n\n### Added\n\n', '## [Unreleased]\n\n### Added\n\n' + changelogEntry + '\n', 'CHANGELOG entry');
