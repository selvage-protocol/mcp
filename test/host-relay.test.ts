/**
 * The relay this process runs for its own room, spoken to by raw WebSocket clients: minting,
 * joining, membership, rename, the byte-for-byte relay of a sealed frame, and the refusals a
 * connection that never seats itself meets. The engine's own behaviour is held by the session
 * tests against a stub; what is here is the wire this relay answers with.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { WebSocket } from 'ws';

import { startHostRelay } from '../src/host-relay.ts';
import { until } from './helpers/until.ts';
import { Session } from '../src/session.ts';
import { put, remove, scratch } from './helpers/scratch.ts';

interface Frame {
  readonly event?: string;
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  readonly params?: RecordFrameParams;
}

interface RecordFrameParams {
  readonly room_id?: string;
  readonly token?: string;
  readonly peer_id?: string;
  readonly display_name?: string;
  readonly peer?: { readonly peer_id: string; readonly display_name: string };
  readonly self?: { readonly peer_id: string; readonly display_name: string };
  readonly peers?: readonly { readonly peer_id: string; readonly display_name: string }[];
  readonly code?: string;
  readonly message?: string;
}

interface Seat {
  readonly socket: WebSocket;
  readonly frames: Frame[];
  readonly binary: Buffer[];
  closed: number | undefined;
}

function connect(url: string): Promise<Seat> {
  return new Promise((resolve, failed) => {
    const socket = new WebSocket(url);
    const seat: Seat = { socket, frames: [], binary: [], closed: undefined };
    socket.once('error', failed);
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        seat.binary.push(Buffer.from(data as Buffer));
        return;
      }
      seat.frames.push(JSON.parse(data.toString()) as Frame);
    });
    socket.on('close', (code: number) => {
      seat.closed = code;
    });
    socket.once('open', () => {
      resolve(seat);
    });
  });
}

function hello(seat: Seat, displayName: string): void {
  seat.socket.send(
    JSON.stringify({
      v: 'selvage/2',
      id: 1,
      method: 'session.hello',
      params: { display_name: displayName, awareness_client_id: 7 },
    }),
  );
}

async function awaitEvent(seat: Seat, name: string): Promise<Frame> {
  const frame = await until(
    name,
    () => seat.frames.find((one) => one.event === name),
    (one) => one !== undefined,
  );
  assert.ok(frame !== undefined, `${name} arrived`);
  return frame;
}

test('a host mints a room here, a guest joins it, and sealed frames pass through untouched', async () => {
  const relay = await startHostRelay({ advertiseHost: '127.0.0.1' });
  const seats: Seat[] = [];
  try {
    const host = await connect(`${relay.baseUrl}/session`);
    seats.push(host);
    hello(host, 'Ada');
    const created = await awaitEvent(host, 'room.created');
    const room = created.params?.room_id;
    const token = created.params?.token;
    assert.ok(room !== undefined && token !== undefined, 'the mint names its room and token');
    assert.equal(created.params?.self?.display_name, 'Ada');
    const hostId = created.params?.self?.peer_id;

    const guest = await connect(`${relay.baseUrl}/session?room=${room}&token=${token}`);
    seats.push(guest);
    hello(guest, 'Wen');
    const joined = await awaitEvent(guest, 'room.joined');
    assert.deepEqual(
      joined.params?.peers?.map((peer) => peer.display_name),
      ['Ada'],
      'the guest is handed the roster as it stands',
    );
    const welcomed = await awaitEvent(host, 'peer.joined');
    assert.equal(welcomed.params?.peer?.display_name, 'Wen');
    const guestId = welcomed.params?.peer?.peer_id;

    guest.socket.send(
      JSON.stringify({
        v: 'selvage/2',
        id: 2,
        method: 'session.rename',
        params: { display_name: 'Wen Two' },
      }),
    );
    const renamed = await until(
      'the rename answer',
      () => guest.frames.find((frame) => frame.id === 2),
      (frame) => frame !== undefined,
    );
    assert.deepEqual(renamed?.result, {});
    const heard = await awaitEvent(host, 'peer.renamed');
    assert.equal(heard.params?.peer_id, guestId);
    assert.equal(heard.params?.display_name, 'Wen Two');

    const sealed = Buffer.from([1, 2, 3, 250, 0, 9]);
    guest.socket.send(sealed, { binary: true });
    await until('the sealed frame at the host', () => host.binary.length, (count) => count === 1);
    assert.deepEqual(host.binary[0], sealed);
    assert.equal(guest.binary.length, 0, 'a relayed frame is never handed back to its sender');

    guest.socket.close();
    const left = await awaitEvent(host, 'peer.left');
    assert.equal(left.params?.peer_id, guestId);
    assert.equal(hostId !== undefined, true);
  } finally {
    for (const seat of seats) {
      seat.socket.terminate();
    }
    await relay.stop();
  }
});

test('a wrong token is refused by name, and a first frame that is no hello is refused too', async () => {
  const relay = await startHostRelay({ advertiseHost: '127.0.0.1' });
  const seats: Seat[] = [];
  try {
    const host = await connect(`${relay.baseUrl}/session`);
    seats.push(host);
    hello(host, 'Ada');
    const created = await awaitEvent(host, 'room.created');
    const room = created.params?.room_id;
    assert.ok(room !== undefined);

    const intruder = await connect(`${relay.baseUrl}/session?room=${room}&token=wrong`);
    seats.push(intruder);
    hello(intruder, 'Mallory');
    const refusedFrame = await awaitEvent(intruder, 'session.error');
    assert.equal(refusedFrame.params?.code, 'token_invalid');
    await until('the refusal close', () => intruder.closed, (code) => code === 4002);

    const early = await connect(`${relay.baseUrl}/session`);
    seats.push(early);
    early.socket.send(
      JSON.stringify({ v: 'selvage/2', id: 1, method: 'session.rename', params: { display_name: 'Early' } }),
    );
    const demanded = await awaitEvent(early, 'session.error');
    assert.equal(demanded.params?.code, 'hello_required');
    await until('the hello close', () => early.closed, (code) => code === 4000);
  } finally {
    for (const seat of seats) {
      seat.socket.terminate();
    }
    await relay.stop();
  }
});

test('the relay answers /meta in the wire shape a client reads it by', async () => {
  const relay = await startHostRelay({ advertiseHost: '127.0.0.1' });
  try {
    const base = relay.baseUrl.replace('ws://', 'http://');
    const response = await fetch(`${base}/meta`);
    assert.equal(response.status, 200);
    const meta = (await response.json()) as {
      wire_versions?: string[];
      capabilities?: string[];
      keepalive?: { room_grace_ms?: number };
    };
    assert.deepEqual(meta.wire_versions, ['selvage/2']);
    assert.ok((meta.capabilities ?? []).includes('awareness'));
    assert.equal(meta.keepalive?.room_grace_ms, 30_000);
    const missing = await fetch(`${base}/elsewhere`);
    assert.equal(missing.status, 404);
  } finally {
    await relay.stop();
  }
});

test('stopping the relay ends its listener', async () => {
  const relay = await startHostRelay({ advertiseHost: '127.0.0.1' });
  const url = `${relay.baseUrl}/session`;
  await relay.stop();
  await assert.rejects(connect(url), /ECONNREFUSED/);
});

test('a frame that is no envelope is refused before hello and answered after it, seated either way', async () => {
  const relay = await startHostRelay({ advertiseHost: '127.0.0.1' });
  const seats: Seat[] = [];
  try {
    const early = await connect(`${relay.baseUrl}/session`);
    seats.push(early);
    early.socket.send('null');
    const refusedFrame = await awaitEvent(early, 'session.error');
    assert.equal(refusedFrame.params?.code, 'bad_message');
    await until('the refusal close', () => early.closed, (code) => code === 4000);

    const host = await connect(`${relay.baseUrl}/session`);
    seats.push(host);
    hello(host, 'Ada');
    await awaitEvent(host, 'room.created');
    host.socket.send('null');
    const answered = await until(
      'the bad_message alert',
      () => host.frames.find((frame) => frame.event === 'session.error'),
      (frame) => frame !== undefined,
    );
    assert.equal(answered?.params?.code, 'bad_message');
    assert.equal(host.closed, undefined, 'a seated connection stays seated');
    host.socket.send(
      JSON.stringify({
        v: 'selvage/2',
        id: 9,
        method: 'session.rename',
        params: { display_name: 'Ada Two' },
      }),
    );
    const renamed = await until(
      'the rename answer',
      () => host.frames.find((frame) => frame.id === 9),
      (frame) => frame !== undefined,
    );
    assert.deepEqual(renamed?.result, {});
  } finally {
    for (const seat of seats) {
      seat.socket.terminate();
    }
    await relay.stop();
  }
});

test('names are seated trimmed, and a name carrying a control character is refused', async () => {
  const relay = await startHostRelay({ advertiseHost: '127.0.0.1' });
  const seats: Seat[] = [];
  try {
    const host = await connect(`${relay.baseUrl}/session`);
    seats.push(host);
    hello(host, '  Ada  ');
    const held = await awaitEvent(host, 'room.created');
    assert.equal(held.params?.self?.display_name, 'Ada');

    host.socket.send(
      JSON.stringify({
        v: 'selvage/2',
        id: 3,
        method: 'session.rename',
        params: { display_name: '  Wen Two  ' },
      }),
    );
    const heard = await until(
      'the trimmed rename',
      () => host.frames.find((frame) => frame.event === 'peer.renamed'),
      (frame) => frame !== undefined,
    );
    assert.equal(heard?.params?.display_name, 'Wen Two');

    const badly = await connect(`${relay.baseUrl}/session`);
    seats.push(badly);
    hello(badly, `Ad${String.fromCharCode(1)}a`);
    const refusedFrame = await awaitEvent(badly, 'session.error');
    assert.equal(refusedFrame.params?.code, 'bad_params');
    await until('the refusal close', () => badly.closed, (code) => code === 4000);
  } finally {
    for (const seat of seats) {
      seat.socket.terminate();
    }
    await relay.stop();
  }
});

test('an upgrade off the session endpoint is not answered', async () => {
  const relay = await startHostRelay({ advertiseHost: '127.0.0.1' });
  try {
    await assert.rejects(connect(`${relay.baseUrl}/elsewhere`), /404/);
  } finally {
    await relay.stop();
  }
});

test('two real sessions host and join through the relay this process runs', async () => {
  const root = await scratch('host-relay-real');
  const host = new Session();
  const guest = new Session();
  try {
    await put(root, 'a.txt', 'one\n');
    const hosted = await host.host({ root, displayName: 'Ada' });
    assert.match(hosted.inviteUrl, /^ws:\/\//);
    const joined = await guest.join({ invite: hosted.inviteUrl, displayName: 'Wen' });
    assert.ok(joined.paths.includes('a.txt'), 'the guest is handed the host listing');
    assert.equal((await guest.read('a.txt')).text, 'one\n');
    await guest.write('a.txt', 'two\n');
    const atHost = await until(
      'the guest write at the host',
      async () => (await host.read('a.txt')).text,
      (text) => text === 'two\n',
    );
    assert.equal(atHost, 'two\n');
  } finally {
    await guest.leave().catch(() => undefined);
    await host.leave().catch(() => undefined);
    await remove(root);
  }
});