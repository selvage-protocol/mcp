import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { STEP_MS, Tool, roomIdOf, inviteOf } from '../helpers/mcp-tool.ts';
import { put, scratch } from '../helpers/scratch.ts';
import { RealSelvaged } from '../helpers/selvaged.ts';
import { until } from '../helpers/until.ts';

const WAIT_MS = 20_000;

test('one seat waits and another edits: the wait returns the hunk, not its deadline', { timeout: WAIT_MS * 3 }, async (t) => {
  const selvaged = await RealSelvaged.start();
  t.after(async () => {
    await selvaged.stop();
  });

  const hostFolder = await scratch('e2e-live-host');
  const guestFolder = await scratch('e2e-live-guest');
  const before = 'ada types here\n';
  await put(hostFolder, 'a.txt', before);

  const host = await Tool.start(t, 'host', {
    cwd: hostFolder,
    env: { ...process.env, SELVAGE_SERVER_URL: selvaged.wsBase, SELVAGE_DISPLAY_NAME: 'ada', SELVAGE_PUBLISH_CURSOR: '1' },
  });
  const guest = await Tool.start(t, 'guest', {
    cwd: guestFolder,
    env: { ...process.env, SELVAGE_DISPLAY_NAME: 'grace', SELVAGE_PUBLISH_CURSOR: '1' },
  });

  const hosted = await host.call('session_host', { folder: hostFolder });
  const room = roomIdOf(hosted);
  const joined = await guest.call('session_join', { invite: inviteOf(hosted) });
  assert.ok(joined.includes(room), `the guest joined another room: ${joined}`);
  await until(
    'the host to see the guest',
    () => host.raw('session_status'),
    (text) => /^participants: 2$/m.test(text),
    STEP_MS,
  );

  const started = Date.now();
  const waitId = host.send('wait_for_change', { paths: ['a.txt'], timeout_ms: WAIT_MS });

  const status = await host.call('session_status', {}, 5_000);
  assert.match(status, /^participants: 2$/m, status);
  assert.equal(await host.call('list_paths', { prefix: 'a.txt' }, 5_000), 'a.txt');

  await guest.call('edit_file', { path: 'a.txt', old_string: 'ada', new_string: 'grace' });
  const report = await host.answered(waitId, 'wait_for_change', WAIT_MS * 2);
  const elapsed = Date.now() - started;
  assert.ok(!report.startsWith('no change within'), `the wait timed out instead of returning a change: ${report}`);
  assert.match(report, /^a\.txt: changed \(\d+ characters now\)$/m, report);
  assert.match(report, /^- +1 ada types here$/m, report);
  assert.match(report, /^\+ +1 grace types here$/m, report);
  assert.ok(
    elapsed < WAIT_MS / 2,
    `the wait returned at ${elapsed} ms, which is too close to its ${WAIT_MS} ms deadline to prove it was woken`,
  );

  const onDisk = await until(
    "the host's own folder to follow the room",
    () => readFile(join(hostFolder, 'a.txt'), 'utf8'),
    (text) => text === 'grace types here\n',
    STEP_MS,
  );
  assert.equal(onDisk, 'grace types here\n');

  await host.call('edit_file', { path: 'a.txt', old_string: 'grace', new_string: 'ada' });
  const quiet = await host.raw('wait_for_change', { paths: ['a.txt'], timeout_ms: 400 }, 5_000);
  assert.match(quiet, /^no change within 400 ms/, quiet);

  assert.equal(await guest.call('read_file', { path: 'a.txt' }), 'ada types here\n');
  assert.equal(await readFile(join(hostFolder, 'a.txt'), 'utf8'), 'ada types here\n');
});

test('a host leaving ends a guest wait and marks the guest not live', { timeout: WAIT_MS * 2 }, async (t) => {
  const selvaged = await RealSelvaged.start();
  t.after(async () => {
    await selvaged.stop();
  });

  const hostFolder = await scratch('e2e-leave-host');
  const guestFolder = await scratch('e2e-leave-guest');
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
  await until(
    'the host to see the guest',
    () => host.raw('session_status'),
    (text) => /^participants: 2$/m.test(text),
    STEP_MS,
  );

  const started = Date.now();
  const waitId = guest.send('wait_for_change', { paths: ['a.txt'], timeout_ms: WAIT_MS });
  const before = await guest.call('session_status', {}, 5_000);
  assert.match(before, /^live: yes$/m, before);

  const left = await host.call('session_leave', {});
  assert.match(left, /left the room/);
  const report = await guest.answered(waitId, 'wait_for_change', WAIT_MS * 2);
  assert.match(report, /^no change before the room stopped being live:/, report);
  assert.ok(!report.includes('no change within'), `the wait timed out instead of ending: ${report}`);
  assert.ok(
    Date.now() - started < WAIT_MS / 2,
    `the wait ended at ${Date.now() - started} ms, too close to its ${WAIT_MS} ms deadline to prove it was woken`,
  );

  const after = await guest.raw('session_status');
  assert.match(after, /^live: no\b/m, after);
  assert.match(after, /^participants: 1$/m, after);
});

