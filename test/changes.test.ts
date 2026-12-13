import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_HUNK_LINES, positionIndex, renderHunk } from '../src/changes.ts';

test('a hunk cuts a large change and a long line, and never cuts between surrogate halves', () => {
  const before = Array.from({ length: 200 }, (_, at) => `line ${at}`).join('\n');
  const after = Array.from({ length: 200 }, (_, at) => `changed ${at}`).join('\n');
  const cut = renderHunk(before, after);
  assert.equal(cut.truncated, true);
  assert.equal(cut.lines.length, MAX_HUNK_LINES);

  const long = 'x'.repeat(1_000);
  const longHunk = renderHunk(`${long}\n`, `${long}y\n`);
  assert.equal(longHunk.truncated, true);
  assert.equal(longHunk.lines.length, 2);
  for (const line of longHunk.lines) {
    assert.ok(line.length < 300, `a hunk line was ${line.length} characters`);
  }

  const prefix = 'x'.repeat(199);
  const straddled = renderHunk(`${prefix}😀old\n`, `${prefix}😁new\n`);
  assert.equal(straddled.refusal, undefined);
  assert.equal(straddled.truncated, true);
  assert.deepEqual(straddled.lines, [`-    1 ${prefix}…`, `+    1 ${prefix}…`]);
  for (const line of straddled.lines) {
    for (const character of line) {
      const point = character.codePointAt(0) as number;
      assert.ok(point < 0xd800 || point > 0xdfff, 'a hunk contains an unpaired surrogate');
    }
  }
});

test('an offset counts into a one-based line and column, whichever text it was taken in', () => {
  const text = 'one\ntwo\nthree';
  const at = positionIndex(text);
  assert.deepEqual(at(0), { line: 1, column: 1 });
  assert.deepEqual(at(3), { line: 1, column: 4 });
  assert.deepEqual(at(4), { line: 2, column: 1 });
  assert.deepEqual(at(8), { line: 3, column: 1 });
  assert.deepEqual(at(text.length), { line: 3, column: 6 });
  assert.deepEqual(at(99), { line: 3, column: 6 });
});
