/**
 * The claim a package makes before any of its code runs: what `bin` says can be started.
 * An untrue one is a defect that a client discovers instead of a test.
 *
 * `bin.selvage-mcp` points at `dist/main.js`, which `npm run build` writes and `prepare` runs. This
 * file starts the declared target the way the shell would, through the file's own shebang, rather
 * than through `node <path>`, so the claim that it is startable is the claim actually tested.
 * What the packed package does with it is `packed.test.ts`.
 */

import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startFile } from './helpers/stdio-client.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  bin: Record<string, string>;
};


test('the command `bin` names exists, is executable, and runs the server', async (t) => {
  const target = manifest.bin['selvage-mcp'];
  assert.equal(typeof target, 'string', 'the package promises a command');
  const path = join(root, target as string);

  const first = readFileSync(path, 'utf8').split('\n', 1)[0] ?? '';
  assert.match(first, /^#!\/usr\/bin\/env node$/, `the target starts with ${JSON.stringify(first)}`);
  assert.ok(
    (statSync(path).mode & 0o111) !== 0,
    `${target} is not executable, so the shebang is decoration`,
  );

  // The shebang names `/usr/bin/env`, and a Nix build sandbox has no `/usr/bin` at all, so the
  // kernel cannot exec the file there at all; `startFile` is the two branches, and the failure
  // message says which one ran it.
  const { server, how } = startFile(path);
  t.after(() => server.stop());
  server.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const what = `a ping answered by the command \`bin\` names, run ${how}`;
  assert.deepEqual(await server.nextResult(1, what), {});
  assert.equal((await server.close()).code, 0, server.report());
});
