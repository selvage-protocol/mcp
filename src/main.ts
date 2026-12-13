#!/usr/bin/env node

import { readFileSync } from 'node:fs';

import { Console } from 'node:console';
import { errorText } from './util.ts';
import type { Session as LiveSession } from './session.ts';
import { ToolRegistry } from './registry.ts';
import { Server } from './server.ts';
import type { ServerInfo } from './server.ts';
import { serve } from './stdio.ts';

import { ActivityChannel } from './notify.ts';

function diagnostic(message: string): void {
  process.stderr.write(`selvage-mcp: ${message}\n`);
}

// Stdout is the protocol stream: point every console method at stderr instead, so no
// library's stray log can corrupt a frame.
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr, colorMode: false });

Object.defineProperty(globalThis, 'localStorage', { value: undefined, configurable: true, writable: true });

const { Session } = await import('./session.ts');
const { createSessionTools } = await import('./tools.ts');

function packageInfo(): ServerInfo {
  const parsed: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (typeof parsed !== 'object' || parsed === null) throw new Error('../package.json is not an object');
  const { name, version } = parsed as { name?: unknown; version?: unknown };
  if (typeof name !== 'string' || typeof version !== 'string') {
    throw new Error('../package.json names no package or no version');
  }
  return { name, version };
}

const LEAVE_MS = 2_000;

async function leaving(session: LiveSession): Promise<void> {
  if (!session.hasSession()) return;
  diagnostic('leaving the session');
  let deadline: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      session.leave(), new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => {
          reject(new Error(`the room did not answer within ${LEAVE_MS} ms`));
        }, LEAVE_MS);
      }), ]);
  } catch (error: unknown) {
    await new Promise<void>((written) => {
      process.stderr.write(`selvage-mcp: leaving the session: ${errorText(error)}\n`, () => written());
    });
    process.exit(1);
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
  }
}

process.stdout.on('error', (error: unknown) => {
  diagnostic(`stdout: ${errorText(error)}`);
  process.exitCode = 1;
});

const activity = new ActivityChannel();
const session = new Session({ notify: (one) => activity.deliver(one) });
const registry = new ToolRegistry();
for (const tool of createSessionTools(session)) registry.register(tool);

const server = new Server({ serverInfo: packageInfo(), log: diagnostic, registry, logging: activity });

try {
  await serve(server, {
    input: process.stdin, output: process.stdout, diagnostic, onWriter: (write) => activity.attach(write),
    onClosed: () => session.endWaits(), });
  diagnostic('stdin closed; stopping');
} catch (error: unknown) {
  diagnostic(`stopping: ${errorText(error)}`);
  process.exitCode = 1;
} finally {
  await leaving(session);
}
