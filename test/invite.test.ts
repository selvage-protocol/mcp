import assert from 'node:assert/strict';
import test from 'node:test';

import { encodeKey } from '../vendor/engine/index.ts';
import { pageLink } from '../src/invite.ts';
import { clientAcceptsPageLink } from './helpers/page-link.ts';

const KEYS = `#k=${encodeKey(new Uint8Array(32).fill(1))}&h=${encodeKey(new Uint8Array(32).fill(2))}`;

function wire(host: string, room = 'room-1', token = 'tok-1'): string {
  return `wss://${host}/session?room=${room}&token=${token}${KEYS}`;
}

test('pageLink rewrites a client invite to the page link, and hands back links that are not ones', () => {
  const page = pageLink(wire('room.example'));
  assert.equal(pageLink(page), page);
  assert.equal(pageLink('not a url'), 'not a url');
  assert.equal(pageLink('https://room.example/'), 'https://room.example/');
  assert.equal(pageLink('wss://room.example/session'), 'wss://room.example/session');

  const source = wire('room.example');
  assert.equal(pageLink(source), `https://room.example/?room=room-1&token=tok-1${KEYS}`);
  const read = clientAcceptsPageLink(pageLink(source));
  assert.ok(read !== undefined, `the browser client would refuse ${page}`);
  assert.equal(read.room, 'room-1');
  assert.equal(read.token, 'tok-1');
  assert.equal(read.invite.roomKey.length, 32);
  assert.equal(read.invite.hostKey.length, 32);
  assert.equal(new URL(page).pathname, '/');
  assert.ok(!new URL(page).pathname.endsWith('/session'));

  const prefixed = pageLink(wire('room.example/under'));
  assert.equal(prefixed, `https://room.example/under/?room=room-1&token=tok-1${KEYS}`);
  assert.ok(clientAcceptsPageLink(prefixed) !== undefined, prefixed);
  assert.ok(!new URL(prefixed).pathname.endsWith('/session'));

  const room = 'room%2B1%2F2';
  const encoded = pageLink(wire('room.example', room));
  assert.ok(encoded.includes(`room=${room}`), encoded);
  assert.ok(encoded.endsWith(KEYS), encoded);
  const decoded = clientAcceptsPageLink(encoded);
  assert.ok(decoded !== undefined, encoded);
  assert.equal(decoded.room, 'room+1/2');
  assert.equal(decoded.invite.roomKey.length, 32);

  const fragmentless = `wss://room.example/session?room=room-1&token=tok-1`;
  assert.equal(pageLink(fragmentless), 'https://room.example/?room=room-1&token=tok-1');
  assert.equal(clientAcceptsPageLink(pageLink(fragmentless)), undefined);
});

test('an invite carrying credentials is handed back unchanged', () => {
  const source = `wss://user:pass@room.example/session?room=room-1&token=tok-1${KEYS}`;
  assert.equal(pageLink(source), source);
});
