import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  anchorFinding,
  anchorTextFor,
  buildDiffIndex,
  normalizeRepoPath,
  parsePatch
} from '../src/diff.js';

const file = {
  filename: 'src/app.ts',
  status: 'modified' as const,
  additions: 2,
  deletions: 1,
  changes: 3,
  patch: [
    '@@ -1,4 +1,5 @@',
    ' const header = true;',
    '-const oldValue = 1;',
    '+const newValue = 2;',
    '+const extra = 3;',
    ' export { header };'
  ].join('\n')
};

test('parsePatch maps added, removed, and context lines to correct numbers', () => {
  const hunks = parsePatch(file.filename, file.patch);
  assert.equal(hunks.length, 1);
  assert.deepEqual(hunks[0]?.lines.map((line) => [line.kind, line.oldLine, line.newLine]), [
    ['context', 1, 1],
    ['removed', 2, undefined],
    ['added', undefined, 2],
    ['added', undefined, 3],
    ['context', 3, 4]
  ]);
});

test('buildDiffIndex exposes added/deleted line sets and text', () => {
  const index = buildDiffIndex([file]);
  const diff = index.files.get('src/app.ts');
  assert.ok(diff);
  assert.deepEqual([...diff.addedLines], [2, 3]);
  assert.deepEqual([...diff.deletedLines], [2]);
  assert.equal(diff.addedText.get(2), 'const newValue = 2;');
  assert.equal(diff.newLineToText.get(4), 'export { header };');
  assert.equal(diff.oldLineToText.get(2), 'const oldValue = 1;');
});

test('anchorFinding accepts changed lines and full changed ranges only', () => {
  const diff = buildDiffIndex([file]).files.get('src/app.ts');
  assert.ok(diff);
  assert.deepEqual(anchorFinding(diff, 2), { side: 'RIGHT', line: 2 });
  assert.deepEqual(anchorFinding(diff, 2, 3), {
    side: 'RIGHT',
    line: 3,
    startLine: 2,
    startSide: 'RIGHT'
  });
  assert.equal(anchorFinding(diff, 1), null, 'context lines are not inline anchors');
  assert.equal(anchorFinding(diff, 4), null);
  assert.deepEqual(anchorFinding(diff, 2, 4), { side: 'RIGHT', line: 2 });
  assert.equal(anchorFinding(diff, 0), null);
});

test('removed files anchor on the LEFT side', () => {
  const removed = buildDiffIndex([
    {
      filename: 'src/old.ts',
      status: 'removed',
      additions: 0,
      deletions: 1,
      changes: 1,
      patch: '@@ -5,1 +0,0 @@\n-const gone = true;'
    }
  ]).files.get('src/old.ts');
  assert.ok(removed);
  assert.deepEqual(anchorFinding(removed, 5), { side: 'LEFT', line: 5 });
  assert.equal(anchorFinding(removed, 6), null);
  assert.equal(anchorTextFor(removed, 5), 'const gone = true;');
});

test('normalizeRepoPath rejects traversal and absolute paths', () => {
  assert.equal(normalizeRepoPath('./src/app.ts'), 'src/app.ts');
  assert.equal(normalizeRepoPath('src\\app.ts'), 'src/app.ts');
  assert.equal(normalizeRepoPath('/src/app.ts'), 'src/app.ts');
  assert.equal(normalizeRepoPath('../secret'), null);
  assert.equal(normalizeRepoPath('src/../../secret'), null);
  assert.equal(normalizeRepoPath(''), null);
  assert.equal(normalizeRepoPath('a\0b'), null);
});
