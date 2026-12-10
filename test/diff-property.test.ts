/**
 * One property over the bridge `diff`: it refuses exactly the ill-formed UTF-16 pairs and
 * reconstructs every well-formed pair without splitting a surrogate pair. This generalizes the
 * fixed malformed cases in `session.test.ts` (d504125) over generated pairs, so a widening or
 * refusal that only shows on a shape nobody listed still fails here. Well-formedness is judged
 * on the finished string, because adjacent tokens can form a valid pair by accident.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { applyChange, diff } from '../vendor/bridge/index.ts';

/** How many pairs one run generates: enough for both sides, small enough for the suite. */
const CASES = 20_000;

/** A deterministic generator, so a failing pair is one the next run reaches again. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state;
  };
}

/** Whether `at` falls between the two halves of one astral character. */
function splitsPair(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) {
    return false;
  }
  const high = text.charCodeAt(at - 1);
  const low = text.charCodeAt(at);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

test('diff refuses exactly the ill-formed pairs and reconstructs every well-formed pair', () => {
  const alphabet = ['a', 'b', '\n', '😀', '𐀀', '\ud800', '\udfff'];
  const illFormed = (text: string): boolean => {
    for (let at = 0; at < text.length; at += 1) {
      const code = text.charCodeAt(at);
      if (code >= 0xd800 && code <= 0xdbff) {
        const nextCode = text.charCodeAt(at + 1);
        if (!(nextCode >= 0xdc00 && nextCode <= 0xdfff)) {
          return true;
        }
        at += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
  };
  const next = generator(20_261_022);
  let refused = 0;
  let accepted = 0;
  for (let round = 0; round < CASES; round += 1) {
    const build = (): string => {
      let out = '';
      const length = next() % 13;
      for (let at = 0; at < length; at += 1) {
        out += alphabet[next() % alphabet.length];
      }
      return out;
    };
    const from = build();
    const to = build();
    const described = JSON.stringify({ from, to });
    if (illFormed(from) || illFormed(to)) {
      refused += 1;
      assert.throws(
        () => diff(from, to),
        { name: 'RangeError', message: 'cannot diff text containing an unpaired UTF-16 surrogate' },
        `an ill-formed pair was diffed instead of refused: ${described}`,
      );
      continue;
    }
    accepted += 1;
    const change = diff(from, to);
    const withChange = JSON.stringify({ from, to, change });
    assert.ok(
      change.start >= 0 && change.end >= change.start && change.end <= from.length,
      `the range is not inside the text it changes: ${withChange}`,
    );
    assert.ok(
      !splitsPair(from, change.start) && !splitsPair(from, change.end),
      `the range falls between the halves of one character: ${withChange}`,
    );
    assert.equal(applyChange(from, change), to, `the change does not reproduce the second text: ${withChange}`);
    const first = change.text.charCodeAt(0);
    const last = change.text.charCodeAt(change.text.length - 1);
    assert.ok(
      !(first >= 0xdc00 && first <= 0xdfff) && !(last >= 0xd800 && last <= 0xdbff),
      `the inserted text begins or ends with half a character: ${withChange}`,
    );
  }
  assert.ok(refused > 0 && accepted > 0, `the corpus covered only one side: refused ${refused}, accepted ${accepted}`);
});
