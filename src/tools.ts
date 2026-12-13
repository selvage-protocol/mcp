import { stat } from 'node:fs/promises';

import { SessionRefused } from './session.ts';
import type { Participant, PathChange, Session, SessionRefusal, SessionStatus, WaitReport } from './session.ts';
import type { CallToolResult, ToolDefinition } from './registry.ts';
import type { JsonSchema } from './schema.ts';
import { MAX_DISPLAY_NAME_UNITS } from '../vendor/engine/envelope.ts';
import { MAX_GRANT_PATHS } from '../vendor/bridge/grant.ts';

const SERVER_URL_VARIABLE = 'SELVAGE_SERVER_URL';
const DISPLAY_NAME_VARIABLE = 'SELVAGE_DISPLAY_NAME';
const NOTIFY_CHANGES_VARIABLE = 'SELVAGE_NOTIFY_CHANGES';
const DEFAULT_WAIT_MS = 30_000;
export const MAX_WAIT_MS = 300_000;
const DEFAULT_DISPLAY_NAME = 'agent';
const PUBLISH_CURSOR_VARIABLE = 'SELVAGE_PUBLISH_CURSOR';
const DEFAULT_PATH_LIMIT = 100;
const MAX_PATH_LIMIT = 1000;

type Environment = Readonly<Record<string, string | undefined>>;

function answer(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

function failure(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

const REFUSALS: Readonly<Record<SessionRefusal, string>> = {
  busy: 'this server already holds a session', 'no-session': 'there is no live session',
  'not-a-server': 'that is not a session address', 'join-failed': 'the join did not go through',
  'host-failed': 'the host did not come up', 'no-invite': 'that invite carries no usable room',
  'not-granted': 'the room granted no such path', missing: 'it is not in the room or in the folder',
  'not-a-file': 'that is not a plain file the grant will read',
  'too-large': 'it is over the size a session carries', binary: 'it is not text',
  'read-only': 'this seat is a viewer, which publishes no edit',
  'bad-change': 'that change does not fit the document', 'room-error': 'the room refused it',
  'write-failed': 'the host folder refused the write', 'timed-out': 'the room did not send it in time',
  'no-document': 'this replica holds no document for it', };

function refused(error: SessionRefused): CallToolResult {
  return failure(`${REFUSALS[error.code]}: ${error.message}`);
}

async function guarded(work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await work();
  } catch (error: unknown) {
    if (error instanceof SessionRefused) return refused(error);
    throw error;
  }
}

function guardedHandler(handler: ToolDefinition['handler']): ToolDefinition['handler'] {
  return (args) => guarded(async () => handler(args));
}

async function folderProblem(root: string): Promise<string | undefined> {
  const info = await stat(root).catch(() => undefined);
  if (info?.isDirectory()) return undefined;
  return info === undefined
    ? `there is no folder at ${JSON.stringify(root)}`
    : `${JSON.stringify(root)} is not a folder`;
}

function argText(args: Readonly<Record<string, unknown>>, name: string): string {
  return args[name] as string;
}

function optionalText(args: Readonly<Record<string, unknown>>, name: string): string | undefined {
  const value = args[name];
  return typeof value === 'string' ? value : undefined;
}

function optIn(args: Readonly<Record<string, unknown>>, env: Environment, name: string, variable: string): boolean {
  const value = args[name];
  return typeof value === 'boolean' ? value : variableOn(env[variable]);
}

function boundedInt(args: Readonly<Record<string, unknown>>, name: string, fallback: number,
  max: number, unit: string, atMost: string): number | CallToolResult {
  const value = optionalInteger(args, name) ?? fallback;
  if (!Number.isInteger(value) || value < 1) {
    return failure(`"${name}" has to be a whole number of ${unit}, at least 1`);
  }
  if (value > max) {
    return failure(`"${name}" is above the ${max} ${atMost}`);
  }
  return value;
}

function optionalInteger(args: Readonly<Record<string, unknown>>, name: string): number | undefined {
  const value = args[name];
  return typeof value === 'number' ? value : undefined;
}

/**
 * A value a fallback chain can use, or `undefined` when it names nothing: an unset variable
 * and a blank one are the same absence, and a blank argument falls through the same way
 * rather than refusing a session over an empty string.
 */
function namedText(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value : undefined;
}

function displayName(args: Readonly<Record<string, unknown>>, env: Environment): string {
  return (
    namedText(optionalText(args, 'display_name')) ??
    namedText(env[DISPLAY_NAME_VARIABLE]) ??
    DEFAULT_DISPLAY_NAME
  );
}

function seatName(args: Readonly<Record<string, unknown>>, env: Environment): string | CallToolResult {
  const name = displayName(args, env);
  const problem = displayNameProblem(name);
  return problem === undefined ? name : failure(problem);
}

function displayNameProblem(name: string): string | undefined {

  const trimmed = name.trim();
  if (trimmed === '') return '"display_name" is blank: a seat\'s name cannot be empty';
  if (trimmed.length > MAX_DISPLAY_NAME_UNITS) {
    return `"display_name" is ${trimmed.length} UTF-16 code units, over the ${MAX_DISPLAY_NAME_UNITS} a seat's name may carry: choose a shorter one`;
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(name)) {
    return '"display_name" contains a control character: choose a name without one';
  }
  return undefined;
}

const TRUE_VALUES: readonly string[] = ['1', 'true', 'yes', 'on'];

function variableOn(value: string | undefined): boolean {
  return value !== undefined && TRUE_VALUES.includes(value.trim().toLowerCase());
}

function publishCursor(args: Readonly<Record<string, unknown>>, env: Environment): boolean {
  return optIn(args, env, 'publish_cursor', PUBLISH_CURSOR_VARIABLE);
}

function notifyChanges(args: Readonly<Record<string, unknown>>, env: Environment): boolean {
  return optIn(args, env, 'notify_changes', NOTIFY_CHANGES_VARIABLE);
}

function watchPaths(args: Readonly<Record<string, unknown>>): readonly string[] | undefined {
  const value = args['paths'];
  if (!Array.isArray(value)) return undefined;
  return value.filter((one): one is string => typeof one === 'string');
}

const str = (description: string): JsonSchema => ({ type: 'string', description });
const int = (description: string): JsonSchema => ({ type: 'integer', description });

function objectSchema(properties: Readonly<Record<string, JsonSchema>>, required: readonly string[] = []): JsonSchema {
  return { type: 'object', properties, required, additionalProperties: false };
}

function seat(participant: Participant): string {
  const marks = [
    participant.role, ...(participant.self ? ['this connection'] : []),
    ...(participant.aware ? ['publishes a cursor'] : ['no cursor seen']), ];
  let where = '';
  const cursor = participant.cursor;
  if (cursor !== undefined) {
    const { anchor, head, path } = cursor;
    where = anchor.line === head.line && anchor.column === head.column
        ? ` in ${path} at line ${anchor.line}, column ${anchor.column}`
        : ` in ${path} selecting line ${anchor.line}, column ${anchor.column} to line ${head.line}, column ${head.column}`;
  } else if (participant.path !== undefined) {
    where = ` in ${participant.path} (the engine could not place its cursor)`;
  }
  return `${participant.displayName} (${marks.join(', ')})${where}`;
}

const PUBLISH_CURSOR_ARGUMENT: JsonSchema = {
  type: 'boolean',
  description: `Whether this seat publishes a cursor for the path each read, edit and write touches, so another seat can see which file this agent is working in and where. Off by default; the ${PUBLISH_CURSOR_VARIABLE} variable is the fallback.`,
};

const PATH_ARGUMENT: JsonSchema = str('A granted path, as list_paths spells it.');
const DISPLAY_NAME_ARGUMENT: JsonSchema = {
  type: 'string',
  description: `The name this seat shows in the room. Falls back to the ${DISPLAY_NAME_VARIABLE} variable, then to "${DEFAULT_DISPLAY_NAME}".`,
};

const NOTIFY_CHANGES_ARGUMENT: JsonSchema = {
  type: 'boolean',
  description: `Whether this server tells its client about room activity without being asked — document changes as bounded partial reports, and peers joining and leaving — as MCP notifications. Off by default; falls back to the ${NOTIFY_CHANGES_VARIABLE} variable.`,
};

function hostTool(session: Session, env: Environment): ToolDefinition {
  return {
    name: 'session_host', description:
      "Share a folder with a room and host it, and answer with the two links that open it. The folder is walked once, here: the paths the walk finds are the room's listing, and only a file the folder holds at that moment can be listed, so a file that appears in the folder later is not listed until a new session, because nothing republishes the listing — and a host cannot create a file its folder does not already hold. A person opens the page link in a browser; a client — another session_join included — joins with the client invite, and either form works. Both links carry the same room, token and key fragment, and the fragment is the credential: hand a link, whole, only to whoever should join. A host leaving closes the room for everyone. With no server address from the argument or the SELVAGE_SERVER_URL variable, this process runs the room's relay and the invite names the address it advertises. Takes the folder, an optional server address, a display name, and the two opt-ins: whether to publish a cursor, and whether to tell the client about room activity as it happens.",
    inputSchema: objectSchema( {
        folder: str('The folder to share, as the path this server should read it by.'), server_url: str(
          `The Selvage server's address, such as ws://127.0.0.1:8080. Falls back to the ${SERVER_URL_VARIABLE} variable, and with neither this process runs the room's relay instead.`,
        ), display_name: DISPLAY_NAME_ARGUMENT,
        publish_cursor: PUBLISH_CURSOR_ARGUMENT, notify_changes: NOTIFY_CHANGES_ARGUMENT, }, ['folder'],
    ), handler: guardedHandler(async (args) => {
      const folder = argText(args, 'folder');
      const problem = await folderProblem(folder);
      if (problem !== undefined) return failure(problem);
      const serverUrl = namedText(optionalText(args, 'server_url')) ?? namedText(env[SERVER_URL_VARIABLE]);
      const name = seatName(args, env);
      if (typeof name !== 'string') return name;
      const hosted = await session.host({
        root: folder, serverUrl, displayName: name, publishCursor: publishCursor(args, env),
        notifyChanges: notifyChanges(args, env), });
      const cut = hosted.cut === undefined
          ? ''
          : ` (the walk stopped at its ${String(hosted.cut)} bound, so the folder is not fully listed)`;
      return answer( [
          `hosting room ${hosted.roomId} as ${hosted.role}, with ${hosted.paths.length} granted path(s)${cut}.`,
          `page: ${hosted.pageUrl} — a person opens this in a browser`,
          `invite: ${hosted.inviteUrl} — a client joins with this, and session_join takes it`,
          `participants: ${hosted.participants.length}`, ].join('\n'));
    }), };
}

function joinTool(session: Session, env: Environment): ToolDefinition {
  return {
    name: 'session_join', description:
      "Join a room from an invite URL in either form session_host answered with — the page link a person would open, or the client invite — which has to carry the key in its fragment. Answers with the room id, this seat's role, the participants and how many paths the host granted. The listing is what the host shared when the room opened, so a path shared afterwards is not in it until a new session. A guest edits the room's shared text and writes nothing to its own disk. Takes the invite, a display name, and the two opt-ins: whether to publish a cursor, and whether to tell the client about room activity as it happens.",
    inputSchema: objectSchema( {
        invite: str(
          'Either invite form a host handed out, fragment and all: the page link a person opens (`http(s)://…/`) or the client invite (`ws(s)://…/session`). That fragment is a credential.',
        ), display_name: DISPLAY_NAME_ARGUMENT,
        publish_cursor: PUBLISH_CURSOR_ARGUMENT, notify_changes: NOTIFY_CHANGES_ARGUMENT, }, ['invite'],
    ), handler: guardedHandler(async (args) => {
      const name = seatName(args, env);
      if (typeof name !== 'string') return name;
      const joined = await session.join({
        invite: argText(args, 'invite'), displayName: name,
        publishCursor: publishCursor(args, env), notifyChanges: notifyChanges(args, env), });
      return answer( [
          `joined room ${joined.roomId} as ${joined.role}, with ${joined.pathCount} granted path(s).`,
          `participants: ${joined.participants.length}`,
          ...joined.participants.map((participant) => `  ${seat(participant)}`), ].join('\n'));
    }), };
}

function report(status: SessionStatus): string {
  const lines = [
    `room: ${status.roomId}`, `role: ${status.role}`, `mode: ${status.mode}`, `live: ${
      status.live
        ? 'yes'
        : 'no (the connection dropped or the room ended; the session is still held and may come back)'
    }`,
    `granted paths: ${status.paths.length}`,
    `open documents: ${status.documents.length === 0 ? 'none' : status.documents.join(', ')}`,
    `participants: ${status.participants.length}`,
    ...status.participants.map((participant) => `  ${seat(participant)}`), ];
  if (status.cut !== undefined) {
    lines.push(`the host's walk stopped at its ${String(status.cut)} bound, so the listing is short of the folder`);
  }
  lines.push(status.problems.length === 0
      ? 'problems: none'
      : `problems: ${status.problems.length}\n${status.problems
          .map((problem) => `  ${problem.path ?? '(no path)'}: ${REFUSALS[problem.cause]}`)
          .join('\n')}`,
  );
  return lines.join('\n');
}

function statusTool(session: Session): ToolDefinition {
  return {
    name: 'session_status', description:
      "Report the live session: role, room, mode, participants, whether the connection is carrying traffic, the granted paths this replica holds, the room's open documents, and any problem the session could not fix (a room change a host could not put on disk, a granted path the folder would not read). With no session open it still answers, saying there is none, rather than failing: asking where this server stands is not a mistake.",
    inputSchema: objectSchema({}), handler() {
      if (!session.hasSession()) {
        return answer('no session: this server is not in a room. Host a folder or join an invite.');
      }
      return answer(report(session.status()));
    }, };
}

function leaveTool(session: Session): ToolDefinition {
  return {
    name: 'session_leave', description:
      'Leave the room this server is in, closing the connection and freeing the session so it can host or join again. A host leaving closes the room for everyone: the other seats are disconnected and the room ends, and the only way back is to host again or to join another invite. With no session it is a caller error, because there is nothing to leave.',
    inputSchema: objectSchema({}), handler: guardedHandler(async () => {
      await session.leave();
      return answer('left the room: this server holds no session now.');
    }), };
}

function lowerBound(sorted: readonly string[], target: string): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] ?? '') < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function prefixEnd(sorted: readonly string[], prefix: string, from: number): number {
  let low = from;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] ?? '').startsWith(prefix)) low = middle + 1;
    else high = middle;
  }
  return low;
}

function listPaths(session: Session, args: Readonly<Record<string, unknown>>): CallToolResult {
  const limit = boundedInt(args, 'limit', DEFAULT_PATH_LIMIT, MAX_PATH_LIMIT, 'paths', 'paths this tool answers with at most');
  if (typeof limit !== 'number') return limit;
  const prefix = optionalText(args, 'prefix') ?? '';
  // The sorted listing is the session's cached view: the matching block is found by two
  // binary searches and sliced, instead of filtering and sorting the whole grant per answer.
  const sorted = session.sortedGrantedPaths();
  const from = lowerBound(sorted, prefix);
  const matching = prefixEnd(sorted, prefix, from) - from;
  if (matching === 0) {
    return answer(prefix === ''
        ? 'the room granted no paths'
        : `no granted path starts with ${shownLine(prefix)}`);
  }
  const shown = sorted.slice(from, from + Math.min(limit, matching));
  const lines = [...shown];
  if (matching > shown.length) {
    lines.push(
      `(truncated: showing ${shown.length} of the ${matching} granted paths that match; raise "limit" to at most ${MAX_PATH_LIMIT}, or narrow "prefix")`,
    );
  }
  return answer(lines.join('\n'));
}

function listPathsTool(session: Session): ToolDefinition {
  return {
    name: 'list_paths', description:
      `List the paths the room's grant names, sorted, optionally filtered by a prefix and capped at ${DEFAULT_PATH_LIMIT} unless a higher limit is asked for (at most ${MAX_PATH_LIMIT}). The listing is what the host walked when the room opened and is not live: a file the folder gained since is not in it, and one the folder lost still is, until a new session. A truncated answer says so and names the limit. Takes the optional prefix and limit.`,
    inputSchema: objectSchema({
      prefix: str('Answer only with paths starting with this text.'),
      limit: int(`How many paths to answer with, at most ${MAX_PATH_LIMIT}. Defaults to ${DEFAULT_PATH_LIMIT}.`),
    }), handler: guardedHandler(async (args) => listPaths(session, args)), };
}

function readFileTool(session: Session): ToolDefinition {
  return {
    name: 'read_file', description:
      "Read one granted path's shared text as the room holds it. Only a path the room's grant names can be read; a path that is not text, or is over the size a session carries, is refused rather than answered. The text is the room's — the host folder's copy where the host is keeping that true — and this tool never reads the disk itself. A guest waits for the room to send the document and is refused if it does not arrive in time.",
    inputSchema: objectSchema( { path: PATH_ARGUMENT }, ['path']), handler: guardedHandler(async (args) => {
      const shared = await session.read(argText(args, 'path'));
      return answer(shared.text);
    }), };
}

function matchScan(hay: string, needle: string): { count: number; first: number } {
  let count = 0;
  let first = -1;
  scanOccurrences(hay, needle, (at) => {
    if (first === -1) {
      first = at;
    }
    count += 1;
  });
  return { count, first };
}

/**
 * Where to anchor a search for `needle` in `hay`: the position of a character pair that is rare
 * in sampled windows of `hay`, or -1 when the plain scan is already the right tool. A long
 * needle whose prefix repeats at every line makes `indexOf` verify a candidate at every
 * repetition; anchoring on a rare pair and verifying by slice equality visits only the
 * positions that pair actually occurs at. The choice affects only speed, never which
 * occurrences are found.
 */
function anchorPosition(hay: string, needle: string): number {
  if (needle.length < 4 || hay.length < 8192) {
    return -1;
  }
  const counts = new Uint32Array(128 * 128);
  const window = 4096;
  const starts = [0, Math.max(0, Math.floor((hay.length - window) / 2)), Math.max(0, hay.length - window)];
  for (const start of starts) {
    const end = Math.min(hay.length, start + window);
    for (let at = start; at + 1 < end; at += 1) {
      const first = hay.charCodeAt(at);
      const second = hay.charCodeAt(at + 1);
      if (first < 128 && second < 128) {
        counts[first * 128 + second] += 1;
      }
    }
  }
  let best = -1;
  let bestCount = Infinity;
  const limit = Math.min(needle.length, 128);
  for (let at = 0; at + 1 < limit; at += 1) {
    const first = needle.charCodeAt(at);
    const second = needle.charCodeAt(at + 1);
    const score = first < 128 && second < 128 ? counts[first * 128 + second] : 0;
    if (score < bestCount) {
      best = at;
      bestCount = score;
      if (score === 0) {
        break;
      }
    }
  }
  return best;
}

/**
 * Every occurrence of `needle` in `hay`, overlapping ones included, in order: `visit(start)`
 * per occurrence, stopping when it returns false. See {@link anchorPosition} for why the
 * search is anchored when the haystack is large.
 */
function scanOccurrences(hay: string, needle: string, visit: (start: number) => boolean | void): void {
  const anchorAt = anchorPosition(hay, needle);
  if (anchorAt === -1) {
    let from = 0;
    for (;;) {
      const at = hay.indexOf(needle, from);
      if (at === -1 || visit(at) === false) {
        return;
      }
      from = at + 1;
    }
  }
  const anchorText = needle.slice(anchorAt, anchorAt + 2);
  let from = anchorAt;
  for (;;) {
    const at = hay.indexOf(anchorText, from);
    if (at === -1) {
      return;
    }
    const start = at - anchorAt;
    if (hay.slice(start, start + needle.length) === needle && visit(start) === false) {
      return;
    }
    from = at + 1;
  }
}

type Wanted = | { readonly text: string; readonly replacements: number } | { readonly refusal: string };

function removalSpans(hay: string, old: string): readonly (readonly [number, number])[] {
  const spans: [number, number][] = [];
  let from = 0;
  for (;;) {
    const at = hay.indexOf(old, from);
    if (at === -1) return spans;
    spans.push([at, at + old.length]);
    from = at + old.length;
  }
}

function pairInText(text: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return false;
    const end = at + needle.length;
    const beforeOk = at === 0 || text[at - 1] === '\n';
    const afterOk = end === text.length || text[end] === '\n';
    if (beforeOk && afterOk) return true;
    from = at + 1;
  }
}

// Whether `needle` occurs in `hay` as whole lines clear of every removal span. An occurrence
// touching a span is not counted: what the kept text joins across that seam is answered by
// seamPairs instead, because the lines beside the seam are not the lines beside the
// occurrence in `hay`.
function pairOutsideSpans(
  hay: string,
  spans: readonly (readonly [number, number])[],
  needle: string,
): boolean {
  let found = false;
  scanOccurrences(hay, needle, (at) => {
    const end = at + needle.length;
    let clear = (at === 0 || hay[at - 1] === '\n') && (end === hay.length || hay[end] === '\n');
    if (clear) {
      for (const [start, finish] of spans) {
        if ((at < finish && end > start) || at === finish || end === start) {
          clear = false;
          break;
        }
      }
    }
    if (clear) {
      found = true;
      return false;
    }
  });
  return found;
}

// The line pairs the kept text gains across the seam at span `index`: the line the removal
// joins onto the next line, and the line before it. Deleting a span creates no other new
// adjacency. `undefined` when another removal falls inside the lines the seam touches, where
// the joined line cannot be read off `hay` alone.
function seamPairs(
  hay: string,
  spans: readonly (readonly [number, number])[],
  index: number,
): readonly string[] | undefined {
  const span = spans[index];
  if (span === undefined) return undefined;
  const [start, finish] = span;
  const mergedStart = start === 0 ? 0 : hay.lastIndexOf('\n', start - 1) + 1;
  const suffixNewline = hay.indexOf('\n', finish);
  const suffixEnd = suffixNewline === -1 ? hay.length : suffixNewline;
  const merged = hay.slice(mergedStart, start) + hay.slice(finish, suffixEnd);
  const pairs: string[] = [];
  let windowStart = mergedStart;
  let windowEnd = suffixEnd;
  if (mergedStart > 0) {
    const newlineAt = mergedStart - 1;
    const prevStart = newlineAt === 0 ? 0 : hay.lastIndexOf('\n', newlineAt - 1) + 1;
    pairs.push(`${hay.slice(prevStart, newlineAt)}\n${merged}`);
    windowStart = prevStart;
  }
  if (suffixNewline !== -1) {
    const nextStart = suffixNewline + 1;
    const nextNewline = hay.indexOf('\n', nextStart);
    const nextEnd = nextNewline === -1 ? hay.length : nextNewline;
    pairs.push(`${merged}\n${hay.slice(nextStart, nextEnd)}`);
    windowEnd = nextEnd;
  }
  for (let other = 0; other < spans.length; other += 1) {
    if (other === index) continue;
    const candidate = spans[other];
    if (candidate !== undefined && candidate[0] < windowEnd && candidate[1] > windowStart) return undefined;
  }
  return pairs;
}

function keptTextOf(hay: string, spans: readonly (readonly [number, number])[]): string {
  let out = '';
  let at = 0;
  for (const [start, finish] of spans) {
    out += hay.slice(at, start);
    at = finish;
  }
  return out + hay.slice(at);
}

function resentPair(
  hay: string,
  old: string,
  replacement: string,
  knownSpans?: readonly (readonly [number, number])[],
): readonly string[] | undefined {
  if (old === '' || !hay.includes('\n') || !replacement.includes('\n')) return undefined;
  // The kept text is never built whole: a pair the kept text holds either already stood in
  // `hay` clear of the removed spans, or was joined across a removal seam, and both are
  // searched natively in place. Building every kept line pair instead cost a full document
  // of strings per multi-line edit.
  const spans = knownSpans ?? removalSpans(hay, old);
  const seam: string[] = [];
  let seamIncomplete = false;
  for (let at = 0; at < spans.length; at += 1) {
    const pairs = seamPairs(hay, spans, at);
    if (pairs === undefined) seamIncomplete = true;
    else seam.push(...pairs);
  }
  let keptText: string | undefined;
  const written = replacement.split('\n');
  for (let at = 0; at + 1 < written.length; at += 1) {
    const first = written[at] ?? '';
    const second = written[at + 1] ?? '';
    if (first.trim() === '' && second.trim() === '') continue;
    const needle = `${first}\n${second}`;
    if (seam.includes(needle) || pairOutsideSpans(hay, spans, needle)) return [first, second];
    if (seamIncomplete) {
      // A seam another removal crowded could have joined a pair this search cannot see, so
      // this pair is answered from the kept text itself, built once for the whole check.
      keptText ??= keptTextOf(hay, spans);
      if (pairInText(keptText, needle)) return [first, second];
    }
  }
  return undefined;
}

function shownLine(line: string): string {
  const shown = line.length > 60 ? `${line.slice(0, 60)}…` : line;
  return JSON.stringify(shown);
}

function wantedText(hay: string, old: string, replacement: string, all: boolean): Wanted {
  if (old === '') {
    return { refusal: '"old_string" is empty: an edit needs the text it should replace' };
  }
  const scanned = matchScan(hay, old);
  const occurrences = scanned.count;
  if (occurrences === 0) {
    return {
      refusal: `"old_string" does not appear in the document as the room holds it (${hay.length} characters)`, };
  }
  if (occurrences > 1 && !all) {
    return {
      refusal: `"old_string" appears ${occurrences} times: give a longer, unique "old_string", or set "replace_all": true to replace all ${occurrences}`,
    };
  }
  const resent = resentPair(
    hay,
    old,
    replacement,
    occurrences === 1 ? [[scanned.first, scanned.first + old.length]] : undefined,
  );
  if (resent !== undefined) {
    return {
      refusal: `"new_string" writes ${shownLine(resent[0])} and ${shownLine(resent[1])} again, which the document already holds: the edit would leave that text in the room twice. Use "write_file" to replace a path's whole text, or give a "new_string" that does not write two lines the document keeps`,
    };
  }
  if (all) {
    const parts = hay.split(old);
    const text = parts.join(replacement);
    return { text, replacements: text === hay ? 0 : parts.length - 1 };
  }
  const at = scanned.first;
  const text = hay.slice(0, at) + replacement + hay.slice(at + old.length);
  return { text, replacements: text === hay ? 0 : 1 };
}

function editFileTool(session: Session): ToolDefinition {
  return {
    name: 'edit_file', description:
      'Replace "old_string" with "new_string" in one granted path\'s shared text. Refuses, changing nothing, when "old_string" does not appear, when it appears more than once unless "replace_all" is true, and when "new_string" writes two lines the document already holds again: an ambiguous edit is never guessed at, and a piece of the document written a second time through a line-level tool is what "write_file" is for. Only the changed range is published to the room, and a viewer\'s edit is refused. A host\'s own folder follows the room, but this cannot create a file the folder does not already hold.',
    inputSchema: objectSchema( {
        path: PATH_ARGUMENT, old_string: str('The exact text to replace, including its whitespace.'),
        new_string: str('The text to put in its place.'), replace_all: {
          type: 'boolean', description:
            'Replace every occurrence instead of refusing when "old_string" is ambiguous. Defaults to false.',
        }, }, ['path', 'old_string', 'new_string']), handler: guardedHandler(async (args) => {
      const path = argText(args, 'path');
      const old = argText(args, 'old_string');
      const replacement = argText(args, 'new_string');
      const all = args['replace_all'] === true;

      let replacements = 0;
      const outcome = await session.transform(path, (live) => {
        const wanted = wantedText(live, old, replacement, all);
        if ('refusal' in wanted) throw new SessionRefused('bad-change', wanted.refusal);
        replacements = wanted.replacements;
        return wanted.text;
      });
      if (replacements === 0) {
        return answer(`no change to ${path}: the document already holds that text`);
      }
      const disk = outcome.disk === 'none' ? '' : `; the host's folder: ${outcome.disk}`;
      return answer(`edited ${path}: ${replacements} replacement(s), ${outcome.length} characters now${disk}`);
    }), };
}

function writeFileTool(session: Session): ToolDefinition {
  return {
    name: 'write_file', description:
      'Replace a granted path\'s whole shared text with "content". This is how a host changes a file its folder already holds: the folder follows the room, but a file the folder does not hold cannot be created, and a path the room did not grant cannot be written at all. A viewer is refused, and text over the size a session carries is refused. Prefer edit_file where a small change is meant.',
    inputSchema: objectSchema( {
        path: PATH_ARGUMENT, content: str('The whole text the path should hold.'), }, ['path', 'content'],
    ), handler: guardedHandler(async (args) => {
      const path = argText(args, 'path');
      const outcome = await session.write(path, argText(args, 'content'));
      const disk = outcome.disk === 'none' ? '' : `; the host's folder: ${outcome.disk}`;
      return answer(`wrote ${path}: ${outcome.length} characters in the room${disk}`);
    }), };
}

function participantsTool(session: Session): ToolDefinition {
  return {
    name: 'list_participants', description:
      'List the seats in the room: each display name, its role, whether it is this connection, whether a cursor is published, and where the peer is — the document its cursor names and the line and column the engine resolved from the awareness it publishes, so an agent can see where a person is typing and answer them there. This server publishes a cursor only when a session was opened with "publish_cursor", so its own seat has one only then; a peer that publishes nothing says "no cursor seen" rather than being shown at an invented position. The roster is as current as the last event from the room, so a seat that has just arrived or left may still be reported as it was.',
    inputSchema: objectSchema({}), handler: guardedHandler(async () => {
      const rows = session.participants();
      if (rows.length === 0) return answer('no participants recorded');
      return answer(rows.map((participant) => seat(participant)).join('\n'));
    }), };
}

function changeLines(change: PathChange): string[] {
  if (change.kind === 'appeared') {
    return [`${change.path}: appeared (${change.length} characters)`];
  }
  if (change.kind === 'disappeared') {
    return [`${change.path}: disappeared`];
  }
  const cut = change.truncated ? ' (the region was cut to this bound)' : '';
  return [`${change.path}: changed (${change.length} characters now)${cut}`, ...change.hunk];
}

function renderWait(report: WaitReport): string {
  const summary = `watched ${report.watched} path(s); the room holds ${report.documents} open document(s) and ${report.participants} participant(s)`;
  if (report.timedOut) {
    return `no change within ${report.timeoutMs} ms: ${summary}`;
  }
  if (report.ended) {
    return `no change before the room stopped being live: ${summary}. The connection dropped or the room ended; the session is still held and may come back.`;
  }
  const lines: string[] = [];
  for (const change of report.changes) lines.push(...changeLines(change));
  if (report.peersChanged) {
    lines.push(`participants changed: the room now holds ${report.participants}`);
  }
  if (report.listingChanged) lines.push("the room's granted listing changed");
  if (report.omitted > 0) {
    lines.push(
      `(${report.omitted} more change(s) did not fit this report's bound and stay pending; call again to see them)`);
  }
  return lines.join('\n');
}

function waitTool(session: Session): ToolDefinition {
  return {
    name: 'wait_for_change', description:
      `Block until the room changes a watched path, then answer with a bounded partial report rather than whole files: for each path that changed, the changed region as a small diff hunk with line numbers and a few lines of context, and the path's new length; a path that appeared or disappeared is said in words instead of a hunk. Watching is the whole grant and the open documents unless "paths" names a subset. It returns at the first change or at "timeout_ms" (default ${DEFAULT_WAIT_MS}, at most ${MAX_WAIT_MS}), never spinning, and a deadline that passes says so plainly rather than looking like a change. It reports what changed since the previous wait, not since the call: a change that lands while the agent is thinking is reported by the next wait, so nothing is lost between two waits. The report is capped in size and says how many changes it left out.`,
    inputSchema: objectSchema({
      paths: {
        type: 'array', items: { type: 'string' }, description:
          'The granted paths to watch, as list_paths spells them. Omitted watches the whole grant and the open documents.',
      }, timeout_ms: int(
        `How long to block before answering that nothing changed, in milliseconds. Defaults to ${DEFAULT_WAIT_MS}, at most ${MAX_WAIT_MS}.`,
      ), }), handler: guardedHandler(async (args) => {
      const timeoutMs = boundedInt(args, 'timeout_ms', DEFAULT_WAIT_MS, MAX_WAIT_MS, 'milliseconds', 'ms this tool waits at most');
      if (typeof timeoutMs !== 'number') return timeoutMs;
      const paths = watchPaths(args);
      if (paths !== undefined && paths.length > MAX_GRANT_PATHS) {
        return failure(`"paths" names ${paths.length} paths, above the ${MAX_GRANT_PATHS} paths a grant can hold`);
      }
      const report = await session.waitForChange({ paths, timeoutMs });
      return answer(renderWait(report));
    }), };
}

export function createSessionTools(session: Session, env: Environment = process.env): readonly ToolDefinition[] {
  return [
    hostTool(session, env), joinTool(session, env), statusTool(session), leaveTool(session),
    listPathsTool(session), readFileTool(session), editFileTool(session), writeFileTool(session),
    participantsTool(session), waitTool(session), ];
}
