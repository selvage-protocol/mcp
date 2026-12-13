import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants, existsSync, renameSync, statSync } from 'node:fs';
import { open, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { MAX_GRANT_FILE_BYTES } from '../vendor/bridge/index.ts';
import { enumerateGrant, readGrantedFile, writeGrantedFile } from '../src/grant.ts';
import { Session } from '../src/session.ts';
import { StubEngine, StubFactory, INVITE, refused } from './helpers/stub-engine.ts';
import { put, remove, scratch } from './helpers/scratch.ts';
import { until } from './helpers/until.ts';

async function hostOver(
  root: string,
  engine: StubEngine,
): Promise<{ session: Session; engine: StubEngine }> {
  const factory = new StubFactory(engine);
  const session = new Session({ engines: factory, documentWaitMs: 200 });
  await session.host({ root, serverUrl: 'ws://room.example', displayName: 'agent' });
  return { session, engine };
}

async function makeFifo(at: string, ms = 5_000): Promise<string | undefined> {
  return await new Promise((resolve) => {
    const child = spawn('mkfifo', [at], { stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(`mkfifo did not finish within ${ms} ms`);
    }, ms);
    child.on('error', (error: Error) => {
      clearTimeout(timer);
      resolve(`mkfifo could not be run: ${error.message}`);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve(code === 0 ? undefined : `mkfifo exited with ${code ?? signal ?? 'no code'}`);
    });
  });
}

async function answeredWithin<T>(
  what: string,
  ms: number,
  work: () => Promise<T>,
  observed: () => unknown,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `${what} was still pending ${ms} ms later, so the call never returned — which is the wait ` +
            `this test forbids. What the host can see of it: ${JSON.stringify(observed())}`,
        ),
      );
    }, ms);
  });
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

test('a host publishes the walk: the excludes, the ignore files and no descent into a link', async () => {
  const root = await scratch('walk');
  const outside = await scratch('walk-outside');
  try {
    await put(root, 'a.txt', 'a');
    await put(root, 'Zed.txt', 'z');
    await put(root, 'sub/one.txt', 'one');
    await put(root, 'sub/two.txt', 'two');
    await put(root, 'ignored.txt', 'ignored by the folder');
    await put(root, 'kept-back.txt', 'kept by a later pattern');
    await put(root, '.gitignore', 'ignored.txt\n!kept-back.txt\n');
    await put(root, 'from-outside.txt', 'ignored by the repository');
    await put(root, 'kept-back.txt', 'kept by a later pattern');
    await put(root, '.git/info/exclude', 'from-outside.txt\nkept-back.txt\n');
    await put(root, 'node_modules/dep/index.js', 'an excluded directory');
    await put(root, '.ssh/id_rsa', 'a secret directory');
    await put(root, '.env', 'a secret file');
    await put(root, 'secret.pem', 'a secret key');
    await put(outside, 'escaped.txt', 'outside the folder');

    await symlink(outside, join(root, 'link'));

    const walked = await enumerateGrant(root);
    assert.deepEqual(walked.paths, [
      '.gitignore',
      'Zed.txt',
      'a.txt',
      'kept-back.txt',
      'sub/one.txt',
      'sub/two.txt',
    ]);
    assert.equal(walked.cut, undefined);
  } finally {
    await remove(root);
    await remove(outside);
  }
});

test('a room path under a directory that became a link out of the folder is refused, not read', async () => {
  const root = await scratch('clamp');
  const outside = await scratch('clamp-outside');
  try {
    await put(root, 'a.txt', 'a');
    await put(root, 'sub/x.txt', 'inside the folder\n');
    await put(outside, 'x.txt', 'outside the folder\n');

    const walked = await enumerateGrant(root);
    assert.deepEqual(walked.paths, ['a.txt', 'sub/x.txt']);

    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      documents: ['sub/x.txt'],
    });
    const { session } = await hostOver(root, engine);

    await rm(join(root, 'sub'), { recursive: true });
    await symlink(outside, join(root, 'sub'));

    await assert.rejects(session.read('sub/x.txt'), refused('not-a-file'));
    assert.equal(engine.texts.has('sub/x.txt'), false);
    assert.deepEqual(
      engine.calls.filter((call) => call.startsWith('insert')),
      [],
    );
  } finally {
    await remove(root);
    await remove(outside);
  }
});

test('a granted file that became a link out of the folder is refused at the leaf', async () => {
  const root = await scratch('leaf');
  const outside = await scratch('leaf-outside');
  try {
    await put(root, 'leaf.txt', 'inside the folder\n');
    await put(outside, 'elsewhere.txt', 'outside the folder\n');
    const walked = await enumerateGrant(root);
    assert.deepEqual(walked.paths, ['leaf.txt']);

    const engine = new StubEngine({ role: 'host', invite: INVITE, listing: walked.paths });
    const { session } = await hostOver(root, engine);

    await rm(join(root, 'leaf.txt'));
    await symlink(join(outside, 'elsewhere.txt'), join(root, 'leaf.txt'));

    await assert.rejects(session.read('leaf.txt'), refused('not-a-file'));
    assert.equal(engine.texts.has('leaf.txt'), false);
  } finally {
    await remove(root);
    await remove(outside);
  }
});

test('a host answers a hold from its own folder, and a read goes through the shareable gate', async () => {
  const root = await scratch('seed');
  try {
    await put(root, 'a.txt', 'from the folder\n');
    const walked = await enumerateGrant(root);
    const engine = new StubEngine({ role: 'host', invite: INVITE, listing: walked.paths });
    const { session } = await hostOver(root, engine);

    engine.emit({ type: 'documentsChanged', documents: ['a.txt'] });
    await until(
      'the host to seed a.txt',
      () => engine.text('a.txt'),
      (text) => text === 'from the folder\n',
    );

    engine.emit({ type: 'documentsChanged', documents: ['../outside.txt'] });
    const problems = await until(
      'the refused seed to be recorded',
      () => session.status().problems,
      (rows) => rows.length > 0,
    );
    assert.equal(problems[0]?.path, '../outside.txt');
    assert.equal(problems[0]?.cause, 'not-granted');
    assert.deepEqual(engine.calls.filter((call) => call.includes('outside.txt')), []);

    await put(root, 'late.txt', 'late text\n');
    engine.emit({ type: 'documentsChanged', documents: ['late.txt'] });
    const lateProblems = await until(
      'the unlisted seed refusal to be recorded',
      () => session.status().problems,
      (rows) => rows.some((row) => row.path === 'late.txt'),
    );
    assert.equal(lateProblems.find((row) => row.path === 'late.txt')?.cause, 'not-granted');
    assert.deepEqual(engine.calls.filter((call) => call.includes('late.txt')), []);
    const read = await session.read('a.txt');
    assert.equal(read.text, 'from the folder\n');
  } finally {
    await remove(root);
  }
});

test('a seed batch stops when the session is left mid-batch', async () => {
  const root = await scratch('seed-leave');
  try {
    await put(root, 'a.txt', 'from the folder\n');
    await put(root, 'b.txt', 'bee\n');
    const walked = await enumerateGrant(root);
    let sessionRef: Session | undefined;
    let leaving: Promise<void> | undefined;
    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      onHas: (path) => {
        if (path === 'b.txt') {
          leaving = sessionRef?.leave();
        }
      },
    });
    const { session } = await hostOver(root, engine);
    sessionRef = session;
    engine.emit({ type: 'documentsChanged', documents: ['a.txt', 'b.txt'] });
    await until(
      'a.txt to be seeded before the leave',
      () => engine.text('a.txt'),
      (text) => text === 'from the folder\n',
    );
    await leaving;
    assert.deepEqual(
      engine.calls.filter((call) => call.includes('b.txt')),
      [],
      'the batch seeded past the leave',
    );
    assert.equal(engine.text('b.txt'), '');
  } finally {
    await remove(root);
  }
});

test('a host seeds a path once while a second ask for it is in flight', async () => {
  const root = await scratch('one-seed');
  try {
    const body = 'from the folder\n';
    await put(root, 'a.txt', body);
    const walked = await enumerateGrant(root);
    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      onOpen: (path, stub) => {
        if (path === 'a.txt') {
          stub.emit({ type: 'documentsChanged', documents: ['a.txt'] });
        }
      },
    });
    const { session } = await hostOver(root, engine);

    const read = await session.read('a.txt');
    assert.equal(read.text, body, 'the read answered with the seeded text');
    assert.equal(
      await until(
        'a.txt to hold the folder text once',
        () => engine.text('a.txt'),
        (text) => text === body,
        1_000,
      ),
      body,
    );
    assert.deepEqual(
      engine.calls.filter((call) => call.startsWith('insert ')),
      [`insert a.txt 0 ${JSON.stringify(body)}`],
    );
  } finally {
    await remove(root);
  }
});

test('a host does not seed over a document the room delivers while the folder is being read', async () => {
  const root = await scratch('seed-arrival');
  try {
    const folderText = 'from the folder\n';
    const roomText = 'from the room\n';
    await put(root, 'a.txt', folderText);
    const walked = await enumerateGrant(root);
    let looks = 0;
    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      onHas: (_path, stub) => {
        looks += 1;
        if (looks === 2) {
          queueMicrotask(() => {
            stub.remote('a.txt', roomText);
          });
        }
      },
      onOpen: (path, stub) => {
        if (path === 'a.txt') {
          stub.emit({ type: 'documentsChanged', documents: ['a.txt'] });
        }
      },
    });
    const { session } = await hostOver(root, engine);

    const read = await session.read('a.txt');
    assert.equal(read.text, roomText, "the read answered with the room's text");
    assert.deepEqual(
      engine.calls.filter((call) => call.startsWith('insert a.txt')),
      [],
      "the folder's text went in on top of the room's",
    );
    assert.equal(engine.text('a.txt'), roomText, "the room's text is the one that stands");
  } finally {
    await remove(root);
  }
});

test('a host puts the room\'s changes on disk, and does not create what the folder lacks', async () => {
  const root = await scratch('apply');
  try {
    await put(root, 'a.txt', 'one\n');
    const walked = await enumerateGrant(root);
    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      texts: new Map([['a.txt', 'one\n']]),
    });
    const { session } = await hostOver(root, engine);

    engine.remote('a.txt', 'two\n');
    engine.emit({ type: 'documentChanged', path: 'a.txt' });
    const applied = await until(
      'the folder to hold the room\'s text',
      () => readFile(join(root, 'a.txt'), 'utf8'),
      (text) => text === 'two\n',
    );
    assert.equal(applied, 'two\n');
    assert.deepEqual(session.status().problems, []);

    engine.remote('new.txt', 'from the room\n');
    engine.emit({ type: 'documentChanged', path: 'new.txt' });
    const problems = await until(
      'the refused write to be recorded',
      () => session.status().problems,
      (rows) => rows.length > 0,
    );
    assert.equal(problems[0]?.path, 'new.txt');
    assert.equal(problems[0]?.cause, 'not-granted');
    assert.equal(existsSync(join(root, 'new.txt')), false);
  } finally {
    await remove(root);
  }
});

test('a change for a path this replica holds no document for leaves the file alone', async () => {
  const root = await scratch('empty-write');
  try {
    const before = 'the host wrote this\n';
    await put(root, 'a.txt', before);
    const walked = await enumerateGrant(root);
    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      documents: ['a.txt'],
      texts: new Map(),
    });
    const { session } = await hostOver(root, engine);

    engine.emit({ type: 'documentChanged', path: 'a.txt' });
    await until(
      'the change to be applied or refused',
      async () => ({
        problems: session.status().problems.length,
        text: await readFile(join(root, 'a.txt'), 'utf8'),
      }),
      (seen) => seen.problems > 0 || seen.text !== before,
      1_000,
    );
    assert.equal(
      await readFile(join(root, 'a.txt'), 'utf8'),
      before,
      'the write-back emptied the file',
    );
    const problems = session.status().problems;
    assert.equal(problems[0]?.path, 'a.txt');
    assert.equal(problems[0]?.cause, 'no-document');
  } finally {
    await remove(root);
  }
});

test('a change for a document the room holds empty still empties the file', async () => {
  const root = await scratch('empty-document');
  try {
    await put(root, 'a.txt', 'the host wrote this\n');
    const walked = await enumerateGrant(root);
    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      documents: ['a.txt'],
      texts: new Map([['a.txt', '']]),
    });
    const { session } = await hostOver(root, engine);

    engine.emit({ type: 'documentChanged', path: 'a.txt' });
    const emptied = await until(
      'the folder to follow the room to empty',
      () => readFile(join(root, 'a.txt'), 'utf8'),
      (text) => text === '',
      1_000,
    );
    assert.equal(emptied, '');
    assert.deepEqual(session.status().problems, []);
  } finally {
    await remove(root);
  }
});

test('a second change for a path waits for the write-back before it, and the last text lands', async () => {
  const root = await scratch('write-back-order');
  try {
    const wide = 'x'.repeat(MAX_GRANT_FILE_BYTES - 32);
    const older = `${'A'.repeat(MAX_GRANT_FILE_BYTES - 32)}\n`;
    const newer = 'new\n';
    for (let round = 0; round < 3; round += 1) {
      await put(root, 'a.txt', `${wide}\n`);
      let landed = false;
      const engine = new StubEngine({
        role: 'host',
        invite: INVITE,
        listing: ['a.txt'],
        documents: ['a.txt'],
        texts: new Map([['a.txt', older]]),
        onText: (path, stub) => {
          if (!landed) {
            landed = true;
            stub.remote(path, newer);
            stub.emit({ type: 'documentChanged', path });
          }
        },
      });
      const { session } = await hostOver(root, engine);
      engine.emit({ type: 'documentChanged', path: 'a.txt' });
      const text = await until(
        'the folder to hold the room\'s last text',
        () => readFile(join(root, 'a.txt'), 'utf8'),
        (current) => current === newer,
        3_000,
      );
      assert.equal(text, newer, `round ${round} holds a mixture of two changes`);
      await session.leave();
    }
  } finally {
    await remove(root);
  }
});


test('a host keeps its own folder true to an edit it applied, and a guest writes nothing', async () => {
  const root = await scratch('own-edit');
  try {
    await put(root, 'a.txt', 'one\n');
    const walked = await enumerateGrant(root);
    let echoed = 0;
    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      documents: ['a.txt'],
      texts: new Map([['a.txt', 'one\n']]),
      onText: () => {
        echoed += 1;
      },
    });
    const { session } = await hostOver(root, engine);

    const outcome = await session.write('a.txt', 'two\n');
    assert.equal(outcome.disk, 'written');
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'two\n');
    const beforeEcho = echoed;
    engine.emit({ type: 'documentChanged', path: 'a.txt' });
    await until('the room\'s echo to be read', () => echoed, (seen) => seen > beforeEcho, 1_000);
    assert.deepEqual(session.status().problems, []);
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'two\n');

    let guestReads = 0;
    const guestEngine = new StubEngine({
      listing: ['a.txt'],
      documents: ['a.txt'],
      texts: new Map([['a.txt', 'one\n']]),
      onText: () => {
        guestReads += 1;
      },
    });
    const guest = new Session({ engines: new StubFactory(guestEngine) });
    await guest.join({ invite: INVITE, displayName: 'agent' });
    guestEngine.remote('a.txt', 'from the room\n');
    guestEngine.emit({ type: 'documentChanged', path: 'a.txt' });
    const beforeGuest = echoed;
    engine.emit({ type: 'documentChanged', path: 'a.txt' });
    await until('the host\'s later echo to be read', () => echoed, (seen) => seen > beforeGuest, 1_000);
    assert.deepEqual(guest.status().problems, []);
    assert.deepEqual(guestEngine.calls.filter((call) => /^(open|insert|delete)/.test(call)), []);
    assert.equal(guestReads, 0, 'a guest asks the room for no text, having no folder to write it to');
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'two\n');
  } finally {
    await remove(root);
  }
});

test('a write into the shared folder resolves the path itself, so a link swapped in is refused', async () => {
  const root = await scratch('write-clamp');
  const outside = await scratch('write-clamp-outside');
  try {
    await put(root, 'sub/x.txt', 'inside the folder\n');
    await put(root, 'leaf.txt', 'inside the folder\n');
    await put(outside, 'x.txt', 'outside the folder\n');
    await put(outside, 'elsewhere.txt', 'outside the folder\n');

    await put(root, 'sub/deep/x.txt', 'inside the folder\n');
    assert.deepEqual(await writeGrantedFile(root, 'sub/deep/x.txt', 'from the room\n'), {
      kind: 'written',
    });
    assert.equal(await readFile(join(root, 'sub/deep/x.txt'), 'utf8'), 'from the room\n');
    assert.equal(await readFile(join(outside, 'x.txt'), 'utf8'), 'outside the folder\n');
    assert.deepEqual(await writeGrantedFile(root, 'sub/elsewhere/x.txt', 'from the room\n'), {
      kind: 'refused',
      cause: 'missing',
    });
    assert.equal(existsSync(join(root, 'sub/elsewhere')), false);
    await rm(join(root, 'sub'), { recursive: true });
    await symlink(outside, join(root, 'sub'));
    await rm(join(root, 'leaf.txt'));
    await symlink(join(outside, 'elsewhere.txt'), join(root, 'leaf.txt'));

    assert.deepEqual(await writeGrantedFile(root, 'sub/x.txt', 'from the room\n'), {
      kind: 'refused',
      cause: 'not-a-file',
    });
    assert.deepEqual(await writeGrantedFile(root, 'leaf.txt', 'from the room\n'), {
      kind: 'refused',
      cause: 'not-a-file',
    });
    assert.equal(await readFile(join(outside, 'x.txt'), 'utf8'), 'outside the folder\n');
    assert.equal(await readFile(join(outside, 'elsewhere.txt'), 'utf8'), 'outside the folder\n');

    await put(root, 'kept.txt', 'one\n');
    assert.deepEqual(await writeGrantedFile(root, 'kept.txt', 'two\n'), { kind: 'written' });
    assert.equal(await readFile(join(root, 'kept.txt'), 'utf8'), 'two\n');

    assert.deepEqual(await writeGrantedFile(root, 'new.txt', 'from the room\n'), {
      kind: 'refused',
      cause: 'missing',
    });
    assert.equal(existsSync(join(root, 'new.txt')), false);
  } finally {
    await remove(root);
    await remove(outside);
  }
});

test('a write lands the text it was given whole, and nothing of a longer one behind', async () => {
  const root = await scratch('write-whole');
  try {
    await put(root, 'a.txt', 'ada types here\n');
    assert.deepEqual(await writeGrantedFile(root, 'a.txt', 'grace types here\n'), { kind: 'written' });
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'grace types here\n');

    assert.deepEqual(await writeGrantedFile(root, 'a.txt', 'bo\n'), { kind: 'written' });
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'bo\n');

    assert.deepEqual(await writeGrantedFile(root, 'a.txt', 'a longer line again\n'), { kind: 'written' });
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'a longer line again\n');
  } finally {
    await remove(root);
  }
});

test('a leaf over the size a session carries is refused, and left as it was', async () => {
  const root = await scratch('write-bound');
  try {
    const over = 'x'.repeat(MAX_GRANT_FILE_BYTES + 1);
    await put(root, 'big.txt', over);
    assert.deepEqual(await writeGrantedFile(root, 'big.txt', 'small\n'), {
      kind: 'refused',
      cause: 'too-large',
    });
    assert.equal(statSync(join(root, 'big.txt')).size, MAX_GRANT_FILE_BYTES + 1);
  } finally {
    await remove(root);
  }
});

test('a FIFO at a granted path is refused by the write clamp rather than waited on', async (t) => {
  const root = await scratch('write-fifo');
  try {
    const why = await makeFifo(join(root, 'pipe'));
    if (why !== undefined) {
      t.skip(`no FIFO could be made here, so the write leaf's guard did not run: ${why}`);
      return;
    }
    assert.deepEqual(
      await answeredWithin(
        'a write of a FIFO leaf',
        2_000,
        () => writeGrantedFile(root, 'pipe', 'from the room\n'),
        () => ({ isFIFO: statSync(join(root, 'pipe')).isFIFO() }),
      ),
      { kind: 'refused', cause: 'not-a-file' },
    );
    assert.equal(statSync(join(root, 'pipe')).isFIFO(), true, 'the refusal changed the leaf');

    const reader = await open(join(root, 'pipe'), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      assert.deepEqual(await writeGrantedFile(root, 'pipe', 'from the room\n'), {
        kind: 'refused',
        cause: 'not-a-file',
      });
    } finally {
      await reader.close();
    }
  } finally {
    await remove(root);
  }
});

test('a FIFO at a granted path is refused by the read, and the walk does not name it', async (t) => {
  const root = await scratch('read-fifo');
  try {
    const why = await makeFifo(join(root, 'pipe'));
    if (why !== undefined) {
      t.skip(`no FIFO could be made here, so the read's verdict on one was not tested: ${why}`);
      return;
    }
    await put(root, 'a.txt', 'a plain file\n');
    assert.deepEqual(
      await answeredWithin(
        'a read of a FIFO leaf',
        2_000,
        () => readGrantedFile(root, 'pipe'),
        () => ({ isFIFO: statSync(join(root, 'pipe')).isFIFO() }),
      ),
      { kind: 'refused', cause: 'not-a-file' },
    );
    assert.deepEqual((await enumerateGrant(root)).paths, ['a.txt']);
  } finally {
    await remove(root);
  }
});

test('a room change whose leaf becomes a FIFO in flight is refused, and said in problems', async (t) => {
  const root = await scratch('fifo-swap');
  try {
    await put(root, 'a.txt', 'one\n');
    const why = await makeFifo(join(root, 'pipe'));
    if (why !== undefined) {
      t.skip(`no FIFO could be made here, so the in-flight swap was not tested: ${why}`);
      return;
    }
    const walked = await enumerateGrant(root);
    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      texts: new Map([['a.txt', 'one\n']]),
      onText: (path) => {
        const at = join(root, path);
        if (path === 'a.txt' && statSync(at).isFile()) {
          renameSync(join(root, 'pipe'), at);
        }
      },
    });
    const { session } = await hostOver(root, engine);

    engine.remote('a.txt', 'two\n');
    engine.emit({ type: 'documentChanged', path: 'a.txt' });
    const problems = await until(
      'the write-back to answer',
      () => session.status().problems,
      (rows) => rows.length > 0,
      2_000,
    );
    assert.equal(problems[0]?.path, 'a.txt');
    assert.equal(problems[0]?.cause, 'write-failed');
    assert.match(problems[0]?.message ?? '', /is not a file this folder will write/);
    assert.equal(statSync(join(root, 'a.txt')).isFIFO(), true, 'the write-back emptied the leaf');
  } finally {
    await remove(root);
  }
});

test('a write-back queued in one session does not write into the next session folder', async () => {
  const first = await scratch('generation-first');
  const second = await scratch('generation-second');
  try {
    const wide = `${'x'.repeat(MAX_GRANT_FILE_BYTES - 32)}\n`;
    await put(first, 'a.txt', wide);
    await put(second, 'a.txt', 'folder two original\n');
    let sessionRef: Session | undefined;
    let fired = false;
    const factory = new StubFactory();
    const engineOne = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: ['a.txt'],
      documents: ['a.txt'],
      texts: new Map([['a.txt', `${'A'.repeat(MAX_GRANT_FILE_BYTES - 32)}\n`]]),
      // While the first write-back holds the room text it read, a second change queues
      // behind it and the session is left and a new one hosted over another folder.
      onText: (path, stub) => {
        if (!fired) {
          fired = true;
          stub.remote(path, 'room one newer\n');
          stub.emit({ type: 'documentChanged', path });
          void (async () => {
            await sessionRef?.leave();
            factory.hostResult = new StubEngine({
              role: 'host',
              invite: INVITE,
              roomId: 'room-2',
              listing: ['a.txt'],
              documents: ['a.txt'],
              texts: new Map([['a.txt', 'room two text\n']]),
            });
            await sessionRef?.host({ root: second, serverUrl: 'ws://room.example', displayName: 'agent' });
          })();
        }
      },
    });
    factory.hostResult = engineOne;
    const session = new Session({ engines: factory, documentWaitMs: 200 });
    sessionRef = session;
    await session.host({ root: first, serverUrl: 'ws://room.example', displayName: 'agent' });
    engineOne.emit({ type: 'documentChanged', path: 'a.txt' });
    await until(
      'the second session to be adopted',
      () => {
        try {
          return session.status().roomId;
        } catch {
          return '';
        }
      },
      (roomId) => roomId === 'room-2',
      3_000,
    );
    // Give any queued stale callback its chance to run.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(
      await readFile(join(second, 'a.txt'), 'utf8'),
      'folder two original\n',
      'a write-back from the first session wrote into the second folder',
    );
    assert.equal(await readFile(join(first, 'a.txt'), 'utf8'), wide, 'a write-back overtaken by the leave still wrote');
    await session.leave();
  } finally {
    await remove(first);
    await remove(second);
  }
});

test('a room change for a path the listing never named does not reach the folder', async () => {
  const root = await scratch('unlisted-write-back');
  try {
    await put(root, 'a.txt', 'one\n');
    const walked = await enumerateGrant(root);
    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      documents: ['a.txt', 'late.txt'],
      texts: new Map([
        ['a.txt', 'one\n'],
        ['late.txt', 'from the room\n'],
      ]),
    });
    const { session } = await hostOver(root, engine);
    await put(root, 'late.txt', 'folder late\n');
    engine.emit({ type: 'documentChanged', path: 'late.txt' });
    const problems = await until(
      'the unlisted write-back refusal to be recorded',
      () => session.status().problems,
      (rows) => rows.some((row) => row.path === 'late.txt'),
    );
    assert.equal(problems.find((row) => row.path === 'late.txt')?.cause, 'not-granted');
    assert.equal(await readFile(join(root, 'late.txt'), 'utf8'), 'folder late\n');
  } finally {
    await remove(root);
  }
});

test('a host write of a path the walk never listed is refused and publishes nothing', async () => {
  const root = await scratch('unlisted-host-write');
  try {
    await put(root, 'a.txt', 'one\n');
    const walked = await enumerateGrant(root);
    const engine = new StubEngine({
      role: 'host',
      invite: INVITE,
      listing: walked.paths,
      documents: ['a.txt'],
      texts: new Map([['a.txt', 'one\n']]),
    });
    const { session } = await hostOver(root, engine);
    await put(root, 'late.txt', 'late folder text\n');
    await assert.rejects(session.write('late.txt', 'written by the host tool\n'), refused('not-granted'));
    assert.equal(engine.texts.has('late.txt'), false, 'the unlisted file was seeded into the room');
    assert.equal(await readFile(join(root, 'late.txt'), 'utf8'), 'late folder text\n');
  } finally {
    await remove(root);
  }
});
