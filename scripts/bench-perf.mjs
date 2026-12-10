/**
 * The hot path this bench measures (nothing in CI runs it, so rerun it by hand after
 * touching `participants()`): `Session.participants()` resolving every aware peer's
 * cursor to a line and column.
 *
 * Each call used to re-read the peer's document through `engine.text(path)` and count lines
 * from the start of the text twice per peer (anchor and head), so one `session_status` or
 * `list_participants` answer cost one full-document scan per cursor. The fix builds one line
 * index per distinct document per call and answers every offset from it by binary search.
 *
 * Scale, chosen from what the protocol allows: 120 aware peers (the engine caps no roster;
 * the seat palette only colours the first thirteen and repeats past them), every selection in
 * one shared 20,000-line document (about 1 MB, the grant's file bound), cursors on the last
 * line. Nothing here touches a socket: a stub engine in the shape `test/helpers/stub-engine.ts`
 * uses hands the real `Session` its roster, presence and text.
 *
 * Run it with `node scripts/bench-perf.mjs`. It checks the answers first and exits non-zero
 * if they are wrong, then times the calls and prints the median.
 */

import assert from 'node:assert/strict';
import { Session } from '../src/session.ts';

const LINES = 20_000;
const PEERS = 120;
const PATH = 'doc.txt';
const WARMUP = 3;
const SAMPLES = 25;

const lines = Array.from({ length: LINES }, (_, at) => `line ${at} some reasonably ordinary source text here`);
const doc = `${lines.join('\n')}\n`;
const lastStart = doc.lastIndexOf('\n', doc.length - 2) + 1;

/** The stub engine: only the members `Session.join` and `Session.participants` call. */
class StubEngine {
  constructor() {
    this.self = { peer_id: 'self', display_name: 'bench', role: 'guest' };
    this.peers = Array.from({ length: PEERS }, (_, at) => ({
      peer_id: `peer-${at}`,
      display_name: `peer ${at}`,
      role: 'guest',
      awareness_client_id: at + 1,
    }));
    this.presenceList = this.peers.map((peer, at) => ({
      peer,
      state: { path: PATH, selection: { anchor: lastStart + 5 + (at % 40), head: lastStart + 5 + (at % 40) } },
    }));
    this.textCalls = 0;
  }

  session() {
    return {
      roomId: 'room-bench',
      role: 'guest',
      peer: this.self,
      peers: [...this.peers],
      documents: [PATH],
      capabilities: [],
      keepalive: { ping_interval_ms: 15_000, awareness_renew_ms: 5_000, awareness_expire_ms: 15_000 },
    };
  }

  appliedRole() {
    return 'guest';
  }

  grantedPaths() {
    return [PATH];
  }

  presence() {
    return [...this.presenceList];
  }

  resolveSelection(path, selection) {
    return path === PATH ? selection : undefined;
  }

  text(path) {
    this.textCalls += 1;
    return path === PATH ? doc : '';
  }

  has(path) {
    return path === PATH;
  }

  on() {
    return () => undefined;
  }

  inviteUrl() {
    return undefined;
  }

  async disconnect() {}

  async closeRoom() {
    return false;
  }

  async rename() {}

  async grant() {}

  async open() {}

  async close() {}

  insert() {}

  delete() {}

  setSelection() {}

  setAwareness() {}
}

const engine = new StubEngine();
const session = new Session({
  engines: {
    host: async () => engine,
    join: async () => engine,
  },
});

await session.join({ invite: 'ws://stub.invalid/session#bench', displayName: 'bench' });

// The answers first: the roster, who is aware, and the line and column each cursor resolves to.
const rows = session.participants();
assert.equal(rows.length, PEERS + 1, 'one row per peer plus this seat');
assert.equal(rows[0].self, true, 'the first row is this connection');
const cursors = rows.filter((row) => row.cursor !== undefined);
assert.equal(cursors.length, PEERS, 'every remote peer published a cursor');
for (const at of [0, 1, PEERS - 1]) {
  const row = rows.find((candidate) => candidate.peerId === `peer-${at}`);
  assert.deepEqual(
    row.cursor,
    {
      path: PATH,
      anchor: { line: LINES, column: 5 + (at % 40) + 1 },
      head: { line: LINES, column: 5 + (at % 40) + 1 },
    },
    `peer-${at} resolves to the last line at its counted column`,
  );
}
assert.ok(rows.every((row) => row.peerId === 'self' || row.aware), 'every remote peer is aware');

// The timing: median over single calls, so a slow first call cannot hide in an average.
for (let at = 0; at < WARMUP; at += 1) {
  session.participants();
}
const samples = [];
for (let at = 0; at < SAMPLES; at += 1) {
  const started = performance.now();
  const answered = session.participants();
  samples.push(performance.now() - started);
  assert.equal(answered.length, PEERS + 1);
}
samples.sort((a, b) => a - b);
const medianMs = samples[Math.floor(samples.length / 2)];

console.log(
  `participants-cursors-shared-doc: ${PEERS} aware peers in one ${LINES}-line document, ` +
    `median ${medianMs.toFixed(3)} ms per participants() call ` +
    `(min ${samples[0].toFixed(3)} ms, max ${samples[samples.length - 1].toFixed(3)} ms, ${SAMPLES} calls)`,
);
console.log(`engine.text(path) calls during the run: ${engine.textCalls}`);
