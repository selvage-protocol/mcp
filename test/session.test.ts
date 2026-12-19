import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { Session, SessionRefused } from '../src/session.ts';
import { StubEngine, StubFactory, peer, INVITE, refused } from './helpers/stub-engine.ts';
import { put, remove, scratch } from './helpers/scratch.ts';
import { until } from './helpers/until.ts';

test('a session with no room refuses every question and every act', async () => {
  const session = new Session({ engines: new StubFactory() });
  assert.equal(session.hasSession(), false);
  assert.throws(() => session.status(), refused('no-session'));
  assert.throws(() => session.grantedPaths(), refused('no-session'));
  assert.throws(() => session.participants(), refused('no-session'));
  assert.throws(() => session.inviteUrl(), refused('no-session'));
  await assert.rejects(session.read('a.txt'), refused('no-session'));
  await assert.rejects(session.write('a.txt', 'x'), refused('no-session'));
  await assert.rejects(session.edit('a.txt', { start: 0, end: 0, text: 'x' }), refused('no-session'));
  await assert.rejects(session.leave(), refused('no-session'));
  await assert.rejects(session.rename('someone'), refused('no-session'));
});

test('hosting hands the folder to the engine, reports the room and answers with the invite', async () => {
  const root = await scratch('host');
  try {
    await put(root, 'a.txt', 'one\n');
    await put(root, 'src/kept.txt', 'two\n');
    await put(root, 'ignored.txt', 'ignored by the folder\n');
    await put(root, '.gitignore', 'ignored.txt\n');
    await put(root, 'node_modules/dep/index.js', 'excluded by name\n');
    await put(root, '.git/config', 'excluded by name\n');
    await put(root, 'excluded.txt', 'excluded by the repository\n');
    await put(root, '.git/info/exclude', 'excluded.txt\n');

    const engine = new StubEngine({ role: 'host', invite: INVITE });
    const factory = new StubFactory(engine);
    const session = new Session({ engines: factory });
    const hosted = await session.host({
      root,
      serverUrl: 'http://room.example',
      displayName: 'agent',
    });

    assert.equal(hosted.roomId, 'room-1');
    assert.equal(hosted.role, 'host');
    assert.equal(hosted.inviteUrl, INVITE);
    assert.equal(
      hosted.pageUrl,
      `http://room.example/?room=room-1&token=tok-1#k=${'a'.repeat(43)}&h=${'b'.repeat(43)}`,
    );
    assert.deepEqual(hosted.paths, ['.gitignore', 'a.txt', 'src/kept.txt']);
    assert.equal(hosted.cut, undefined);
    assert.deepEqual(factory.hosted[0]?.listing.current(), ['.gitignore', 'a.txt', 'src/kept.txt']);
    assert.equal(factory.hosted[0]?.baseUrl, 'ws://room.example');
    assert.equal(session.status().live, true);
    engine.listing = hosted.paths;
    engine.emit({ type: 'grantChanged', paths: hosted.paths });
    assert.deepEqual(session.grantedPaths(), ['.gitignore', 'a.txt', 'src/kept.txt']);
  } finally {
    await remove(root);
  }
});

test('a relay that will not start refuses the host before any engine is handed the folder', async () => {
  const factory = new StubFactory();
  const session = new Session({
    engines: factory,
    startRelay: async () => {
      throw new Error('no port was free');
    },
  });
  await assert.rejects(
    session.host({ root: '.', displayName: 'agent' }),
    refused('host-failed'),
  );
  assert.equal(factory.hosted.length, 0);
  assert.equal(session.hasSession(), false);
});

test('a host the engine will not open stops the relay it started', async () => {
  const root = await scratch('host-relay-refused');
  try {
    await put(root, 'a.txt', 'one\n');
    const factory = new StubFactory();
    factory.hostError = new Error('the socket did not open');
    let stopped = false;
    const session = new Session({
      engines: factory,
      startRelay: async () => ({
        baseUrl: 'ws://relay.example',
        stop: async () => {
          stopped = true;
        },
      }),
    });
    await assert.rejects(
      session.host({ root, displayName: 'agent' }),
      refused('host-failed'),
    );
    assert.equal(stopped, true);
    assert.equal(session.hasSession(), false);
  } finally {
    await remove(root);
  }
});


test('a host the engine will not open is refused, without the address it was dialled at', async () => {
  const root = await scratch('host-refused');
  try {
    await put(root, 'a.txt', 'one\n');
    const address = 'ws://room.example';
    const factory = new StubFactory();
    factory.hostError = new Error(`the socket to ${address} did not open`);
    const session = new Session({ engines: factory });

    await assert.rejects(
      session.host({ root, serverUrl: address, displayName: 'agent' }),
      (error: unknown) => {
        assert.ok(error instanceof SessionRefused);
        assert.equal(error.code, 'host-failed');
        assert.equal(error.message, 'the socket to [address] did not open');
        return true;
      },
    );
    assert.equal(session.hasSession(), false, 'a host that never came up holds nothing');

    await assert.rejects(
      session.host({ root: '.', serverUrl: 'not a url', displayName: 'agent' }),
      refused('not-a-server'),
    );
    assert.equal(session.hasSession(), false);
    await assert.rejects(
      session.host({ root, serverUrl: INVITE, displayName: 'agent' }),
      (error: unknown) => {
        assert.ok(error instanceof SessionRefused);
        assert.equal(error.code, 'not-a-server');
        assert.doesNotMatch(error.message, /#k=/);
        assert.doesNotMatch(error.message, /a{43}/);
        assert.match(error.message, /\[address\]/);
        return true;
      },
    );
  } finally {
    await remove(root);
  }
});

test('a second host or join is refused, naming the live session, and leaving frees the process', async () => {
  const root = await scratch('busy');
  try {
    await put(root, 'a.txt', 'one\n');
    const factory = new StubFactory(new StubEngine({ role: 'host', invite: INVITE }));
    const session = new Session({ engines: factory });
    await session.host({ root, serverUrl: 'ws://room.example', displayName: 'agent' });

    await assert.rejects(
      session.host({ root, serverUrl: 'ws://room.example', displayName: 'agent' }),
      (error: unknown) => {
        assert.ok(error instanceof SessionRefused);
        assert.equal(error.code, 'busy');
        assert.match(error.message, /room-1/);
        return true;
      },
    );
    await assert.rejects(
      session.join({ invite: INVITE, displayName: 'agent' }),
      refused('busy'),
    );
    assert.equal(factory.hosted.length, 1);
    assert.equal(factory.joined.length, 0);

    await session.leave();
    assert.equal(session.hasSession(), false);
    assert.throws(() => session.status(), refused('no-session'));
    assert.deepEqual(factory.hostResult?.calls.slice(-2), ['closeRoom', 'disconnect']);
    assert.equal(factory.hostResult?.connected, false);

    factory.joinResult = new StubEngine({ roomId: 'room-2', listing: ['a.txt'] });
    const joined = await session.join({ invite: INVITE, displayName: 'agent' });
    assert.equal(joined.roomId, 'room-2');
  } finally {
    await remove(root);
  }
});

test('two hosts asked for at once open one room, and the second is refused', async () => {
  const root = await scratch('busy-at-once');
  try {
    await put(root, 'a.txt', 'one\n');
    const factory = new StubFactory(new StubEngine({ role: 'host', invite: INVITE }));
    const session = new Session({ engines: factory });

    const first = session.host({ root, serverUrl: 'ws://room.example', displayName: 'agent' });
    const second = session.host({ root, serverUrl: 'ws://room.example', displayName: 'agent' });

    await first;
    await assert.rejects(second, refused('busy'));
    assert.equal(factory.hosted.length, 1, 'one room, not two');
  } finally {
    await remove(root);
  }
});

test('joining hands the engine the whole link and reports the room, the role and the grant', async () => {
  const engine = new StubEngine({
    roomId: 'room-9',
    role: 'guest',
    listing: ['a.txt', 'src/b.txt'],
    documents: ['a.txt'],
  });
  const factory = new StubFactory(engine);
  const session = new Session({ engines: factory });
  const joined = await session.join({ invite: `  ${INVITE}  `, displayName: 'agent' });

  assert.equal(factory.joined[0]?.invite, INVITE);
  assert.equal(factory.joined[0]?.displayName, 'agent');
  assert.equal(joined.roomId, 'room-9');
  assert.equal(joined.role, 'guest');
  assert.deepEqual(joined.paths, ['a.txt', 'src/b.txt']);
  assert.equal(joined.pathCount, 2);
  assert.equal(session.inviteUrl(), undefined);
  assert.equal(session.status().documents.length, 1);
});

test('a refusal read back from an invite carries no fragment', async () => {
  const factory = new StubFactory();
  factory.joinError = new Error(`could not dial ${INVITE}: the room is gone`);
  const session = new Session({ engines: factory });

  await assert.rejects(
    session.join({ invite: INVITE, displayName: 'agent' }),
    (error: unknown) => {
      assert.ok(error instanceof SessionRefused);
      assert.equal(error.code, 'join-failed');
      assert.doesNotMatch(error.message, /#k=/);
      assert.doesNotMatch(error.message, /a{43}/);
      assert.match(error.message, /\[invite\]/);
      return true;
    },
  );
  assert.equal(session.hasSession(), false);
});

test('a join asked for with nothing to dial reads back as the failure it was', async () => {
  const factory = new StubFactory();
  factory.joinError = new Error('nothing to dial');
  const session = new Session({ engines: factory });

  await assert.rejects(
    session.join({ invite: '   ', displayName: 'agent' }),
    (error: unknown) => {
      assert.ok(error instanceof SessionRefused);
      assert.equal(error.code, 'join-failed');
      assert.equal(error.message, 'nothing to dial');
      return true;
    },
  );
  assert.equal(session.hasSession(), false);
});

test('participants carry the room\'s names and roles, and awareness only where it was published', async () => {
  const ada = peer('p-ada', 'ada', 'host', 7);
  const engine = new StubEngine({
    self: peer('p-self', 'agent', 'guest'),
    peers: [ada],
    presence: [{ clientId: 7, peer: ada, state: { path: 'a.txt' } }],
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });

  assert.deepEqual(session.participants(), [
    { peerId: 'p-self', displayName: 'agent', role: 'guest', aware: false, self: true },
    { peerId: 'p-ada', displayName: 'ada', role: 'host', aware: true, self: false, path: 'a.txt' },
  ]);
  assert.deepEqual(engine.calls.filter((call) => call.startsWith('setSelection')), []);
  assert.deepEqual(engine.calls.filter((call) => call.startsWith('setAwareness')), []);
});

test('a listing that never arrived is recorded, not answered as an empty room', async () => {
  const engine = new StubEngine({ role: 'guest' });
  const session = new Session({ engines: new StubFactory(engine), grantWaitMs: 20 });

  const joined = await session.join({ invite: INVITE, displayName: 'agent' });
  assert.deepEqual(joined.paths, []);
  assert.equal(joined.pathCount, 0);

  const problems = session.status().problems;
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.equal(problems[0]?.cause, 'timed-out');
  assert.match(problems[0]?.message ?? '', /20 ms/);
  engine.listing = ['a.txt'];
  const listed = new Session({ engines: new StubFactory(new StubEngine({ listing: ['a.txt'] })) });
  await listed.join({ invite: INVITE, displayName: 'agent' });
  assert.deepEqual(listed.status().problems, []);
});

test('an edit is published as the replica\'s difference, and the hold is given up', async () => {
  const engine = new StubEngine({
    listing: ['a.txt'],
    documents: ['a.txt'],
    texts: new Map([['a.txt', 'one two\n']]),
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });

  const outcome = await session.edit('a.txt', { start: 0, end: 3, text: '1' });

  assert.equal(engine.text('a.txt'), '1 two\n');
  assert.equal(outcome.path, 'a.txt');
  assert.equal(outcome.length, 6);
  assert.equal(outcome.disk, 'none');
  assert.deepEqual(
    engine.calls.filter((call) => /^(insert|delete) /.test(call)),
    ['delete a.txt 0 3', 'insert a.txt 0 "1"'],
  );
  assert.deepEqual(
    engine.calls.filter((call) => /^(open|close) /.test(call)),
    ['open a.txt', 'close a.txt'],
  );
});

test('two edits of one path are not interleaved: the second opens after the first has closed', async () => {
  const engine = new StubEngine({
    listing: ['a.txt'],
    documents: ['a.txt'],
    texts: new Map([['a.txt', 'one two\n']]),
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });

  const first = session.edit('a.txt', { start: 0, end: 3, text: 'ONE' });
  const second = session.edit('a.txt', { start: 4, end: 7, text: 'TWO' });
  const outcomes = await Promise.all([first, second]);

  assert.deepEqual(
    engine.calls.filter((call) => /^(open|close) /.test(call)),
    ['open a.txt', 'close a.txt', 'open a.txt', 'close a.txt'],
  );
  assert.equal(engine.text('a.txt'), 'ONE TWO\n');
  assert.deepEqual(outcomes.map((outcome) => outcome.length), [8, 8]);
});

test('a write replaces the text through the same local-change path', async () => {
  const engine = new StubEngine({
    listing: ['a.txt'],
    texts: new Map([['a.txt', 'old\n']]),
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });

  const outcome = await session.write('a.txt', 'new\r\ntext\r\n');

  assert.equal(engine.text('a.txt'), 'new\ntext\n');
  assert.equal(outcome.length, 9);
});

test('a viewer\'s edit is refused before the document is even opened', async () => {
  const engine = new StubEngine({
    role: 'viewer',
    listing: ['a.txt'],
    documents: ['a.txt'],
    texts: new Map([['a.txt', 'one\n']]),
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });

  await assert.rejects(session.edit('a.txt', { start: 0, end: 0, text: 'x' }), refused('read-only'));
  assert.deepEqual(engine.calls.filter((call) => call.startsWith('open')), []);
});

for (const input of ['to-high', 'to-low', 'from-high', 'from-low', 'split-pair']) {
  test(`a malformed ${input} edit refuses without changing the engine, disk, or watermark`, async () => {
    const root = await scratch('surrogate-edit');
    const original = 'before😀\n';
    const engine = new StubEngine({
      role: 'host', invite: INVITE, listing: ['a.txt'], documents: ['a.txt'],
      texts: new Map([['a.txt', original]]),
    });
    const session = new Session({ engines: new StubFactory(engine) });
    try {
      await put(root, 'a.txt', original);
      await session.host({ root, serverUrl: 'ws://room.example', displayName: 'agent' });
      await session.waitForChange({ timeoutMs: 100 });
      const malformed = input.endsWith('low') ? 'bad\udfff\n' : 'bad\ud800\n';
      const replica = input.startsWith('from') || input.startsWith('equal') ? malformed : original;
      engine.remote('a.txt', replica);
      const calls = engine.calls.length;
      const editing = input === 'split-pair'
        ? session.edit('a.txt', { start: 6, end: 7, text: '' })
        : session.write('a.txt', input.startsWith('from') ? 'valid😀\n' : malformed);
      await assert.rejects(editing, (error: unknown) => {
        assert.ok(error instanceof SessionRefused);
        assert.equal(error.code, 'bad-change');
        assert.equal(error.message, 'cannot diff text containing an unpaired UTF-16 surrogate');
        return true;
      });
      assert.equal(engine.text('a.txt'), replica);
      assert.deepEqual(engine.calls.slice(calls), ['open a.txt', 'close a.txt']);
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), original);
      engine.remote('a.txt', 'recovered😁\n');
      engine.emit({ type: 'documentsChanged', documents: ['a.txt'] });
      const report = await session.waitForChange({ timeoutMs: 100 });
      assert.deepEqual(report.changes[0]?.hunk, ['-    1 before😀', '+    1 recovered😁']);
      const repaired = await session.write('a.txt', 'valid😀\n');
      assert.equal(repaired.disk, 'written');
      assert.equal(engine.text('a.txt'), 'valid😀\n');
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'valid😀\n');
      assert.equal((await session.waitForChange({ timeoutMs: 1 })).timedOut, true);
    } finally {
      if (session.hasSession()) {
        await session.leave();
      }
      await remove(root);
    }
  });
}

test('an edit of a path the grant would never name is refused', async () => {
  const engine = new StubEngine({ listing: ['.git/config'] });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });

  await assert.rejects(session.write('.git/config', 'x'), refused('not-granted'));
  await assert.rejects(session.write('../outside.txt', 'x'), refused('not-granted'));
});

test('a write over the bytes a session carries is refused before anything is opened', async () => {
  const engine = new StubEngine({ listing: ['a.txt'] });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });

  await assert.rejects(session.write('a.txt', 'x'.repeat(1024 * 1024 + 1)), refused('too-large'));
  assert.deepEqual(engine.calls.filter((call) => call.startsWith('open')), []);
});

test('a read takes a hold, answers with the room\'s text and gives the hold up', async () => {
  const engine = new StubEngine({
    listing: ['a.txt'],
    onOpen: (path, stub) => {
      stub.remote(path, 'hello\n');
      stub.emit({ type: 'documentChanged', path });
    },
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });

  const read = await session.read('a.txt');
  assert.deepEqual(read, { path: 'a.txt', text: 'hello\n' });
  assert.deepEqual(
    engine.calls.filter((call) => /^(open|close) /.test(call)),
    ['open a.txt', 'close a.txt'],
  );
});

test('a read of a path outside the room\'s listing is refused, and nothing is opened', async () => {
  const engine = new StubEngine({ listing: ['a.txt'] });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });

  await assert.rejects(session.read('b.txt'), refused('not-granted'));
  await assert.rejects(session.read('/etc/passwd'), refused('not-granted'));
  await assert.rejects(session.read('../a.txt'), refused('not-granted'));
  assert.deepEqual(engine.calls.filter((call) => call.startsWith('open')), []);
});
test('a write or edit of a path outside the room\'s listing is refused before anything is opened', async () => {
  const engine = new StubEngine({ listing: ['a.txt'] });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });

  await assert.rejects(session.write('b.txt', 'x'), refused('not-granted'));
  await assert.rejects(session.edit('b.txt', { start: 0, end: 0, text: 'x' }), refused('not-granted'));
  assert.deepEqual(engine.calls.filter((call) => call.startsWith('open')), []);
});

test('a read the room never answers ends at its deadline, saying what it saw', async () => {
  const engine = new StubEngine({ listing: ['a.txt'] });
  const session = new Session({
    engines: new StubFactory(engine),
    documentWaitMs: 50,
  });
  await session.join({ invite: INVITE, displayName: 'agent' });

  await assert.rejects(
    session.read('a.txt'),
    (error: unknown) => {
      assert.ok(error instanceof SessionRefused);
      assert.equal(error.code, 'timed-out');
      assert.match(error.message, /50 ms/);
      return true;
    },
  );
  assert.equal(engine.calls.includes('close a.txt'), true);
});

test('a read waits for the room to commit this seat before it times the document out', async () => {
  const engine = new StubEngine({
    listing: ['a.txt'],
    documents: ['a.txt'],
    committed: false,
    keepalive: { ping_interval_ms: 100, awareness_renew_ms: 200, awareness_expire_ms: 400 },
    onOpen: (path, stub) => {
      setTimeout(() => {
        stub.committed = true;
        stub.remote(path, 'from the room\n');
        stub.emit({ type: 'documentChanged', path });
      }, 120);
    },
  });
  const session = new Session({ engines: new StubFactory(engine), documentWaitMs: 50 });
  await session.join({ invite: INVITE, displayName: 'agent' });

  const read = await session.read('a.txt');
  assert.deepEqual(read, { path: 'a.txt', text: 'from the room\n' });
  assert.deepEqual(
    engine.calls.filter((call) => /^(open|close) /.test(call)),
    ['open a.txt', 'close a.txt'],
  );
});

test('a seat the room never commits gives up on the room\'s clock, not the document\'s', async () => {
  const engine = new StubEngine({
    listing: ['a.txt'],
    documents: ['a.txt'],
    committed: false,
    keepalive: { ping_interval_ms: 100, awareness_renew_ms: 200, awareness_expire_ms: 400 },
  });
  const session = new Session({ engines: new StubFactory(engine), documentWaitMs: 20 });
  await session.join({ invite: INVITE, displayName: 'agent' });

  await assert.rejects(
    session.read('a.txt'),
    (error: unknown) => {
      assert.ok(error instanceof SessionRefused);
      assert.equal(error.code, 'timed-out');
      assert.match(error.message, /1200 ms/);
      assert.match(error.message, /awareness_renew_ms/);
      return true;
    },
  );
  assert.equal(engine.calls.includes('close a.txt'), true);
});

test('the room\'s own events are what the session reports about itself', async () => {
  const engine = new StubEngine({ listing: ['a.txt'] });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });
  assert.equal(session.status().live, true);

  engine.emit({ type: 'reconnecting' });
  assert.equal(session.status().live, false);
  engine.emit({ type: 'peersChanged', peers: [] });
  assert.equal(session.status().live, true);
  engine.emit({ type: 'roomGone', reason: 'the host left' });
  assert.equal(session.status().live, false);
  engine.emit({ type: 'peersChanged', peers: [] });
  engine.emit({ type: 'documentsChanged', documents: [] });
  engine.emit({ type: 'documentChanged', path: 'a.txt' });
  engine.emit({ type: 'presenceChanged', presence: [] });
  engine.emit({ type: 'hostAttached', peer: peer('p1', 'dana', 'host') });
  assert.equal(session.status().live, false, 'a later event revived a gone room');

  await session.rename('somebody else');
  assert.equal(engine.calls.includes('rename somebody else'), true);
});

test('a read with the cursor on publishes a caret at the start of the file', async () => {
  const engine = new StubEngine({
    listing: ['a.txt'],
    documents: ['a.txt'],
    texts: new Map([['a.txt', 'hello\n']]),
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent', publishCursor: true });

  await session.read('a.txt');

  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith('setSelection')),
    ['setSelection a.txt 0..0'],
  );
});

test('an edit with the cursor on publishes the end of the range it changed', async () => {
  const engine = new StubEngine({
    listing: ['a.txt'],
    documents: ['a.txt'],
    texts: new Map([['a.txt', 'one two\n']]),
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent', publishCursor: true });

  await session.edit('a.txt', { start: 0, end: 3, text: '1' });

  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith('setSelection')),
    ['setSelection a.txt 1..1'],
  );
});

test('a published cursor is renewed on the room\'s clock and stops when the session ends', async () => {
  const engine = new StubEngine({
    listing: ['a.txt'],
    documents: ['a.txt'],
    texts: new Map([['a.txt', 'hello\n']]),
    keepalive: { ping_interval_ms: 1_000, awareness_renew_ms: 25, awareness_expire_ms: 50 },
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent', publishCursor: true });
  await session.read('a.txt');

  const published = (): number =>
    engine.calls.filter((call) => call === 'setSelection a.txt 0..0').length;
  assert.equal(published(), 1, 'the read published once');
  await until('the cursor to be renewed more than once', published, (count) => count >= 3, 2_000);

  await session.leave();
  const atLeave = published();
  assert.equal(engine.calls.includes('setAwareness null'), true, 'leaving left the caret behind');
  await new Promise((settle) => setTimeout(settle, 175));
  assert.equal(published(), atLeave, 'the renewal outlived the session');
});

test('with the cursor off a read and an edit publish nothing at all', async () => {
  const engine = new StubEngine({
    listing: ['a.txt'],
    documents: ['a.txt'],
    texts: new Map([['a.txt', 'one two\n']]),
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });
  await session.read('a.txt');
  await session.edit('a.txt', { start: 0, end: 3, text: '1' });
  await session.leave();

  assert.deepEqual(
    engine.calls.filter(
      (call) => call.startsWith('setSelection') || call.startsWith('setAwareness'),
    ),
    [],
  );
});

test('an edit from a seat no state has committed waits for the role, and a viewer resolution publishes nothing', async () => {
  const engine = new StubEngine({
    role: 'viewer',
    committed: false,
    listing: ['a.txt'],
    documents: ['a.txt'],
    texts: new Map([['a.txt', 'one\n']]),
    keepalive: { ping_interval_ms: 15_000, awareness_renew_ms: 30, awareness_expire_ms: 15_000 },
  });
  const session = new Session({ engines: new StubFactory(engine) });
  await session.join({ invite: INVITE, displayName: 'agent' });
  const editing = session.edit('a.txt', { start: 0, end: 3, text: 'ONE' });
  setTimeout(() => {
    engine.committed = true;
  }, 60);
  await assert.rejects(editing, refused('read-only'));
  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith('insert') || call.startsWith('delete')),
    [],
    'a speculative edit was published before the seat was committed',
  );
  assert.equal(engine.text('a.txt'), 'one\n');
});

test('a failed join that quotes only the fragment still carries no key', async () => {
  const factory = new StubFactory();
  const fragment = INVITE.slice(INVITE.indexOf('#'));
  factory.joinError = new Error(`dial failed at ${fragment}`);
  const session = new Session({ engines: factory });
  let message = '';
  try {
    await session.join({ invite: INVITE, displayName: 'agent' });
  } catch (error: unknown) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert.ok(message !== '', 'the join should have failed');
  assert.ok(!message.includes('#k='), message);
  assert.ok(!message.includes('a'.repeat(43)), message);
});

test('a fault inside adoption leaves no session held and no relay running', async () => {
  const root = await scratch('adopt-fault');
  try {
    await put(root, 'a.txt', 'one\n');
    let stops = 0;
    const engine = new StubEngine({ role: 'host', invite: INVITE, listing: ['a.txt'] });
    engine.session = () => {
      throw new Error('the relay is not seated');
    };
    const session = new Session({
      engines: new StubFactory(engine),
      startRelay: async () => ({
        baseUrl: 'ws://relay.example',
        stop: async () => {
          stops += 1;
        },
      }),
    });
    await assert.rejects(session.host({ root, displayName: 'agent' }), refused('host-failed'));
    assert.equal(session.hasSession(), false, 'a failed host left a session adopted');
    assert.equal(stops, 1, 'the relay the failed host started was left running');
  } finally {
    await remove(root);
  }
});

