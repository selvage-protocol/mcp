/**
 * The document policy: line endings, the smallest change between two texts, and the
 * comparison that stands in for an echo guard.
 *
 * All three are policy, measured rather than chosen. Two editors with
 * different line endings rewrite each other for ever unless the replica holds LF and the
 * adapter restores the document's own endings on render; a "this edit is mine" flag loses
 * or duplicates an edit depending on when the coalesced change event lands, while comparing
 * the buffer's text against the replica's is not a bet on timing. This module is the policy
 * those two findings add up to, with no editor in scope.
 */

/** A document's line endings. A file with neither (or an empty one) is `'\n'`. */
export type LineEnding = '\n' | '\r\n';

/**
 * What goes into the replica: LF only, whoever wrote it. A lone `\r` is left alone — it is
 * not a line ending any editor here produces, and rewriting one would edit a document the
 * user cannot see changed.
 */
export function toCrdt(bufferText: string): string {
  return bufferText.replaceAll('\r\n', '\n');
}

/**
 * The replica's text as this document renders it. The result is what the buffer must hold,
 * and it must never be written back: the conversion is this adapter's, and a peer with the
 * other line ending would answer it with the same edit.
 */
export function render(crdtText: string, eol: LineEnding): string {
  return eol === '\n' ? crdtText : crdtText.replaceAll('\n', '\r\n');
}

/**
 * A single replacement of `[start, end)` with `text`, in UTF-16 code units of the text it
 * changes. Offsets are counted in the text the change is taken against — the buffer's for
 * a change handed to an editor, the replica's for one written into the CRDT.
 */
export interface TextChange {
  start: number;
  end: number;
  text: string;
}

/**
 * Whether `offset` falls between the two code units of one astral character — the state a
 * change boundary must never be in.
 */
function splitsPair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) {
    return false;
  }
  const high = text.charCodeAt(offset - 1);
  const low = text.charCodeAt(offset);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

/** In Unicode mode a valid surrogate pair is one code point, outside this range. */
export function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDFFF]/u.test(text);
}

/**
 * The smallest replacement that turns `from` into `to`: the common prefix and suffix are
 * left alone, and no end of the range is left between the two halves of a surrogate pair.
 *
 * Both inputs must be well-formed UTF-16, including when equal. An unpaired surrogate
 * throws RangeError before any change is produced; neither input is silently normalized.
 *
 * A whole-document replacement is the same edit with `start = 0`, and it is what the
 * cheapest implementation does. It is worth the extra scan to avoid: it collapses undo
 * granularity, resets folding and can jump the local caret, and the replica's new text is at
 * hand when it changes, so the smallest change costs nothing extra. An empty change —
 * `start === end`, `text === ''` — means the texts already agree.
 */
export function diff(from: string, to: string): TextChange {
  if (hasLoneSurrogate(from) || hasLoneSurrogate(to)) {
    throw new RangeError('cannot diff text containing an unpaired UTF-16 surrogate');
  }
  if (from === to) {
    return { start: 0, end: 0, text: '' };
  }
  let start = 0;
  const shortest = Math.min(from.length, to.length);
  while (start < shortest && from[start] === to[start]) {
    start += 1;
  }
  let endFrom = from.length;
  let endTo = to.length;
  while (endFrom > start && endTo > start && from[endFrom - 1] === to[endTo - 1]) {
    endFrom -= 1;
    endTo -= 1;
  }
  // The scans compare one code unit at a time and cannot see a pair, so a boundary can land
  // between a high and a low half — any two astral characters that share a high surrogate
  // will do, which is every emoji replacement. A change whose range does that describes an
  // edit no editor can make, and its `text` begins or ends with half a character; a lone
  // surrogate is not a string a peer's decoder can be handed (`vim.json.decode` refuses the
  // escape, drops the line and never answers the apply). The range is widened to whole
  // characters instead — outward, so the change still reproduces `to` exactly — at a cost of
  // at most one code unit at each end: the change is no longer the strictly smallest one.
  // The two indices move together: the suffix scan left `from[endFrom]` equal to `to[endTo]`,
  // so giving up one on each side keeps that equality, and `text` is what `to` holds there.
  if (splitsPair(from, start) || splitsPair(to, start)) {
    start -= 1;
  }
  if (splitsPair(from, endFrom) || splitsPair(to, endTo)) {
    endFrom += 1;
    endTo += 1;
  }
  return { start, end: endFrom, text: to.slice(start, endTo) };
}

/** Applies a change. The inverse of `diff` up to the range it chose. */
export function applyChange(text: string, change: TextChange): string {
  return (
    text.slice(0, change.start) +
    change.text +
    text.slice(Math.max(change.end, change.start))
  );
}

/**
 * Whether a buffer's offsets and the replica's differ at all.
 *
 * The conversions below are a no-op unless the buffer holds a `\r`: the two texts count the
 * same code units otherwise, and a lone `\r` counts as one in the replica too, so only the
 * pairs matter. A caller that already has the buffer in hand works this out once per change
 * and passes the answer down, rather than each conversion scanning the document again — the
 * scan is what a caret and every peer cursor's endpoint would otherwise repeat per report.
 */
export function hasCarriageReturn(text: string): boolean {
  return text.indexOf('\r') !== -1;
}

/**
 * A buffer offset as a replica offset. The replica is LF-only and the buffer keeps the
 * document's own endings, so the two count the same code units in different texts: every
 * `\r\n` before the offset is one code unit the replica does not have. Offsets stop at the
 * seam, and this is the seam.
 *
 * `carriageReturn` is `hasCarriageReturn(bufferText)` when it is left out; passing it is what
 * makes a document with no `\r` in it free. With a `\r` present the conversions count pairs
 * from the index below rather than walking code unit to code unit.
 */
export function toReplicaOffset(
  bufferText: string,
  bufferOffset: number,
  carriageReturn = hasCarriageReturn(bufferText),
): number {
  if (!carriageReturn) {
    // What the loop counts: one replica code unit per buffer code unit it walks, stopped by
    // either end. `Math.ceil` keeps the answer for a fractional or non-finite offset what
    // the loop's `<` test makes it — nothing a caller produces, and nothing a CRLF document
    // can be affected by, since this path is only taken for a buffer with no `\r` in it.
    const end = Math.min(Math.ceil(bufferOffset), bufferText.length);
    return end > 0 ? end : 0;
  }
  // The effective offset the old walk counted to: `Math.ceil` for the reasons above, clamped
  // to the text. A `\r\n` pair before it counts once, and only a pair that ends before it is
  // the pair the walk stepped over — one that starts at the last counted code unit is still
  // being counted when the walk stops, pair and all.
  const wanted = Math.ceil(bufferOffset);
  const limit = wanted > 0 ? Math.min(wanted, bufferText.length) : 0;
  if (limit <= 1) {
    return limit;
  }
  // Every `\r\n` that starts before the last counted code unit saved the walk one step, so
  // the replica offset is the limit less the count of those starts — a binary search over the
  // starts the index below has reached, once it has been extended to the limit.
  const starts = crlfStartsBefore(bufferText, limit - 1);
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] < limit - 1) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return limit - lo;
}

/** The inverse of `toReplicaOffset`: the buffer offset a replica offset lands on. */
export function toBufferOffset(
  bufferText: string,
  replicaOffset: number,
  carriageReturn = hasCarriageReturn(bufferText),
): number {
  if (!carriageReturn) {
    const end = Math.min(Math.ceil(replicaOffset), bufferText.length);
    return end > 0 ? end : 0;
  }
  // The replica count the old walk stopped at, `Math.ceil` as above. Each pair among the
  // first `replicas` costs the buffer one extra code unit, so the answer is the count plus
  // the pairs whose own replica index — its start less the pairs before it — is below it.
  const replicas = replicaOffset > 0 ? Math.ceil(replicaOffset) : 0;
  if (replicas === 0) {
    return 0;
  }
  const entry = crlfEntry(bufferText);
  // A pair counts only when its replica index (start less the pairs before it) is below
  // `replicas`. Such a pair starts before replicas + pairs-before-it, and pairs-before-it
  // is at most start/2, so every counting pair starts before 2 * replicas. Search only
  // that window (plus one lookahead code unit), and stop as soon as the next pair's
  // replica-index floor (scannedTo less the pairs found) reaches `replicas`.
  if (!entry.complete && entry.scannedTo - entry.starts.length < replicas) {
    const from = entry.scannedTo;
    const windowEnd = Math.min(2 * replicas + 1, bufferText.length);
    const window = bufferText.slice(from, windowEnd);
    let at = window.indexOf('\r\n');
    while (at !== -1) {
      entry.starts.push(from + at);
      entry.scannedTo = from + at + 2;
      if (entry.scannedTo - entry.starts.length >= replicas) {
        break;
      }
      at = window.indexOf('\r\n', at + 2);
    }
    if (at === -1) {
      if (windowEnd >= bufferText.length) {
        entry.complete = true;
        entry.scannedTo = bufferText.length;
      } else if (entry.scannedTo < 2 * replicas) {
        // No pair starts in the window: resume at its end on a later request.
        entry.scannedTo = 2 * replicas;
      }
    }
  }
  if (entry.complete && replicas >= bufferText.length - entry.starts.length) {
    return bufferText.length;
  }
  let lo = 0;
  let hi = entry.starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (entry.starts[mid] - mid < replicas) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return replicas + lo;
}

/**
 * Where the `\r\n` pairs in a buffer start, for the conversions above.
 *
 * A burst of conversions runs against one buffer snapshot — a caret's two endpoints, then
 * every peer cursor's — and strings are immutable, so the starts found for a text are the
 * starts for that text however it arrives. One entry is kept, for the last text converted:
 * a conversion against a different buffer replaces it, and the day's second document starts
 * its own index. The index is extended only as far as a conversion reads, by `indexOf`
 * jumps from pair to pair rather than code unit to code unit, so a small offset pays for
 * the pairs before it and nothing after them, and a later, larger offset resumes where the
 * last one stopped. The walk the conversions replace rescanned from the start on every
 * call, which is the cost `scripts/bench-perf.mjs` measures.
 */
interface CrlfIndex {
  text: string;
  starts: number[];
  scannedTo: number;
  complete: boolean;
}

let lastCrlfIndex: CrlfIndex | undefined;

function crlfEntry(bufferText: string): CrlfIndex {
  if (lastCrlfIndex?.text !== bufferText) {
    lastCrlfIndex = { text: bufferText, starts: [], scannedTo: 0, complete: false };
  }
  return lastCrlfIndex;
}

/** The index for `bufferText`, extended until every pair starting before `bufferEnd` is in it. */
function crlfStartsBefore(bufferText: string, bufferEnd: number): number[] {
  const entry = crlfEntry(bufferText);
  if (entry.complete || entry.scannedTo >= bufferEnd) {
    return entry.starts;
  }
  // Search only the prefix this conversion reads. An unbounded indexOf would scan to the
  // next pair however far past bufferEnd it starts, so a near-start offset on a long line
  // paid for the whole line. The window is searched once here, and scannedTo resumes
  // from where it ends.
  const from = entry.scannedTo;
  const windowEnd = Math.min(bufferEnd + 1, bufferText.length);
  const window = bufferText.slice(from, windowEnd);
  let at = window.indexOf('\r\n');
  while (at !== -1) {
    entry.starts.push(from + at);
    entry.scannedTo = from + at + 2;
    at = window.indexOf('\r\n', at + 2);
  }
  if (windowEnd >= bufferText.length) {
    entry.complete = true;
    entry.scannedTo = bufferText.length;
  } else if (entry.scannedTo < bufferEnd) {
    entry.scannedTo = bufferEnd;
  }
  return entry.starts;
}
/**
 * Whether a buffer already holds what this replica holds — the echo guard.
 *
 * An editor gives no way to tell a keystroke from this adapter's own application of a peer's
 * edit: `WorkspaceEdit` carries no author and `TextDocumentChangeEvent` only a
 * `reason: Undo | Redo | undefined`. Content is the only thing left to compare. A change
 * event this answers `true` for is published as nothing — and because what *is* published
 * is a diff against the replica rather than the event's own ranges, an event that carries
 * no change cannot become one.
 */
export function matchesReplica(bufferText: string, crdtText: string): boolean {
  return toCrdt(bufferText) === crdtText;
}
