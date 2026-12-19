import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { STEP_MS, Tool, roomIdOf, inviteOf } from '../helpers/mcp-tool.ts';
import { put, scratch } from '../helpers/scratch.ts';
import { RealSelvaged } from '../helpers/selvaged.ts';
import { until } from '../helpers/until.ts';

test('two MCP servers converge on one room through a real selvaged', { timeout: STEP_MS * 2 }, async (t) => {
  const selvaged = await RealSelvaged.start();
  t.after(async () => {
    await selvaged.stop();
  });

  const hostFolder = await scratch('e2e-host');
  const guestFolder = await scratch('e2e-guest');
  const before = 'ada types here\n';
  await put(hostFolder, 'a.txt', before);
  await put(hostFolder, 'b.txt', 'the host holds this\n');

  const host = await Tool.start(t, 'host', {
    cwd: hostFolder,
    env: { ...process.env, SELVAGE_SERVER_URL: selvaged.wsBase, SELVAGE_DISPLAY_NAME: 'ada' },
  });
  const guest = await Tool.start(t, 'guest', {
    cwd: guestFolder,
    env: { ...process.env, SELVAGE_DISPLAY_NAME: 'grace' },
  });

  const hosted = await host.call('session_host', { folder: hostFolder });
  const room = roomIdOf(hosted);
  const invite = inviteOf(hosted);
  assert.ok(invite.includes('#'), `the invite carries no fragment: ${invite}`);

  const joined = await guest.call('session_join', { invite });
  assert.match(joined, /^joined room \S+ as guest,/, `the guest is not a guest: ${joined}`);
  assert.ok(joined.includes(room), `the guest joined another room: ${joined}`);

  await until(
    'the host to see the guest',
    () => host.raw('session_status'),
    (text) => /^participants: 2$/m.test(text),
    STEP_MS,
  );

  await guest.call('edit_file', { path: 'a.txt', old_string: 'ada', new_string: 'grace' });
  const after = 'grace types here\n';
  const seen = await until(
    "the guest's edit to reach the host",
    () => host.raw('read_file', { path: 'a.txt' }),
    (text) => text === after,
    STEP_MS,
  );
  assert.equal(seen, after);
  const onDisk = await until(
    "the host's own folder to follow the room",
    () => readFile(join(hostFolder, 'a.txt'), 'utf8'),
    (text) => text === after,
    STEP_MS,
  );
  assert.equal(onDisk, after);

  const published = 'the host published this\n';
  await host.call('write_file', { path: 'b.txt', content: published });
  const read = await until(
    "the host's write to reach the guest",
    () => guest.raw('read_file', { path: 'b.txt' }),
    (text) => text === published,
    STEP_MS,
  );
  assert.equal(read, published);

  await guest.call('write_file', { path: 'a.txt', content: '' });
  const emptied = await until(
    "the host's folder to follow the room to empty",
    () => readFile(join(hostFolder, 'a.txt'), 'utf8'),
    (text) => text === '',
    STEP_MS,
  );
  assert.equal(emptied, '');
  assert.equal(await host.call('read_file', { path: 'a.txt' }), '', 'the room does not hold it empty');

  assert.deepEqual(await readdir(guestFolder), [], 'the guest wrote to its own disk');
  const listing = await guest.call('list_paths');
  assert.match(listing, /^a\.txt$/m);
  assert.match(listing, /^b\.txt$/m);
});

test('a guest\'s read and the host\'s own read of one path leave it once', { timeout: STEP_MS * 2 }, async (t) => {
  const selvaged = await RealSelvaged.start();
  t.after(async () => {
    await selvaged.stop();
  });

  const hostFolder = await scratch('e2e-ask-host');
  const guestFolder = await scratch('e2e-ask-guest');
  const otherFolder = await scratch('e2e-ask-other');
  const body = 'FizzBuzz, with one branch\nsecond line here\n';
  const paths = ['one.txt', 'two.txt', 'three.txt'];
  for (const path of paths) {
    await put(hostFolder, path, body);
  }

  const host = await Tool.start(t, 'host', {
    cwd: hostFolder,
    env: { ...process.env, SELVAGE_SERVER_URL: selvaged.wsBase, SELVAGE_DISPLAY_NAME: 'ada' },
  });
  const guest = await Tool.start(t, 'guest', {
    cwd: guestFolder,
    env: { ...process.env, SELVAGE_DISPLAY_NAME: 'grace' },
  });
  const other = await Tool.start(t, 'other', {
    cwd: otherFolder,
    env: { ...process.env, SELVAGE_DISPLAY_NAME: 'heidi' },
  });

  const hosted = await host.call('session_host', { folder: hostFolder });
  const room = roomIdOf(hosted);
  const invite = inviteOf(hosted);
  for (const seat of [guest, other]) {
    const joined = await seat.call('session_join', { invite });
    assert.ok(joined.includes(room), `a seat joined another room: ${joined}`);
  }
  await until(
    'the host to see three seats',
    () => host.raw('session_status'),
    (text) => /^participants: 3$/m.test(text),
    STEP_MS,
  );

  await guest.call('read_file', { path: 'one.txt' });
  assert.equal(await host.call('read_file', { path: 'one.txt' }), body, 'the host read something else');

  assert.equal(await host.call('read_file', { path: 'two.txt' }), body, 'the host read something else');
  assert.equal(await guest.call('read_file', { path: 'two.txt' }), body, 'the guest read something else');

  const both = await Promise.all([
    host.call('read_file', { path: 'three.txt' }),
    guest.call('read_file', { path: 'three.txt' }),
  ]);
  for (const text of both) {
    assert.equal(text, body, 'a concurrent read answered with something else');
  }

  for (const path of paths) {
    const inRoom = await other.call('read_file', { path });
    assert.equal(inRoom, body, `the room holds ${path} as something other than the file text`);
    assert.equal(
      inRoom.split(body).length - 1,
      1,
      `the room holds ${path} ${inRoom.split(body).length - 1} times`,
    );
    const onDisk = await readFile(join(hostFolder, path), 'utf8');
    assert.equal(onDisk, body, `the host's folder holds ${path} as something else`);
  }
});

test('a guest that joins after the host seeded a path is answered from the room', { timeout: STEP_MS * 4 }, async (t) => {
  const selvaged = await RealSelvaged.start();
  t.after(async () => {
    await selvaged.stop();
  });

  const hostFolder = await scratch('e2e-joiner-host');
  const body = 'FizzBuzz, with one branch\nsecond line here\n';
  await put(hostFolder, 'one.txt', body);

  const host = await Tool.start(t, 'host', {
    cwd: hostFolder,
    env: { ...process.env, SELVAGE_SERVER_URL: selvaged.wsBase, SELVAGE_DISPLAY_NAME: 'ada' },
  });
  const first = await Tool.start(t, 'first', {
    cwd: await scratch('e2e-joiner-first'),
    env: { ...process.env, SELVAGE_DISPLAY_NAME: 'grace' },
  });
  const second = await Tool.start(t, 'second', {
    cwd: await scratch('e2e-joiner-second'),
    env: { ...process.env, SELVAGE_DISPLAY_NAME: 'heidi' },
  });

  const hosted = await host.call('session_host', { folder: hostFolder });
  const invite = inviteOf(hosted);
  const joined = await first.call('session_join', { invite });
  assert.match(joined, /^joined room /, `the first guest did not join: ${joined}`);
  await until(
    'the host to see two seats',
    () => host.raw('session_status'),
    (text) => /^participants: 2$/m.test(text),
    STEP_MS,
  );

  assert.equal(await host.call('read_file', { path: 'one.txt' }), body, 'the host read something else');
  assert.equal(await first.call('read_file', { path: 'one.txt' }), body, 'the first guest read something else');

  const secondJoined = await second.call('session_join', { invite });
  assert.match(secondJoined, /^joined room /, `the second guest did not join: ${secondJoined}`);
  await until(
    'the host to see three seats',
    () => host.raw('session_status'),
    (text) => /^participants: 3$/m.test(text),
    STEP_MS,
  );

  const answer = await second.call('read_file', { path: 'one.txt' }, STEP_MS * 2);
  assert.equal(answer, body, 'the second joiner was not answered from the room');

  const inRoom = await host.call('read_file', { path: 'one.txt' });
  assert.equal(inRoom.split(body).length - 1, 1, `the room holds the text ${inRoom.split(body).length - 1} times`);
  assert.equal(await readFile(join(hostFolder, 'one.txt'), 'utf8'), body, "the host's folder holds something else");
});

test('a guest write or edit of an unlisted path is refused at once', { timeout: STEP_MS * 2 }, async (t) => {
  const selvaged = await RealSelvaged.start();
  t.after(async () => {
    await selvaged.stop();
  });

  const hostFolder = await scratch('e2e-unlisted-host');
  const guestFolder = await scratch('e2e-unlisted-guest');
  await put(hostFolder, 'a.txt', 'ada types here\n');

  const host = await Tool.start(t, 'host', {
    cwd: hostFolder,
    env: { ...process.env, SELVAGE_SERVER_URL: selvaged.wsBase, SELVAGE_DISPLAY_NAME: 'ada' },
  });
  const guest = await Tool.start(t, 'guest', {
    cwd: guestFolder,
    env: { ...process.env, SELVAGE_DISPLAY_NAME: 'grace' },
  });

  const hosted = await host.call('session_host', { folder: hostFolder });
  const joined = await guest.call('session_join', { invite: inviteOf(hosted) });
  assert.ok(joined.includes(roomIdOf(hosted)), `the guest joined another room: ${joined}`);

  const started = Date.now();
  const wrote = await guest.raw('write_file', { path: 'new.txt', content: 'unlisted\n' }, 5_000);
  assert.match(wrote, /^refused: the room granted no such path:/, wrote);
  const edited = await guest.raw(
    'edit_file', { path: 'new.txt', old_string: 'a', new_string: 'b' }, 5_000,
  );
  assert.match(edited, /^refused: the room granted no such path:/, edited);
  assert.ok(Date.now() - started < 3_000, `the refusals took ${Date.now() - started} ms`);
});
