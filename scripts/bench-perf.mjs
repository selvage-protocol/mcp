// Manual bench (nothing in CI runs it): times Session.participants() resolving 120 aware
// peers' cursors in one 20,000-line document. Checks answers first, exits non-zero if wrong.

import assert from 'node:assert/strict';
import { Session } from '../src/session.ts';
import { renderHunk } from '../src/changes.ts';
import { validate } from '../src/schema.ts';
import { createSessionTools } from '../src/tools.ts';

const LINES = 20_000;
const PEERS = 120;
const PATH = 'doc.txt';
const WARMUP = 3;
const SAMPLES = 25;

const lines = Array.from({ length: LINES }, (_, at) => `line ${at} some reasonably ordinary source text here`);
const doc = `${lines.join('\n')}\n`;
const lastStart = doc.lastIndexOf('\n', doc.length - 2) + 1;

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

  on() {
    return () => undefined;
  }
}

const engine = new StubEngine();
const session = new Session({
  engines: {
    host: async () => engine,
    join: async () => engine,
  },
});

await session.join({ invite: 'ws://stub.invalid/session#bench', displayName: 'bench' });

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

for (let at = 0; at < WARMUP; at += 1) {
  session.participants();
}
const textCallsAtStart = engine.textCalls;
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
console.log(`engine.text(path) calls during the timed run: ${engine.textCalls - textCallsAtStart}`);

// ---------------------------------------------------------------------------
// The scenarios below measure the other paths whose cost grows with the same
// bounds (a 1 MiB document, a 100,000-path grant): a hunk render, one
// `edit_file` call, one `list_paths` answer, one ready `wait_for_change`
// entry check, one burst of notified document changes, and one schema
// validation of a 100,000-entry `paths` argument. Each asserts its answers
// first, for the same reason the scenario above does.

function report(name, description, samplesMs, unit = 'per call') {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  console.log(
    `${name}: ${description}, median ${median.toFixed(3)} ms ${unit} ` +
      `(min ${sorted[0].toFixed(3)} ms, max ${sorted[sorted.length - 1].toFixed(3)} ms, ${samplesMs.length} calls)`,
  );
}

function timeSync(work, samples, warmup = 3) {
  for (let at = 0; at < warmup; at += 1) work();
  const times = [];
  for (let at = 0; at < samples; at += 1) {
    const started = performance.now();
    work();
    times.push(performance.now() - started);
  }
  return times;
}

async function timeAsync(work, samples, warmup = 3) {
  for (let at = 0; at < warmup; at += 1) await work();
  const times = [];
  for (let at = 0; at < samples; at += 1) {
    const started = performance.now();
    await work();
    times.push(performance.now() - started);
  }
  return times;
}

/** A flexible stub engine for the scenarios below: texts and listing are settable, events fire. */
class BenchEngine {
  constructor({ role = 'guest', listing = [], texts = new Map() } = {}) {
    this.self = { peer_id: 'self', display_name: 'bench', role };
    this.role = role;
    this.listing = listing;
    this.texts = texts;
    this.listeners = new Set();
  }

  session() {
    return {
      roomId: 'room-bench',
      role: this.role,
      peer: this.self,
      peers: [],
      documents: [...this.texts.keys()],
      capabilities: [],
      keepalive: { ping_interval_ms: 15_000, awareness_renew_ms: 5_000, awareness_expire_ms: 15_000 },
    };
  }

  appliedRole() {
    return this.role;
  }

  grantedPaths() {
    return [...this.listing];
  }

  has(path) {
    return this.texts.has(path);
  }

  text(path) {
    return this.texts.get(path) ?? '';
  }

  setText(path, text) {
    this.texts.set(path, text);
  }

  presence() {
    return [];
  }

  resolveSelection(_path, selection) {
    return selection;
  }

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of [...this.listeners]) listener(event);
  }

  async open() {}

  async close() {}

  insert(path, index, text) {
    const current = this.text(path);
    this.texts.set(path, current.slice(0, index) + text + current.slice(index));
  }

  delete(path, index, length) {
    const current = this.text(path);
    this.texts.set(path, current.slice(0, index) + current.slice(index + length));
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

  setSelection() {}

  setAwareness() {}
}

async function benchJoinedSession(engine, { notifyChanges = false, sessionOptions = {} } = {}) {
  const session = new Session({
    engines: { host: async () => engine, join: async () => engine },
    grantWaitMs: 10,
    ...sessionOptions,
  });
  await session.join({ invite: 'ws://stub.invalid/session#bench', displayName: 'bench', notifyChanges });
  return session;
}

function toolHandler(session, name) {
  const tool = createSessionTools(session, {}).find((candidate) => candidate.name === name);
  assert.ok(tool !== undefined, `the bench session offers ${name}`);
  return tool.handler;
}

// renderHunk at the file bound: a one-line change at the end, at the start, and a whole-file
// replacement. The hunk printed is at most 30 lines either way, so the work measured is the
// scan and the region building behind it, not the printing.
{
  const changedEnd = `${doc.slice(0, -10)}changed!\n`;
  const atEnd = renderHunk(doc, changedEnd);
  assert.equal(atEnd.truncated, false, 'an end change fits the hunk bound');
  assert.equal(atEnd.lines.length, 5, 'three context lines and the replaced line either way');
  assert.ok(atEnd.lines[3]?.startsWith('- 20000 line 19999'), 'the removed last line is named');
  assert.ok(atEnd.lines[4]?.startsWith('+ 20000'), 'the inserted last line is named');

  const firstNewline = doc.indexOf('\n');
  const changedStart = `changed!\n${doc.slice(firstNewline + 1)}`;
  const atStart = renderHunk(doc, changedStart);
  assert.equal(atStart.truncated, false, 'a start change fits the hunk bound');
  assert.equal(atStart.lines.length, 5, 'the replaced first line and three following context lines');
  assert.ok(atStart.lines[0]?.startsWith('-    1 line 0'), 'the removed first line is named');
  assert.ok(atStart.lines[1]?.startsWith('+    1 changed!'), 'the inserted first line is named');
  assert.ok(atStart.lines[2]?.startsWith('     2 line 1'), 'context follows in the new numbering');

  const replacedAll = `${lines.map((line) => `x${line}`).join('\n')}\n`;
  const whole = renderHunk(doc, replacedAll);
  assert.equal(whole.truncated, true, 'a whole-file replacement is cut and says so');
  assert.equal(whole.lines.length, 30, 'the hunk stops at its line bound');
  assert.ok(whole.lines[0]?.startsWith('-    1 line 0'), 'the cut starts at the first removed line');

  report(
    'renderHunk-change-at-end',
    'one changed line at the end of a 20000-line document',
    timeSync(() => renderHunk(doc, changedEnd), SAMPLES),
  );
  report(
    'renderHunk-change-at-start',
    'one changed line at the start of a 20000-line document',
    timeSync(() => renderHunk(doc, changedStart), SAMPLES),
  );
  report(
    'renderHunk-whole-replace',
    'every line changed in a 20000-line document',
    timeSync(() => renderHunk(doc, replacedAll), SAMPLES),
  );
}

// edit_file end to end over the stub: a unique two-line replacement at the end of the document,
// which is the shape whose guard (a new_string writing two kept lines again) walks the whole
// kept document, and whose publish diffs the whole replica against the wanted text.
{
  // Nineteen thousand lines, so the wanted text stays under the 1 MiB a session carries.
  const editDoc = `${lines.slice(0, 19_000).join('\n')}\n`;
  const engine = new BenchEngine({ listing: [PATH], texts: new Map([[PATH, editDoc]]) });
  const session = await benchJoinedSession(engine);
  const editFile = toolHandler(session, 'edit_file');
  const oldLine = lines[18_999];
  const args = {
    path: PATH,
    old_string: oldLine,
    new_string: 'brand new first\nbrand new second',
  };

  const refused = await editFile({ ...args, new_string: `${lines[0]}\n${lines[1]}` });
  assert.equal(refused.isError, true, 'writing two kept lines again is refused');
  assert.match(refused.content[0].text, /writes .* again/, 'the refusal names the resent pair');
  assert.equal(engine.text(PATH), editDoc, 'a refusal changes nothing');

  const once = async () => {
    engine.setText(PATH, editDoc);
    return await editFile(args);
  };
  const answered = await once();
  assert.match(answered.content[0].text, /^edited doc\.txt: 1 replacement/, 'the edit is answered');
  assert.ok(engine.text(PATH).endsWith('brand new first\nbrand new second\n'), 'the edit lands');

  report(
    'editFile-two-line-replacement',
    'one unique two-line edit_file at the end of a 19000-line document',
    await timeAsync(once, 15),
  );
}

// list_paths at the grant bound: 100,000 paths answered with the first 100 in sorted order. The
// listing handed over is in reverse, so the answer cannot already be in order.
{
  const grantPaths = Array.from(
    { length: 100_000 },
    (_, at) => `dir-${String(at % 1000).padStart(4, '0')}/file-${String(at).padStart(6, '0')}.txt`,
  ).reverse();
  const engine = new BenchEngine({ listing: grantPaths });
  const session = await benchJoinedSession(engine);
  const listPaths = toolHandler(session, 'list_paths');

  const page = await listPaths({ limit: 100 });
  const pageLines = page.content[0].text.split('\n');
  assert.equal(pageLines[0], 'dir-0000/file-000000.txt', 'the first sorted path is answered first');
  assert.equal(pageLines.length, 101, 'one hundred paths and the truncation line');
  assert.match(pageLines[100], /truncated: showing 100 of the 100000/, 'the cut names both counts');

  const prefixed = await listPaths({ prefix: 'dir-0001/', limit: 2 });
  assert.equal(
    prefixed.content[0].text,
    'dir-0001/file-000001.txt\ndir-0001/file-001001.txt\n' +
      '(truncated: showing 2 of the 100 granted paths that match; raise "limit" to at most 1000, or narrow "prefix")',
    'a prefix narrows to its matches in order',
  );

  report(
    'listPaths-100k-grant',
    'first 100 of 100000 granted paths, sorted',
    await timeAsync(() => listPaths({ limit: 100 }), SAMPLES),
  );
}

// A ready wait's entry check at a working scale: a 20,000-path grant, fifty baselined documents
// at the file bound, one of them changed since the last wait. The wait answers at entry, so the
// time measured is the check itself, not a deadline.
{
  const docPaths = Array.from({ length: 50 }, (_, at) => `d${at}.txt`);
  const listing = [...docPaths, ...Array.from({ length: 19_950 }, (_, at) => `filler-${at}.txt`)];
  const engine = new BenchEngine({
    listing,
    texts: new Map(docPaths.map((path) => [path, doc])),
  });
  const session = await benchJoinedSession(engine);

  const primed = await session.waitForChange({ timeoutMs: 1_000 });
  assert.equal(primed.changes.length, 50, 'the priming wait reports every held document as appeared');

  const versions = [`${doc.slice(0, -10)}changed A!\n`, `${doc.slice(0, -10)}changed B!\n`];
  let flip = 0;
  const readyWait = async () => {
    flip += 1;
    engine.setText('d0.txt', versions[flip % 2]);
    engine.emit({ type: 'documentChanged', path: 'd0.txt' });
    const report = await session.waitForChange({ timeoutMs: 1_000 });
    assert.equal(report.changes.length, 1, 'the one changed document is the report');
    assert.equal(report.changes[0]?.path, 'd0.txt');
    return report;
  };
  await readyWait();

  report(
    'waitEntry-ready-check',
    'one changed document among fifty baselined at the file bound, in a 20000-path grant',
    await timeAsync(readyWait, SAMPLES),
  );
}

// A notified burst: sixty document changes fired back to back at one path, which the per-path
// half-second gate can announce at most once. The versions are built before the burst, outside
// the timed section.
{
  const notifyDoc = `${lines.slice(0, 19_000).join('\n')}\n`;
  const versions = Array.from({ length: 20 }, (_, at) => `${notifyDoc.slice(0, -12)}version ${at} end\n`);
  const burst = async () => {
    const activities = [];
    const engine = new BenchEngine({ listing: [PATH], texts: new Map([[PATH, notifyDoc]]) });
    const session = await benchJoinedSession(engine, {
      notifyChanges: true,
      sessionOptions: { notify: (activity) => activities.push(activity) },
    });
    // A write of the text already held moves the watermark without announcing, leaving the
    // per-path gate free for the burst's first change.
    await session.write(PATH, notifyDoc);
    activities.length = 0;
    const started = performance.now();
    for (let at = 0; at < 60; at += 1) {
      engine.setText(PATH, versions[at % versions.length]);
      engine.emit({ type: 'documentChanged', path: PATH });
    }
    const elapsed = performance.now() - started;
    assert.ok(activities.length >= 1, 'the burst announces at least the first change');
    assert.equal(activities[0]?.kind, 'document');
    return elapsed;
  };
  await burst();
  const times = [];
  for (let at = 0; at < 7; at += 1) times.push(await burst());
  report('notifyBurst-60-changes', 'sixty rapid notified changes to one 19000-line document', times, 'per burst');
}

// Validating the largest argument shape a tool takes: wait_for_change paths at the grant bound.
{
  const schema = {
    type: 'object',
    properties: { paths: { type: 'array', items: { type: 'string' } } },
    required: [],
    additionalProperties: false,
  };
  const args = { paths: Array.from({ length: 100_000 }, (_, at) => `p${at}.txt`) };
  assert.deepEqual(validate(args, schema), [], 'one hundred thousand string paths validate');

  const invalid = { paths: [...args.paths.slice(0, 99_999), 42] };
  assert.deepEqual(validate(invalid, schema), ['paths.99999: expected string, got an integer']);

  report(
    'validatePaths-100k',
    'one wait_for_change paths argument at the grant bound',
    timeSync(() => validate(args, schema), SAMPLES),
  );
}
