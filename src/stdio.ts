import { PARSE_ERROR, encode, errorResponse, parseLine } from './jsonrpc.ts';
import type { JsonRpcMessage } from './jsonrpc.ts';
import type { Server } from './server.ts';
import type { Readable, Writable } from 'node:stream';

export const MAX_STDIO_LINE_BYTES = 16 * 1024 * 1024;

export class LineReader {
  private pending: string[] = [];
  private pendingBytes = 0;
  private dropping = false;
  private readonly onLine: (line: string) => void;
  private readonly onDrop: (bytes: number) => void;

  constructor(onLine: (line: string) => void, onDrop: (bytes: number) => void) {
    this.onLine = onLine;
    this.onDrop = onDrop;
  }

  push(chunk: string): void {
    let from = 0;
    let newline = chunk.indexOf('\n');
    while (newline !== -1) {
      this.finish(chunk.slice(from, newline));
      from = newline + 1;
      newline = chunk.indexOf('\n', from);
    }
    this.collect(from === 0 ? chunk : chunk.slice(from));
  }

  private collect(piece: string): void {
    if (piece === '' || this.dropping) {
      return;
    }
    this.pending.push(piece);
    this.pendingBytes += Buffer.byteLength(piece, 'utf8');
    if (this.pendingBytes > MAX_STDIO_LINE_BYTES) {
      const bytes = this.pendingBytes;
      this.dropping = true;
      this.pending = [];
      this.pendingBytes = 0;
      this.onDrop(bytes);
    }
  }

  private finish(piece: string): void {
    const piece_ = piece.endsWith('\r') ? piece.slice(0, -1) : piece;
    if (this.dropping) {
      this.dropping = false;
      return;
    }
    const line = this.pending.join('') + piece_;
    const lineBytes = this.pendingBytes + Buffer.byteLength(piece, 'utf8');
    this.pending = [];
    this.pendingBytes = 0;
    if (lineBytes > MAX_STDIO_LINE_BYTES) {
      this.onDrop(lineBytes);
      return;
    }
    if (line.trim() !== '') {
      this.onLine(line);
    }
  }
}

class StreamWriter {
  private readonly output: Writable;
  private queue: Promise<void> = Promise.resolve();

  constructor(output: Writable) {
    this.output = output;
  }

  write(message: JsonRpcMessage): Promise<void> {
    const line = encode(message);
    const next = this.queue.then(
      () =>
        new Promise<void>((resolve, reject) => {
          this.output.write(line, (error) => {
            if (error === null || error === undefined) {
              resolve();
            } else {
              reject(error);
            }
          });
        }),
    );
    this.queue = next.catch(() => undefined);
    return next;
  }
}

export interface TransportIO {
  readonly input: Readable;
  readonly output: Writable;
  readonly diagnostic: (message: string) => void;
  readonly onWriter?: (write: (message: JsonRpcMessage) => void) => void;
  readonly onClosed?: () => void;
}

export async function serve(server: Server, io: TransportIO): Promise<void> {
  const writer = new StreamWriter(io.output);
  io.onWriter?.((message) => {
    void writer.write(message).catch((error: unknown) => {
      io.diagnostic(`writing a notification: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  const outstanding = new Set<Promise<void>>();
  let failure: unknown;

  const run = (work: () => Promise<void>): void => {
    const started = Promise.resolve()
      .then(work)
      .catch((error: unknown) => {
        if (failure === undefined) {
          failure = error;
        }
      });
    outstanding.add(started);
    void started.then(() => {
      outstanding.delete(started);
    });
  };

  const handleLine = async (line: string): Promise<void> => {
    const parsed = parseLine(line);
    switch (parsed.kind) {
      case 'fault':
        io.diagnostic(`refusing a malformed message: ${parsed.error.message}`);
        await writer.write(errorResponse(parsed.id, parsed.error));
        return;
      case 'unsolicited':
        io.diagnostic(`ignoring ${parsed.reason}`);
        return;
      case 'notification':
        server.notify(parsed.notification);
        return;
      case 'request':
        await writer.write(await server.answer(parsed.request));
        return;
    }
  };

  await new Promise<void>((done, failed) => {
    const reader = new LineReader(
      (line) => {
        run(() => handleLine(line));
      },
      (bytes) => {
        io.diagnostic(`dropping a line of ${bytes} bytes with no newline past the bound`);
        run(() =>
          writer.write(
            errorResponse(undefined, {
              code: PARSE_ERROR,
              message: `Parse error: the message is longer than ${MAX_STDIO_LINE_BYTES} bytes and was not read`,
            }),
          ),
        );
      },
    );
    io.input.setEncoding('utf8');
    io.input.on('data', (chunk: string) => {
      reader.push(chunk);
    });
    io.input.on('end', () => {
      io.onClosed?.();
      done();
    });
    io.input.on('error', failed);
  });

  for (;;) {
    const pending = [...outstanding];
    if (pending.length === 0) {
      break;
    }
    await Promise.all(pending);
  }
  if (failure !== undefined) {
    throw failure;
  }
}
