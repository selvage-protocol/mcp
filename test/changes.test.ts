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

/** A text's lines as the hunk format carries them: split, with the empty line a trailing newline leaves out. */
function blockLines(text: string): string[] {
  if (text === '') {
    return [];
  }
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') {
    parts.pop();
  }
  return parts;
}

test('a hunk reconstructs the after text, line numbers included', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['', ''],
    ['', 'x\n'],
    ['x\n', ''],
    ['\n', ''],
    ['\n', 'x\n'],
    ['\na\n', 'a\n'],
    ['a\nb\n', 'ab\n'],
    ['a\nb', 'ab'],
    ['ab', 'a\nb'],
    ['b\nba\nbb\nb', 'aaaabab'],
    ['one\ntwo\nthree\n', 'one\nTWO\nthree\n'],
    ['one\ntwo\nthree\n', 'one\nthree\n'],
    ['one\nthree\n', 'one\ntwo\nthree\n'],
    ['a\n\nz\n', 'a\nz\n'],
    ['\n\na\n', 'x\n\na\n'],
  ];
  for (const [before, after] of cases) {
    assertReconstruction(before, after);
  }
  // Generated pairs over short lines: small enough that no hunk is cut, so the whole
  // reconstruction must hold exactly, numbers and all.
  let seed = 98_765_431;
  const next = (): number => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return seed;
  };
  const words = ['', 'a', 'b', 'aa', 'ab', 'ba', 'x y'];
  const build = (): string => {
    const lines = Array.from({ length: next() % 5 }, () => words[next() % words.length] as string);
    const joined = lines.join('\n');
    return next() % 3 === 0 && joined !== '' ? `${joined}\n` : joined;
  };
  for (let round = 0; round < 4_000; round += 1) {
    const before = build();
    const after = build();
    assertReconstruction(before, after);
  }
});

function assertReconstruction(before: string, after: string): void {
  const hunk = renderHunk(before, after);
  const described = JSON.stringify({ before, after, hunk });
  assert.equal(hunk.refusal, undefined, described);
  assert.equal(hunk.truncated, false, `the generated case was cut, so it proves less: ${described}`);
  const beforeLines = blockLines(before);
  const afterLines = blockLines(after);
  if (before === after) {
    assert.deepEqual(hunk.lines, [], described);
    return;
  }
  // Splice the hunk onto the before lines: `-` drops its line, `+` inserts its line,
  // context keeps its line, and the unchanged head and tail the hunk does not mention
  // carry over. The result must be the after lines exactly. A context line's number is
  // a before number before the change and an after number after it.
  const spliced: string[] = [];
  let expectedBefore = 1;
  let delta = 0;
  let seenChange = false;
  let started = false;
  for (const line of hunk.lines) {
    const sign = line[0];
    const number = Number(line.slice(2, 7));
    const text = line.slice(7);
    if (!started && sign !== '+') {
      spliced.push(...beforeLines.slice(0, number - 1));
      expectedBefore = number;
    }
    started = true;
    if (sign === ' ') {
      const beforeNumber: number = seenChange ? number - delta : number;
      assert.equal(beforeLines[beforeNumber - 1], text, `context before: ${described}`);
      assert.equal(afterLines[number - (seenChange ? 0 : delta) - 1], text, `context after: ${described}`);
      spliced.push(text);
      expectedBefore = beforeNumber + 1;
    } else if (sign === '-') {
      seenChange = true;
      assert.equal(beforeLines[number - 1], text, `removed: ${described}`);
      expectedBefore = number + 1;
      delta -= 1;
    } else {
      assert.equal(sign, '+', described);
      seenChange = true;
      assert.equal(afterLines[number - 1], text, `inserted: ${described}`);
      spliced.push(text);
      delta += 1;
    }
  }
  spliced.push(...beforeLines.slice(expectedBefore - 1));
  // A blank line the before text ends with can land past the after text's last carried
  // line when the change ends at its trailing newline; the carried lines drop it.
  const normalized =
    after.endsWith('\n') && spliced.length === afterLines.length + 1 && spliced.at(-1) === ''
      ? spliced.slice(0, -1)
      : spliced;
  assert.deepEqual(normalized, afterLines, `the hunk does not splice to the after text: ${described}`);
}
test('a change at either end of a long document renders only its neighbourhood', () => {
  const lines = Array.from({ length: 20_000 }, (_, at) => `line ${at} text`);
  const before = `${lines.join('\n')}\n`;

  assert.deepEqual(renderHunk(before, before.replace('line 19999 text', 'changed last')), {
    lines: [
      '  19997 line 19996 text',
      '  19998 line 19997 text',
      '  19999 line 19998 text',
      '- 20000 line 19999 text',
      '+ 20000 changed last',
    ],
    truncated: false,
  });
  assert.deepEqual(renderHunk(before, before.replace('line 0 text', 'changed first')), {
    lines: [
      '-    1 line 0 text',
      '+    1 changed first',
      '     2 line 1 text',
      '     3 line 2 text',
      '     4 line 3 text',
    ],
    truncated: false,
  });
});

test('an astral change straddling the diff chunk boundary still widens to whole characters', () => {
  const head = 'x'.repeat(65_535);
  const hunk = renderHunk(`${head}😀tail\n`, `${head}😁tail\n`);
  assert.equal(hunk.refusal, undefined);
  assert.equal(hunk.truncated, true, 'the single long line is cut at the hunk line bound');
  assert.deepEqual(hunk.lines, [
    `-    1 ${'x'.repeat(200)}…`,
    `+    1 ${'x'.repeat(200)}…`,
  ]);
});
