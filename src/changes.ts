import type { TextChange } from '../vendor/bridge/index.ts';
import { hasLoneSurrogate } from '../vendor/bridge/editing.ts';

const HUNK_CONTEXT_LINES = 3;
export const MAX_HUNK_LINES = 30;
const MAX_HUNK_LINE_CHARS = 200;

interface Hunk { readonly lines: readonly string[]; readonly truncated: boolean; readonly refusal?: string; }

const DIFF_CHUNK_CHARS = 65536;

function splitsPair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const high = text.charCodeAt(offset - 1);
  const low = text.charCodeAt(offset);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

function commonPrefixLength(a: string, b: string, limit: number): number {
  let start = 0;
  while (start < limit) {
    const end = Math.min(start + DIFF_CHUNK_CHARS, limit);
    if (a.slice(start, end) === b.slice(start, end)) {
      start = end;
      continue;
    }
    let low = start;
    let high = end;
    while (low < high) {
      const middle = (low + high + 1) >>> 1;
      if (a.slice(start, middle) === b.slice(start, middle)) low = middle;
      else high = middle - 1;
    }
    return low;
  }
  return start;
}

function commonSuffixLength(a: string, b: string, limit: number): number {
  let length = 0;
  while (length < limit) {
    const chunk = Math.min(DIFF_CHUNK_CHARS, limit - length);
    if (
      a.slice(a.length - length - chunk, a.length - length) ===
      b.slice(b.length - length - chunk, b.length - length)
    ) {
      length += chunk;
      continue;
    }
    let low = length;
    let high = length + chunk;
    while (low < high) {
      const middle = (low + high + 1) >>> 1;
      if (a.slice(a.length - middle, a.length) === b.slice(b.length - middle, b.length)) low = middle;
      else high = middle - 1;
    }
    return low;
  }
  return length;
}

function smallestReplacement(from: string, to: string): TextChange {
  if (from === to) return { start: 0, end: 0, text: '' };
  const shortest = Math.min(from.length, to.length);
  let start = commonPrefixLength(from, to, shortest);
  const suffix = commonSuffixLength(from, to, shortest - start);
  let endFrom = from.length - suffix;
  let endTo = to.length - suffix;
  if (splitsPair(from, start) || splitsPair(to, start)) start -= 1;
  if (splitsPair(from, endFrom) || splitsPair(to, endTo)) {
    endFrom += 1;
    endTo += 1;
  }
  return { start, end: endFrom, text: to.slice(start, endTo) };
}

// The bridge diff's answers (common prefix/suffix, surrogate-pair widening, lone-surrogate
// refusal) with chunked native compares instead of a code-unit-at-a-time scan. Adapter-side
// because vendor/ is a synced copy.
export function fastDiff(from: string, to: string): TextChange {
  if (hasLoneSurrogate(from) || hasLoneSurrogate(to)) {
    throw new RangeError('cannot diff text containing an unpaired UTF-16 surrogate');
  }
  return smallestReplacement(from, to);
}

const NEWLINE_RUN = /\n/g;

function countNewlinesBefore(text: string, offset: number): number {
  if (offset <= 0) return 0;
  const found = text.slice(0, offset).match(NEWLINE_RUN);
  return found === null ? 0 : found.length;
}

function lineCountOf(text: string): number {
  if (text === '') return 0;
  return countNewlinesBefore(text, text.length) + (text.endsWith('\n') ? 0 : 1);
}

function takeLines(text: string, count: number): string[] {
  const out: string[] = [];
  let at = 0;
  while (out.length < count) {
    const end = text.indexOf('\n', at);
    if (end === -1) {
      out.push(text.slice(at));
      break;
    }
    out.push(text.slice(at, end));
    at = end + 1;
  }
  return out;
}

function lineStartsOf(text: string): number[] {
  const starts: number[] = [0];
  let at = text.indexOf('\n');
  while (at !== -1) {
    starts.push(at + 1);
    at = text.indexOf('\n', at + 1);
  }
  return starts;
}

function lineAt(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >>> 1;
    if ((starts[middle] ?? 0) <= offset) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}


function lineStart(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, text.length));
  // Offset 0 is its own line start: searching from -1 would clamp to 0 and report a
  // newline there as the boundary before it.
  return clamped === 0 ? 0 : text.lastIndexOf('\n', clamped - 1) + 1;
}

function lineEnd(text: string, offset: number): number {
  const at = text.indexOf('\n', Math.max(0, offset));
  return at === -1 ? text.length : at + 1;
}


export function renderHunk(before: string, after: string): Hunk {
  if (hasLoneSurrogate(before) || hasLoneSurrogate(after)) {
    return { lines: [], truncated: false, refusal: 'cannot report text containing an unpaired UTF-16 surrogate' };
  }
  const change = smallestReplacement(before, after);
  if (change.start === change.end && change.text === '') return { lines: [], truncated: false };

  const atBoundary = change.start > 0 && before[change.start - 1] === '\n';
  const from = change.end > change.start || !atBoundary ? lineStart(before, change.start) : change.start;
  // Deleting the newline between two lines merges them after: extend through the line
  // the after side runs into. Mirror: a boundary insertion with no newline of its own
  // joins the following line.
  const mergedLine =
    change.end > change.start &&
    before[change.end - 1] === '\n' &&
    change.start + change.text.length > 0 &&
    after[change.start + change.text.length - 1] !== '\n';
  const boundaryJoin =
    change.end === change.start &&
    atBoundary &&
    change.text !== '' &&
    !change.text.endsWith('\n') &&
    change.start < before.length;
  const to = change.end > change.start
      ? mergedLine
        ? lineEnd(before, change.end)
        : lineEnd(before, change.end - 1)
      : atBoundary
        ? boundaryJoin
          ? lineEnd(before, change.start)
          : from
        : lineEnd(before, change.start);
  const removedText = before.slice(from, to);
  const insertedText = before.slice(from, change.start) + change.text + before.slice(change.end, to);
  // Counts first: the region can hold the whole document, and the hunk prints at most
  // MAX_HUNK_LINES of it, so only that many lines are materialized below.
  const removedCount = lineCountOf(removedText);
  const insertedCount = lineCountOf(insertedText);
  const firstChanged = countNewlinesBefore(before, from);
  const lastChanged = removedCount === 0 ? firstChanged - 1 : firstChanged + removedCount - 1;
  const delta = insertedCount - removedCount;

  let cut = false;
  const clamp = (text: string): string => {
    if (text.length <= MAX_HUNK_LINE_CHARS) return text;
    cut = true;
    let end = MAX_HUNK_LINE_CHARS;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    return `${text.slice(0, end)}…`;
  };
  const out: string[] = [];

  const contextBefore: { line: number; text: string }[] = [];
  {
    let start = lineStart(before, from);
    let index = firstChanged;
    while (contextBefore.length < HUNK_CONTEXT_LINES && start > 0) {
      const end = start - 1;
      const prevStart = end === 0 ? 0 : before.lastIndexOf('\n', end - 1) + 1;
      index -= 1;
      contextBefore.push({ line: index + 1, text: before.slice(prevStart, end) });
      start = prevStart;
    }
    contextBefore.reverse();
  }
  for (const line of contextBefore) out.push(hunkLine(' ', line.line, clamp(line.text)));

  const removedShown = takeLines(removedText, Math.min(removedCount, Math.max(0, MAX_HUNK_LINES - out.length)));
  for (const [at, text] of removedShown.entries()) out.push(hunkLine('-', firstChanged + 1 + at, clamp(text)));
  const insertedShown = takeLines(insertedText, Math.min(insertedCount, Math.max(0, MAX_HUNK_LINES - out.length)));
  for (const [at, text] of insertedShown.entries()) out.push(hunkLine('+', firstChanged + 1 + at, clamp(text)));

  const contextAfter: { line: number; text: string }[] = [];
  {
    // The empty line a trailing newline leaves in the after text is not a line to show: it is
    // the after-side line at the newline count, when the after text ends with one. Three
    // candidate lines are considered, shown or skipped, as the starts-based walk did.
    const afterLastIndex = after.endsWith('\n') ? countNewlinesBefore(after, after.length) : -1;
    let at = to;
    let index = lastChanged + 1;
    for (let considered = 0; considered < HUNK_CONTEXT_LINES && at < before.length; considered += 1) {
      const end = before.indexOf('\n', at);
      if (index + delta !== afterLastIndex) {
        contextAfter.push({ line: index + 1 + delta, text: before.slice(at, end === -1 ? before.length : end) });
      }
      if (end === -1) break;
      at = end + 1;
      index += 1;
    }
  }
  for (const line of contextAfter) {
    if (out.length >= MAX_HUNK_LINES) break;
    out.push(hunkLine(' ', line.line, clamp(line.text)));
  }

  const total = contextBefore.length + removedCount + insertedCount + contextAfter.length;
  if (total <= MAX_HUNK_LINES) return { lines: out, truncated: cut };
  return { lines: out, truncated: true };
}

function hunkLine(sign: string, line: number, text: string): string {
  return `${sign} ${String(line).padStart(4)} ${text}`;
}

export interface Position { readonly line: number; readonly column: number; }

// Recent texts' line starts, least recently used evicted first: strings are immutable, so a
// text's starts are its starts however it arrives, and resolving many offsets in one text
// asks again on the next call. Four entries bound what this retains.
const indexCache = new Map<string, readonly number[]>();
const INDEX_CACHE_LIMIT = 4;

export function positionIndex(text: string): (offset: number) => Position {
  let starts: readonly number[] | undefined = indexCache.get(text);
  if (starts !== undefined) {
    // Refresh recency, so eviction drops the least recently answered text.
    indexCache.delete(text);
    indexCache.set(text, starts);
  } else {
    starts = lineStartsOf(text);
    indexCache.set(text, starts);
    if (indexCache.size > INDEX_CACHE_LIMIT) {
      const oldest = indexCache.keys().next().value;
      if (oldest !== undefined) {
        indexCache.delete(oldest);
      }
    }
  }
  return (offset: number): Position => {
    const clamped = Math.max(0, Math.min(offset, text.length));
    const line = lineAt(starts, clamped);
    return { line: line + 1, column: clamped - (starts[line] ?? 0) + 1 };
  };
}
