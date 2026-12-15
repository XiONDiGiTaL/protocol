import { spawnSync } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';

const tsc = path.join('node_modules', 'typescript', 'bin', 'tsc');
await rm('dist-test', { recursive: true, force: true });

const compile = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.test.json'], { stdio: 'inherit' });
if (compile.error) console.error(compile.error);
if (compile.status !== 0) process.exit(compile.status ?? 1);

async function collect(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await collect(full)));
    else if (entry.name.endsWith('.test.js')) files.push(full);
  }
  return files.sort();
}

const tests = await collect('dist-test/test');
if (tests.length === 0) {
  console.error('No test files found.');
  process.exit(1);
}

const run = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...tests], {
  stdio: 'inherit'
});
process.exit(run.status ?? 1);
