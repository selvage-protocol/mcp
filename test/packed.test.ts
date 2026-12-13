import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { remove, scratch, TMP } from './helpers/scratch.ts';
import { startFile } from './helpers/stdio-client.ts';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  readonly name: string;
  readonly version: string;
  readonly dependencies?: Record<string, string>;
};

async function npm(args: readonly string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await exec('npm', [...args], {
      cwd,
      env: { ...process.env, TMPDIR: TMP, NO_UPDATE_NOTIFIER: '1' },
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const said = error as { readonly message: string; readonly stdout?: string; readonly stderr?: string };
    throw new Error(
      `npm ${args.join(' ')} in ${cwd} failed: ${said.message}\n` +
        `${said.stdout ?? ''}${said.stderr ?? ''}`,
    );
  }
}

test('the packed tarball installs outside the checkout and its command answers a client', { timeout: 300_000 }, async (t) => {
  const into = await scratch('packed');

  await npm(['pack', '--pack-destination', into, '--no-audit', '--no-fund'], root);
  const tarballs = readdirSync(into).filter((name) => name.endsWith('.tgz'));
  assert.equal(tarballs.length, 1, `npm pack wrote ${tarballs.join(', ') || 'nothing'}`);
  const tarball = join(into, tarballs[0] as string);

  const project = join(into, 'consumer');
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, 'package.json'),
    `${JSON.stringify({ name: 'packed-probe', version: '1.0.0', private: true }, null, 2)}\n`,
  );
  cpSync(join(root, 'node_modules'), join(project, 'node_modules'), {
    recursive: true,
    dereference: true,
  });
  await npm(['install', '--offline', '--no-save', '--no-audit', '--no-fund', tarball], project);

  const installed = join(project, 'node_modules', manifest.name);
  assert.ok(
    existsSync(join(installed, 'dist', 'main.js')),
    `the tarball carries no dist/main.js: ${readdirSync(installed).join(', ')}`,
  );
  assert.deepEqual(
    readdirSync(join(installed, 'dist')).sort(),
    readdirSync(join(root, 'dist')).sort(),
    'the tarball carries a different artifact than the build wrote',
  );
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    assert.ok(
      existsSync(join(project, 'node_modules', name)),
      `${name} did not survive the install, and the engine imports it`,
    );
  }

  const command = join(project, 'node_modules', '.bin', manifest.name);
  assert.ok(existsSync(command), `the install left no ${manifest.name} command`);
  const { server, how } = startFile(command, { cwd: project });
  t.after(() => server.stop());

  server.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'packed-probe', version: '1' },
    },
  });
  const hello = (await server.nextResult(1, `the initialize result, from the installed command run ${how}`)) as {
    readonly protocolVersion?: unknown;
    readonly serverInfo?: { readonly name?: unknown; readonly version?: unknown };
  };
  assert.equal(hello.serverInfo?.name, manifest.name, `the installed server named itself ${JSON.stringify(hello.serverInfo)}`);
  assert.equal(
    hello.serverInfo?.version,
    manifest.version,
    'the version the installed server announced is not the one it was installed as',
  );

  server.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const listed = (await server.nextResult(2, 'the tools/list result')) as {
    readonly tools?: readonly { readonly name?: unknown }[];
  };
  assert.ok(Array.isArray(listed.tools), `tools/list answered ${JSON.stringify(listed)}`);
  assert.ok(listed.tools.length > 0, 'the installed server serves no tools');

  assert.equal((await server.close()).code, 0, server.report());

  await remove(into);
});
