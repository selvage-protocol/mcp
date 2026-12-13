// Bundles src/main.ts into dist/ (the `bin` target). Packages stay external, and the entry
// chunk must import nothing but node builtins: a hoisted package import would evaluate lib0
// before main.ts answers the browser-storage global it reads. See the checks at the bottom.

import { build } from 'esbuild';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outdir = resolve(root, 'dist');
const entry = resolve(root, 'src/main.ts');
const outfile = join(outdir, 'main.js');

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

await build({
  entryPoints: [entry],
  outdir,
  entryNames: 'main',
  chunkNames: '[name]-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  minifySyntax: true,
  minifyWhitespace: true,

  packages: 'external',
  logLevel: 'warning',
});

function refuse(what) {
  process.stderr.write(`build: ${what}\n`);
  process.exit(1);
}

if (!existsSync(outfile)) {
  refuse(`${outfile} was not written`);
}

const text = readFileSync(outfile, 'utf8');
const first = text.split('\n', 1)[0] ?? '';
if (first !== '#!/usr/bin/env node') {
  refuse(`dist/main.js starts with ${JSON.stringify(first)} rather than a shebang`);
}

chmodSync(outfile, 0o755);

const eager = [...text.matchAll(/(?:^|;)\s*import\s*(?:[^;]*?\bfrom\s*)?["']([^"']+)["']/gm)]
  .map((match) => match[1])
  .filter((specifier) => !specifier.startsWith('node:'));
if (eager.length > 0) {
  refuse(
    `the entry chunk imports ${eager.join(', ')}; a package reaches it only by being hoisted ` +
      `above the entry point, which puts it ahead of the browser-storage answer in src/main.ts`,
  );
}
