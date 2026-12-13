import assert from 'node:assert/strict';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { scratch } from './helpers/scratch.ts';
import { ENTRY } from './helpers/stdio-client.ts';

function read(result: unknown): { readonly text: string; readonly isError: boolean } {
  const shape = result as { readonly content?: unknown; readonly isError?: unknown };
  assert.ok(Array.isArray(shape.content), `a result carries content: ${JSON.stringify(result)}`);
  const text = (shape.content as readonly { readonly type?: string; readonly text?: string }[])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
  return { text, isError: shape.isError === true };
}

test('the official SDK initializes, lists tools and calls them', { timeout: 30_000 }, async (t) => {
  const cwd = await scratch('interop');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    cwd,
  });
  const client = new Client({ name: 'interop-probe', version: '1.0.0' });
  t.after(async () => {
    await client.close();
  });

  await client.connect(transport);
  const server = client.getServerVersion();
  assert.equal(server?.name, 'selvage-mcp', `the server named itself ${JSON.stringify(server)}`);

  const listed = await client.listTools();
  const listedNames = listed.tools.map((tool) => tool.name);
  for (const used of ['session_status', 'session_leave']) {
    assert.ok(listedNames.includes(used), `the SDK did not read ${used} off this server`);
  }

  const status = read(await client.callTool({ name: 'session_status' }));
  assert.equal(status.isError, false);
  assert.match(status.text, /^no session:/, `session_status answered ${status.text}`);

  const leave = read(await client.callTool({ name: 'session_leave' }));
  assert.equal(leave.isError, true);
  assert.match(leave.text, /no live session/, `session_leave answered ${leave.text}`);

  await assert.rejects(
    () => client.callTool({ name: 'no_such_tool' }),
    (error: unknown) => (error as { code?: unknown }).code === -32602,
    'an unknown tool was not refused out of band',
  );
  await assert.rejects(
    () => client.callTool({ name: 'read_file', arguments: {} }),
    (error: unknown) => (error as { code?: unknown }).code === -32602,
    'an argument set missing a required name was not refused out of band',
  );
});
