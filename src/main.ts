#!/usr/bin/env node

import { readFileSync } from 'node:fs';

import { consoleToStderr } from './console.ts';
import type { Session as LiveSession } from './session.ts';
import { ToolRegistry } from './registry.ts';
import { Server } from './server.ts';
import type { ServerInfo } from './server.ts';
import { serve } from './stdio.ts';

import { ActivityChannel } from './notify.ts';

function diagnostic(message: string): void {
  process.stderr.write(`selvage-mcp: ${message}\n`);
}

consoleToStderr(process.stderr);

// lib0 reads localStorage at evaluation time. Define it before
// the dynamic imports below load the engine.
Object.defineProperty(globalThis, 'localStorage', {
  value: undefined,
  configurable: true,
  writable: true,
});

const { Session } = await import('./session.ts');
const { createSessionTools } = await import('./tools.ts');

function packageInfo(): ServerInfo {
  const text = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('../package.json is not an object');
  }
  const { name, version } = parsed as { name?: unknown; version?: unknown };
  if (typeof name !== 'string' || typeof version !== 'string') {
    throw new Error('../package.json names no package or no version');
  }
  return { name, version };
}

const LEAVE_MS = 2_000;

async function leaving(session: LiveSession): Promise<void> {
  if (!session.hasSession()) {
    return;
  }
  diagnostic('leaving the session');
  let deadline: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      session.leave(),
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => {
          reject(new Error(`the room did not answer within ${LEAVE_MS} ms`));
        }, LEAVE_MS);
      }),
    ]);
  } catch (error: unknown) {
    await lastWords(
      `leaving the session: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    if (deadline !== undefined) {
      clearTimeout(deadline);
    }
  }
}

async function lastWords(message: string): Promise<never> {
  process.exitCode = 1;
  await new Promise<void>((written) => {
    process.stderr.write(`selvage-mcp: ${message}\n`, () => {
      written();
    });
  });
  process.exit(1);
}

process.stdout.on('error', (error: unknown) => {
  diagnostic(`stdout: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

const activity = new ActivityChannel();
const session = new Session({ notify: (one) => activity.deliver(one) });
const registry = new ToolRegistry();
for (const tool of createSessionTools(session)) {
  registry.register(tool);
}

const server = new Server({ serverInfo: packageInfo(), log: diagnostic, registry, logging: activity });

try {
  await serve(server, {
    input: process.stdin,
    output: process.stdout,
    diagnostic,
    onWriter: (write) => activity.attach(write),
    onClosed: () => session.endWaits(),
  });
  diagnostic('stdin closed; stopping');
} catch (error: unknown) {
  diagnostic(`stopping: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await leaving(session);
}
