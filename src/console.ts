import { Console } from 'node:console';
import type { Writable } from 'node:stream';

// stdout carries JSON-RPC on stdio, so every console method must land on stderr.
export function consoleToStderr(stderr: Writable): void {
  globalThis.console = new Console({ stdout: stderr, stderr, colorMode: false });
}
