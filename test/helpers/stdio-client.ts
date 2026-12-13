import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ENTRY = fileURLToPath(new URL('../../src/main.ts', import.meta.url));

export interface SpawnOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

const WAIT_MS = 10_000;

interface ExitState {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export class StdioServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly raw: string[] = [];
  private readonly queued: string[] = [];
  private waiter: ((line: string) => void) | undefined;
  private diagnosticWaiter: { text: string; wait: () => void } | undefined;
  private tail = '';
  private diagnostics = '';
  private exitState: ExitState | undefined;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.absorb(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.diagnostics += chunk;
      const waiter = this.diagnosticWaiter;
      if (waiter !== undefined && this.diagnostics.includes(waiter.text)) {
        this.diagnosticWaiter = undefined;
        waiter.wait();
      }
    });
    child.on('exit', (code, signal) => {
      this.exitState = { code, signal };
    });
  }

  static start(options: SpawnOptions = {}): StdioServer {
    return StdioServer.startCommand(process.execPath, [ENTRY], options);
  }

  static startCommand(
    command: string,
    args: readonly string[] = [],
    options: SpawnOptions = {},
  ): StdioServer {
    return new StdioServer(
      spawn(command, [...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: options.env }),
      }),
    );
  }

  stdout(): readonly string[] {
    return this.raw;
  }

  rawStdout(): string {
    return this.raw.map((line) => `${line}\n`).join('') + this.tail;
  }

  stderr(): string {
    return this.diagnostics;
  }

  send(message: unknown): void {
    this.sendRaw(JSON.stringify(message));
  }

  sendRaw(line: string): void {
    this.child.stdin.write(`${line}\n`);
  }

  async nextLine(what: string, ms: number = WAIT_MS): Promise<string> {
    const queued = this.queued.shift();
    if (queued !== undefined) {
      return queued;
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = undefined;
        this.child.kill('SIGKILL');
        reject(new Error(`timed out after ${ms}ms waiting for ${what}\n${this.report()}`));
      }, ms);
      this.waiter = (line) => {
        clearTimeout(timer);
        resolve(line);
      };
    });
  }

  async nextResponse(id: string | number, what: string, ms: number = WAIT_MS): Promise<Record<string, unknown>> {
    const line = await this.nextLine(what, ms);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(
        `stdout carried something that is not a JSON message: ${JSON.stringify(line)}\n${this.report()}`,
      );
    }
    assert.ok(typeof parsed === 'object' && parsed !== null, `not an object: ${line}`);
    const message = parsed as Record<string, unknown>;
    assert.equal(message['jsonrpc'], '2.0', `not a JSON-RPC message: ${line}`);
    assert.equal(message['id'], id, `response to another request: ${line}`);
    return message;
  }

  async nextResult(id: string | number, what: string, ms: number = WAIT_MS): Promise<unknown> {
    const response = await this.nextResponse(id, what, ms);
    assert.ok(!('error' in response), `expected a result, got ${JSON.stringify(response)}`);
    return response['result'];
  }

  async nextError(id: string | number, what: string): Promise<Record<string, unknown>> {
    const response = await this.nextResponse(id, what);
    assert.ok('error' in response, `expected an error, got ${JSON.stringify(response)}`);
    return response['error'] as Record<string, unknown>;
  }

  async waitForDiagnostic(text: string, what: string): Promise<void> {
    if (this.diagnostics.includes(text)) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.diagnosticWaiter = undefined;
        this.child.kill('SIGKILL');
        reject(new Error(`timed out after ${WAIT_MS}ms waiting for ${what}\n${this.report()}`));
      }, WAIT_MS);
      this.diagnosticWaiter = {
        text,
        wait: () => {
          clearTimeout(timer);
          resolve();
        },
      };
    });
  }

  async close(): Promise<ExitState> {
    this.child.stdin.end();
    return this.waitForExit(`the server to exit after stdin closed`);
  }

  async stop(): Promise<void> {
    if (this.exitState !== undefined) {
      return;
    }
    this.child.kill('SIGKILL');
    try {
      await this.waitForExit('the server to die');
    } catch {
    }
  }

  report(): string {
    return [
      `stdout (${this.raw.length} lines):`,
      ...this.raw.map((line) => `  ${line}`),
      `stderr: ${this.diagnostics === '' ? '(empty)' : JSON.stringify(this.diagnostics)}`,
      `exit: ${this.exitState === undefined ? 'still running' : JSON.stringify(this.exitState)}`,
      ...(this.tail === '' ? [] : [`unterminated stdout tail: ${JSON.stringify(this.tail)}`]),
    ].join('\n');
  }

  private absorb(chunk: string): void {
    this.tail += chunk;
    let newline = this.tail.indexOf('\n');
    while (newline !== -1) {
      const line = this.tail.slice(0, newline);
      this.tail = this.tail.slice(newline + 1);
      this.raw.push(line);
      const waiter = this.waiter;
      if (waiter === undefined) {
        this.queued.push(line);
      } else {
        this.waiter = undefined;
        waiter(line);
      }
      newline = this.tail.indexOf('\n');
    }
  }

  private waitForExit(what: string): Promise<ExitState> {
    const state = this.exitState;
    if (state !== undefined) {
      return Promise.resolve(state);
    }
    return new Promise<ExitState>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL');
        reject(new Error(`timed out after ${WAIT_MS}ms waiting for ${what}\n${this.report()}`));
      }, WAIT_MS);
      this.child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  }
}

export function startFile(
  path: string,
  options: SpawnOptions = {},
): { readonly server: StdioServer; readonly how: string } {
  return existsSync('/usr/bin/env')
    ? { server: StdioServer.startCommand(path, [], options), how: 'through its own shebang' }
    : {
        server: StdioServer.startCommand(process.execPath, [path], options),
        how: 'under the Node this suite runs on, the sandbox having no /usr/bin/env',
      };
}

export function assertMessagesOnly(raw: string): Record<string, unknown>[] {
  assert.ok(raw.endsWith('\n'), `stdout does not end with a newline: ${JSON.stringify(raw)}`);
  const lines = raw.split('\n');
  lines.pop();
  return lines.map((line) => {
    const parsed: unknown = JSON.parse(line);
    assert.ok(typeof parsed === 'object' && parsed !== null, `not an object: ${line}`);
    const message = parsed as Record<string, unknown>;
    assert.equal(message['jsonrpc'], '2.0', `not a JSON-RPC message: ${line}`);
    assert.ok(!line.includes('\r'), `carriage return in ${JSON.stringify(line)}`);
    return message;
  });
}
