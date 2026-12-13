import { PARSE_ERROR, encode, errorResponse, parseLine } from './jsonrpc.ts';
import type { JsonRpcMessage } from './jsonrpc.ts';
import type { Server } from './server.ts';
import type { Readable, Writable } from 'node:stream';
import { errorText } from './util.ts';

const MAX_STDIO_LINE_BYTES = 16 * 1024 * 1024;

interface TransportIO {
  readonly input: Readable;
  readonly output: Writable;
  readonly diagnostic: (message: string) => void;
  readonly onWriter?: (write: (message: JsonRpcMessage) => void) => void;
  /** Called when input ends, before in-flight tasks drain, so held waits can settle. */
  readonly onClosed?: () => void;
}

export async function serve(server: Server, io: TransportIO): Promise<void> {
  // One queue for responses and notifications alike, so lines never interleave.
  let queue: Promise<void> = Promise.resolve();
  const write = (message: JsonRpcMessage): Promise<void> => {
    const line = encode(message);
    const next = queue.then(() => new Promise<void>((resolve, reject) => {
          io.output.write(line, (error) => {
            if (error === null || error === undefined) {
              resolve();
            } else {
              reject(error);
            }
          });
        }));
    queue = next.catch(() => undefined);
    return next;
  };
  io.onWriter?.((message) => {
    void write(message).catch((error: unknown) => {
      io.diagnostic(`writing a notification: ${errorText(error)}`);
    });
  });

  const outstanding = new Set<Promise<void>>();
  let failure: unknown;
  const run = (work: () => Promise<void>): void => {
    const started = Promise.resolve() .then(work) .catch((error: unknown) => {
        if (failure === undefined) failure = error;
      });
    outstanding.add(started);
    void started.then(() => {
      outstanding.delete(started);
    });
  };

  const handleLine = async (line: string): Promise<void> => {
    const parsed = parseLine(line);
    switch (parsed.kind) {
      case 'fault': io.diagnostic(`refusing a malformed message: ${parsed.error.message}`);
        await write(errorResponse(parsed.id, parsed.error));
        return;
      case 'unsolicited': io.diagnostic(`ignoring ${parsed.reason}`);
        return;
      case 'notification': server.notify(parsed.notification);
        return;
      case 'request': await write(await server.answer(parsed.request));
        return;
    }
  };
  let inputFailure: unknown;
  let inputFailed = false;
  // Newline-delimited reader: chunks are joined once per line, bytes counted as they
  // land, and a line past the bound is dropped with a parse error naming no id.
  let pending: string[] = [];
  let pendingBytes = 0;
  let dropping = false;
  const onLine = (line: string): void => {
    run(() => handleLine(line));
  };
  const onDrop = (bytes: number): void => {
    io.diagnostic(`dropping a line of ${bytes} bytes past the bound`);
    run(() => write(errorResponse(undefined, {
          code: PARSE_ERROR,
          message: `Parse error: the message is longer than ${MAX_STDIO_LINE_BYTES} bytes and was not read`, })));
  };
  const collect = (piece: string): void => {
    if (piece === '' || dropping) return;
    pending.push(piece);
    pendingBytes += Buffer.byteLength(piece, 'utf8');
    if (pendingBytes > MAX_STDIO_LINE_BYTES) {
      const bytes = pendingBytes;
      dropping = true;
      pending = [];
      pendingBytes = 0;
      onDrop(bytes);
    }
  };
  const finish = (piece: string): void => {
    const piece_ = piece.endsWith('\r') ? piece.slice(0, -1) : piece;
    if (dropping) {
      dropping = false;
      return;
    }
    const line = pending.join('') + piece_;
    const lineBytes = pendingBytes + Buffer.byteLength(piece, 'utf8');
    pending = [];
    pendingBytes = 0;
    if (lineBytes > MAX_STDIO_LINE_BYTES) {
      onDrop(lineBytes);
      return;
    }
    if (line.trim() !== '') onLine(line);
  };
  const push = (chunk: string): void => {
    let from = 0;
    let newline = chunk.indexOf('\n');
    while (newline !== -1) {
      finish(chunk.slice(from, newline));
      from = newline + 1;
      newline = chunk.indexOf('\n', from);
    }
    collect(from === 0 ? chunk : chunk.slice(from));
  };

  try {
  await new Promise<void>((done, failed) => {
    io.input.setEncoding('utf8');
    io.input.on('data', (chunk: string) => {
      push(chunk);
    });
    io.input.on('end', () => {
      io.onClosed?.();
      done();
    });
    io.input.on('error', failed);
  });
  } catch (error: unknown) {
    // A broken input stream is an end of input too: settle, drain, then report.
    inputFailed = true;
    inputFailure = error;
    io.onClosed?.();
  }
  for (;;) {
    const pending_ = [...outstanding];
    if (pending_.length === 0) break;
    await Promise.all(pending_);
  }
  if (failure !== undefined) throw failure;
  if (inputFailed) throw inputFailure;
}
