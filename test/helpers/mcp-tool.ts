import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { StdioServer } from './stdio-client.ts';
import type { SpawnOptions } from './stdio-client.ts';

export function roomIdOf(hosted: string): string {
  const match = /^hosting room (\S+) as (\S+),/.exec(hosted);
  assert.ok(match !== null, `session_host answered something else: ${hosted}`);
  return match[1] as string;
}

export function inviteOf(hosted: string): string {
  const match = /^invite: (\S+)/m.exec(hosted);
  assert.ok(match !== null, `session_host answered no invite URL: ${hosted}`);
  return match[1] as string;
}

export const STEP_MS = 20_000;

export class Tool {
  private nextId = 1;
  private readonly label: string;
  private readonly server: StdioServer;

  private constructor(label: string, server: StdioServer) {
    this.label = label;
    this.server = server;
  }

  static async start(t: TestContext, label: string, options: SpawnOptions): Promise<Tool> {
    const server = StdioServer.start(options);
    t.after(() => server.stop());
    const tool = new Tool(label, server);
    server.send({
      jsonrpc: '2.0',
      id: tool.nextId++,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: label, version: '1' },
      },
    });
    await server.nextResult(1, `${label}'s initialize result`);
    server.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return tool;
  }

  send(name: string, args: Record<string, unknown> = {}): number {
    const id = this.nextId++;
    this.server.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    return id;
  }

  async answered(id: number, name: string, ms: number = STEP_MS): Promise<string> {
    const result = (await this.server.nextResult(id, `${name} on ${this.label}`, ms)) as {
      readonly content?: readonly { readonly text?: string }[];
      readonly isError?: boolean;
    };
    const text = (result.content ?? []).map((block) => block.text ?? '').join('');
    return result.isError === true ? `refused: ${text}` : text;
  }

  async raw(name: string, args: Record<string, unknown> = {}, ms: number = STEP_MS): Promise<string> {
    return await this.answered(this.send(name, args), name, ms);
  }

  async call(name: string, args: Record<string, unknown> = {}, ms: number = STEP_MS): Promise<string> {
    const text = await this.raw(name, args, ms);
    assert.ok(!text.startsWith('refused: '), `${name} on ${this.label} failed: ${text}`);
    return text;
  }

  report(): string {
    return `${this.label}: ${this.server.report()}`;
  }
}
