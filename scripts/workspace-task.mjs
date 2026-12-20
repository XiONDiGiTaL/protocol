import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

function stripTrailing(text) {
  return text.replace(/\s+$/, '');
}

function appendSection(file, sectionFile) {
  const section = readFileSync(sectionFile, 'utf8').trim();
  const heading = section.split('\n')[0];
  const current = readFileSync(file, 'utf8');
  if (current.includes(heading)) return;
  writeFileSync(file, `${stripTrailing(current)}\n\n${section}\n`);
}

// README: insert before a trailing top-level section when found, otherwise append.
const readmeSection = `${readFileSync('.workspace/readme.md', 'utf8').trim()}\n`;
let readme = readFileSync('README.md', 'utf8');
if (!readme.includes('## Native push analysis')) {
  const match = /^##\s+.*(?:License|Contributing|Acknowledg|Security).*$/mi.exec(readme);
  if (match && match.index > 0) {
    readme = `${stripTrailing(readme.slice(0, match.index))}\n\n${readmeSection}\n${readme.slice(match.index)}`;
  } else {
    readme = `${stripTrailing(readme)}\n\n${readmeSection}`;
  }
  writeFileSync('README.md', readme);
}

appendSection('docs/CONFIGURATION.md', '.workspace/config.md');
appendSection('docs/WORKFLOWS.md', '.workspace/workflows.md');
appendSection('SECURITY.md', '.workspace/security.md');
appendSection('docs/IMPLEMENTATION_PLAN.md', '.workspace/implementation.md');

// Example configuration: append the new top-level push_analysis block once.
const example = readFileSync('.github/protocol.yml', 'utf8');
if (!example.includes('push_analysis:')) {
  writeFileSync('.github/protocol.yml', `${stripTrailing(example)}\n${readFileSync('.workspace/example-config.yml', 'utf8')}`);
}

// CHANGELOG: add bullets under Unreleased / Added.
let changelog = readFileSync('CHANGELOG.md', 'utf8');
const changelogMarker = '## [Unreleased]\n\n### Added\n';
if (!changelog.includes('**Native push analysis mode**')) {
  if (!changelog.includes(changelogMarker)) throw new Error('CHANGELOG Unreleased/Added marker not found.');
  changelog = changelog.replace(changelogMarker, `${changelogMarker}\n${readFileSync('.workspace/changelog.md', 'utf8').trim()}\n`);
  writeFileSync('CHANGELOG.md', changelog);
}

// Single-workflow template: add a push trigger and push job when the known trigger is present.
let template = readFileSync('templates/protocol.yml', 'utf8');
if (!template.includes('PRØTOCOL push analysis')) {
  const prTrigger = '  pull_request:\n    types: [opened, reopened, synchronize, ready_for_review]\n';
  if (template.includes(prTrigger) && template.includes('\njobs:\n')) {
    template = template.replace(prTrigger, `${prTrigger}  push:\n    branches: [main]\n`);
    const pushJob = [
      '',
      '  push:',
      "    if: github.event_name == 'push'",
      '    runs-on: ubuntu-latest',
      '    permissions:',
      '      contents: read',
      '      checks: write',
      '    steps:',
      '      - name: PRØTOCOL push analysis',
      '        uses: XiONDiGiTaL/protocol@v1',
      '        with:',
      '          github_token: ${{ github.token }}',
      '          ai_api_key: ${{ secrets.AI_API_KEY }}',
      '          mode: push',
      '        env:',
      '          OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}',
      '          GROQ_API_KEY: ${{ secrets.GROQ_API_KEY }}',
      '          NVIDIA_API_KEY: ${{ secrets.NVIDIA_API_KEY }}',
      '          PROTOCOL_AI_API_KEY: ${{ secrets.PROTOCOL_AI_API_KEY }}',
      ''
    ].join('\n');
    writeFileSync('templates/protocol.yml', `${stripTrailing(template)}\n${pushJob}`);
  } else {
    console.log('Single-workflow template trigger shape was not recognized; leaving it unchanged (templates/protocol-push.yml is provided).');
  }
}

rmSync('.workspace', { recursive: true, force: true });
rmSync('.github/workflows/test-diag.yml', { force: true });

const result = spawnSync('npm', ['run', 'check'], { encoding: 'utf8', env: process.env });
const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
if (result.status !== 0) {
  const filtered = combined
    .split('\n')
    .filter((line) => /✖|AssertionError|push-flow\.test\.ts:|push-config\.test\.ts:|expected:|actual:|operator:|TS\d+|error TS/.test(line))
    .map((line) => line.slice(0, 220));
  console.log(filtered.slice(0, 140).join('\n'));
  process.exit(result.status ?? 1);
}
console.log(combined.trim().split('\n').slice(-15).join('\n'));

const git = (args) => {
  const out = spawnSync('git', args, { encoding: 'utf8', env: process.env });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${out.stderr || out.stdout}`);
  return out.stdout;
};
git(['config', 'user.name', 'XiONDiGiTaL']);
git(['config', 'user.email', '53795273+XiONDiGiTaL@users.noreply.github.com']);
git(['add', '-A']);
git(['commit', '-m', 'docs(push): document push analysis, update example config, and rebuild bundle [skip ci]']);
git(['push', 'origin', 'HEAD:feature/push-analysis']);
console.log('Committed and pushed push-analysis documentation and bundle.');
