import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/action.cjs',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  banner: {
    js: '/* PRØTOCOL v1.0.0 — Copyright 2026 XiØN / XiONDiGiTaL — Apache-2.0 */'
  }
});
console.log('Built dist/action.cjs');
