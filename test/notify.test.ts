import assert from 'node:assert/strict';
import test from 'node:test';

import { ActivityChannel } from '../src/notify.ts';
import { Session } from '../src/session.ts';
import type { Activity } from '../src/session.ts';
import type { JsonRpcNotification } from '../src/jsonrpc.ts';
import { StubEngine, StubFactory, peer, INVITE } from './helpers/stub-engine.ts';

function stub(text = 'one\ntwo\nthree\n'): StubEngine {
  return new StubEngine({
    listing: ['a.txt'],
    documents: ['a.txt'],
    texts: new Map([['a.txt', text]]),
  });
}

async function announcing(engine: StubEngine, activities: Activity[]): Promise<Session> {
  const session = new Session({
    engines: new StubFactory(engine),
    notify: (activity) => activities.push(activity),
  });
  await session.join({ invite: INVITE, displayName: 'agent', notifyChanges: true });
  return session;
}

function fromRoom(engine: StubEngine, path: string, text: string): void {
  engine.remote(path, text);
  engine.emit({ type: 'documentChanged', path });
}

test('the channel frames one activity as one notifications/message with structured data', () => {
  const channel = new ActivityChannel();
  const sent: JsonRpcNotification[] = [];
  channel.attach((message) => sent.push(message));

  channel.deliver({
    kind: 'document',
    path: 'a.txt',
    length: 4,
    hunk: ['-    1 one', '+    1 ONE'],
    truncated: false,
    appeared: false,
  });

  assert.deepEqual(sent, [
    {
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: {
        level: 'info',
        logger: 'selvage',
        data: {
          selvage: 'document',
          path: 'a.txt',
          length: 4,
          appeared: false,
          truncated: false,
          hunk: ['-    1 one', '+    1 ONE'],
        },
      },
    },
  ]);

  const peers: Activity = { kind: 'peers', joined: ['dana'], left: [] };
  channel.setLevel('warning');
  channel.deliver(peers);
  assert.equal(sent.length, 1, 'a warning floor silences an info message');
  channel.setLevel('info');
  channel.deliver(peers);
  assert.equal(sent.length, 2, 'the level the message is at passes its own floor');
  channel.setLevel('debug');
  channel.deliver(peers);
  assert.equal(sent.length, 3);
});



test('a room change is announced as a bounded delta, and announcing it does not consume it', async () => {
  const engine = stub();
  const activities: Activity[] = [];
  const session = await announcing(engine, activities);
  await session.edit('a.txt', { start: 0, end: 3, text: 'ONE' });

  fromRoom(engine, 'a.txt', 'ONE\nTWO\nthree\n');

  assert.equal(activities.length, 1);
  const announced = activities[0];
  assert.equal(announced?.kind, 'document');
  if (announced?.kind !== 'document') {
    assert.fail('the announcement was not a document change');
  }
  assert.equal(announced.path, 'a.txt');
  assert.equal(announced.length, 'ONE\nTWO\nthree\n'.length);
  assert.equal(announced.appeared, false);
  assert.deepEqual(announced.hunk, ['     1 ONE', '-    2 two', '+    2 TWO', '     3 three']);

  const report = await session.waitForChange({ timeoutMs: 30 });
  assert.equal(report.changes.length, 1);
  assert.deepEqual(report.changes[0]?.hunk, announced.hunk);

  const arriving = new StubEngine({ listing: ['a.txt'], documents: [], texts: new Map() });
  const arrivalActivities: Activity[] = [];
  await announcing(arriving, arrivalActivities);
  fromRoom(arriving, 'a.txt', 'new\n');
  assert.equal(arrivalActivities.length, 1);
  const arrival = arrivalActivities[0];
  assert.equal(arrival?.kind, 'document');
  assert.equal(arrival?.kind === 'document' ? arrival.appeared : undefined, true);
  assert.deepEqual(arrival?.kind === 'document' ? arrival.hunk : undefined, []);
});

test('peers joining and leaving are announced by name, bounded to a handful', async () => {
  const engine = stub();
  const activities: Activity[] = [];
  await announcing(engine, activities);

  engine.peers = [peer('p1', 'dana', 'guest')];
  engine.emit({ type: 'peersChanged', peers: [...engine.peers] });
  engine.peers = [];
  engine.emit({ type: 'peersChanged', peers: [...engine.peers] });

  assert.deepEqual(activities, [
    { kind: 'peers', joined: ['dana'], left: [] },
    { kind: 'peers', joined: [], left: ['dana'] },
  ]);
});

test('one path cannot storm the client: a burst is one message per window', async () => {
  const engine = stub();
  const activities: Activity[] = [];
  const session = await announcing(engine, activities);
  await session.edit('a.txt', { start: 0, end: 3, text: 'ONE' });

  for (let at = 0; at < 5; at += 1) {
    fromRoom(engine, 'a.txt', `ONE\nchange ${at}\n`);
  }
  assert.equal(activities.length, 1, JSON.stringify(activities));

  const paths = Array.from({ length: 40 }, (_, at) => `p${String(at).padStart(2, '0')}.txt`);
  const stormEngine = new StubEngine({ listing: paths, documents: [], texts: new Map() });
  const stormActivities: Activity[] = [];
  await announcing(stormEngine, stormActivities);
  for (const path of paths) {
    fromRoom(stormEngine, path, 'first\n');
  }
  assert.ok(stormActivities.length <= 20, `a window let ${stormActivities.length} through`);
  assert.ok(stormActivities.length > 0);
});

test('malformed notifications keep both baselines and the rate window for valid recovery', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const engine = stub('before😀\n');
  const activities: Activity[] = [];
  const session = await announcing(engine, activities);
  await session.waitForChange({ timeoutMs: 100 });
  fromRoom(engine, 'a.txt', 'announced😁\n');
  assert.equal(activities.length, 1);
  now += 501;
  for (const malformed of ['bad\ud800\n', 'bad\udfff\n', 'bad\udfff\n']) {
    assert.doesNotThrow(() => fromRoom(engine, 'a.txt', malformed));
    assert.equal(activities.length, 1, 'malformed content was not announced');
    assert.equal(engine.text('a.txt'), malformed, 'refusal did not normalize the replica');
  }
  assert.equal(session.status().problems.at(-1)?.cause, 'bad-change');
  await assert.rejects(session.waitForChange({ timeoutMs: 100 }), { name: 'SessionRefused', code: 'bad-change' });
  fromRoom(engine, 'a.txt', 'recovered😀\n');
  assert.equal(activities.length, 2, 'refusal did not consume the notification rate window');
  const recovered = activities[1];
  assert.equal(recovered?.kind, 'document');
  assert.deepEqual(recovered?.kind === 'document' ? recovered.hunk : undefined, [
    '-    1 announced😁', '+    1 recovered😀',
  ]);
  const report = await session.waitForChange({ timeoutMs: 100 });
  assert.deepEqual(report.changes[0]?.hunk, ['-    1 before😀', '+    1 recovered😀']);
});


test('a change the rate gate drops is announced when the window opens, with the dropped delta in it', async () => {
  const engine = stub();
  const activities: Activity[] = [];
  const session = await announcing(engine, activities);
  await session.edit('a.txt', { start: 0, end: 3, text: 'ONE' });
  fromRoom(engine, 'a.txt', 'ONE\nTWO\nthree\n');
  fromRoom(engine, 'a.txt', 'ONE\nTWO\nTHREE\n');
  assert.equal(activities.length, 1, 'the burst itself is still one announcement');
  // The trailing announcement lands when the per-path window opens.
  for (let at = 0; at < 40 && activities.length < 2; at += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(activities.length, 2, 'the dropped change was never announced');
  const trailing = activities[1];
  assert.ok(trailing?.kind === 'document');
  assert.deepEqual(trailing?.kind === 'document' ? trailing.hunk : undefined, [
    '     1 ONE',
    '     2 TWO',
    '-    3 three',
    '+    3 THREE',
  ]);
});

test('roster announcements share the room window: a flapping roster cannot storm the client', async () => {
  const engine = stub();
  const activities: Activity[] = [];
  await announcing(engine, activities);
  for (let at = 0; at < 30; at += 1) {
    engine.peers = [peer(`p${String(at)}`, `guest${String(at)}`, 'guest')];
    engine.emit({ type: 'peersChanged', peers: [...engine.peers] });
    engine.peers = [];
    engine.emit({ type: 'peersChanged', peers: [] });
  }
  assert.ok(activities.length > 0, 'no roster announcement got through at all');
  assert.ok(activities.length <= 20, `${activities.length} roster announcements in one window`);
  assert.ok(activities.every((activity) => activity.kind === 'peers'));
});

test('a document that disappears and returns is announced as an arrival again', async () => {
  const engine = stub();
  const activities: Activity[] = [];
  await announcing(engine, activities);
  fromRoom(engine, 'a.txt', 'ONE\ntwo\nthree\n');
  assert.equal(activities.length, 1);
  engine.texts.delete('a.txt');
  engine.emit({ type: 'documentChanged', path: 'a.txt' });
  await new Promise((resolve) => setTimeout(resolve, 550));
  fromRoom(engine, 'a.txt', 'back\n');
  assert.equal(activities.length, 2);
  const arrived = activities[1];
  assert.ok(arrived?.kind === 'document');
  assert.equal(arrived?.kind === 'document' ? arrived.appeared : undefined, true);
  assert.deepEqual(arrived?.kind === 'document' ? arrived.hunk : undefined, []);
});
