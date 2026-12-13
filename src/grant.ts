// Mirrors nvim_client companion/grant.ts. A fix in one belongs in the other.
import { existsSync, type Dirent } from 'node:fs';
import { constants, lstat, open, readdir, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

import {
  MAX_GRANT_FILE_BYTES,
  hostPlatform,
  isGrantedPath,
  isIgnoredPath,
  walkListing,
} from '../vendor/bridge/index.ts';
import type {
  GrantRefusal,
  GrantedRead,
  IgnoreSource,
  ListingCut,
  ListingWalkSource,
  WalkEntry,
} from '../vendor/bridge/index.ts';

export type GrantCut = ListingCut;

export interface GrantEnumeration {
  readonly paths: string[];
  readonly cut: GrantCut | undefined;
}

const IGNORE_FILE = '.gitignore';
const EXCLUDE_FILE = 'exclude';

export type DirectoryReader = (dir: string) => Promise<readonly WalkEntry[] | undefined>;

export function fileSystemSource(list: DirectoryReader = listDirectory): ListingWalkSource<string> {
  return {
    platform: hostPlatform(),
    entries: list,
    ignoreText: (dir, entries) => ignoreFileAt(dir, IGNORE_FILE, entries),
    shareable: (dir, name) => isShareableFile(join(dir, name)),
    child: (dir, name) => Promise.resolve(join(dir, name)),
    rootIgnores: (dir, entries) => rootIgnores(dir, entries, list),
  };
}

export const FILE_SYSTEM_SOURCE: ListingWalkSource<string> = fileSystemSource();

export async function enumerateGrant(
  root: string,
  source: ListingWalkSource<string> = FILE_SYSTEM_SOURCE,
): Promise<GrantEnumeration> {
  const walked = await walkListing(source, [{ dir: root, name: '' }]);
  return { paths: walked.paths, cut: walked.cut };
}

async function rootIgnores(
  dir: string,
  entries: readonly WalkEntry[],
  list: DirectoryReader = listDirectory,
): Promise<IgnoreSource[]> {
  if (!holdsKind(entries, '.git', 'directory')) {
    return [];
  }
  const git = join(dir, '.git');
  if (!holdsKind(await list(git), 'info', 'directory')) {
    return [];
  }
  const text = await ignoreFileAt(join(git, 'info'), EXCLUDE_FILE, undefined, list);
  return text === undefined ? [] : [{ dir: '', text }];
}

function kindOf(entry: Dirent): WalkEntry['kind'] {
  if (entry.isSymbolicLink()) {
    return 'other';
  }
  if (entry.isFile()) {
    return 'file';
  }
  return entry.isDirectory() ? 'directory' : 'other';
}

async function listDirectory(dir: string): Promise<WalkEntry[] | undefined> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
  return entries?.map((entry) => ({ name: entry.name, kind: kindOf(entry) }));
}

async function listInside(dir: FileHandle): Promise<WalkEntry[] | undefined> {
  const entries = await readdir(inside(dir), { withFileTypes: true }).catch(() => undefined);
  return entries?.map((entry) => ({ name: entry.name, kind: kindOf(entry) }));
}

function holdsKind(
  entries: readonly WalkEntry[] | undefined,
  name: string,
  kind: WalkEntry['kind'],
): boolean {
  return entries?.some((entry) => entry.name === name && entry.kind === kind) ?? false;
}

function holdsFile(entries: readonly WalkEntry[] | undefined, name: string): boolean {
  return holdsKind(entries, name, 'file');
}

function holdsName(entries: readonly WalkEntry[] | undefined, name: string): boolean {
  return entries?.some((entry) => entry.name === name) ?? false;
}

async function ignoreFileAt(
  dir: string,
  name: string,
  listing?: readonly WalkEntry[],
  list: DirectoryReader = listDirectory,
): Promise<string | undefined> {
  const entries = listing ?? (await list(dir));
  if (!holdsFile(entries, name)) {
    return undefined;
  }
  return readIgnoreText(join(dir, name));
}

async function readIgnoreText(name: string): Promise<string | undefined> {
  const handle = await open(name, LEAF).catch(() => undefined);
  if (handle === undefined) {
    return undefined;
  }
  try {
    const info = await handle.stat().catch(() => undefined);
    if (info === undefined || !info.isFile()) {
      return undefined;
    }
    const bytes = await handle.readFile().catch(() => undefined);
    return bytes === undefined ? undefined : decodableText(bytes);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function isShareableFile(absolute: string): Promise<boolean> {
  const info = await lstat(absolute).catch(() => undefined);
  return info !== undefined && info.isFile() && info.size <= MAX_GRANT_FILE_BYTES;
}

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const NON_BLOCK = constants.O_NONBLOCK ?? 0;

const FOLDER = constants.O_RDONLY | constants.O_DIRECTORY;

const STEP = FOLDER | NO_FOLLOW;

const LEAF = constants.O_RDONLY | NO_FOLLOW;

const LEAF_WRITE = constants.O_WRONLY | NO_FOLLOW | NON_BLOCK;

const PINNED_STEPS = existsSync('/proc/self/fd');

// Known gap: a mount point under the root looks like a plain directory here.
// st_dev is not compared at each step.
export async function readGrantedFile(root: string, path: string): Promise<GrantedRead> {
  if (!isGrantedPath(path)) {
    return refused('not-granted');
  }
  const segments = path.split('/');
  const leaf = segments.pop();
  if (leaf === undefined) {
    return refused('not-granted');
  }
  if (!PINNED_STEPS) {
    const directory = await walkGoverning(root, segments);
    if ('kind' in directory) {
      return directory;
    }
    if (!holdsName(directory.entries, leaf)) {
      return refused('missing');
    }
    return await readLeaf(join(directory.path, leaf), directory.sources, path);
  }
  const directory = await openGoverning(root, segments);
  if ('kind' in directory) {
    return directory;
  }
  try {
    if (!holdsName(directory.entries, leaf)) {
      return refused('missing');
    }
    return await readLeaf(inside(directory.handle, leaf), directory.sources, path);
  } finally {
    await directory.handle.close().catch(() => undefined);
  }
}

type Refused = { readonly kind: 'refused'; readonly cause: GrantRefusal };

function refused(cause: GrantRefusal): Refused {
  return { kind: 'refused', cause };
}

export type GrantedWrite = { readonly kind: 'written' } | Refused;

export async function writeGrantedFile(
  root: string,
  path: string,
  text: string,
): Promise<GrantedWrite> {
  if (!isGrantedPath(path)) {
    return refused('not-granted');
  }
  const segments = path.split('/');
  const leaf = segments.pop();
  if (leaf === undefined) {
    return refused('not-granted');
  }
  if (!PINNED_STEPS) {
    const directory = await walkGoverning(root, segments);
    if ('kind' in directory) {
      return directory;
    }
    if (!holdsName(directory.entries, leaf)) {
      return refused('missing');
    }
    return await writeLeaf(join(directory.path, leaf), directory.sources, path, text);
  }
  const directory = await openGoverning(root, segments);
  if ('kind' in directory) {
    return directory;
  }
  try {
    if (!holdsName(directory.entries, leaf)) {
      return refused('missing');
    }
    return await writeLeaf(inside(directory.handle, leaf), directory.sources, path, text);
  } finally {
    await directory.handle.close().catch(() => undefined);
  }
}

async function writeLeaf(
  name: string,
  ignores: readonly IgnoreSource[],
  path: string,
  text: string,
): Promise<GrantedWrite> {
  if (isIgnoredPath(ignores, path, false)) {
    return refused('not-granted');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_GRANT_FILE_BYTES) {
    return refused('too-large');
  }
  const handle = await open(name, LEAF_WRITE).catch((error: unknown) =>
    refused(stepRefusal(error)),
  );
  if ('kind' in handle) {
    return handle;
  }
  try {
    const opened = await handle.stat().catch(() => undefined);
    if (opened === undefined) {
      return refused('missing');
    }
    if (!opened.isFile()) {
      return refused('not-a-file');
    }
    if (opened.size > MAX_GRANT_FILE_BYTES) {
      return refused('too-large');
    }
    // Truncate after these checks, never in the open. O_TRUNC would empty
    // a file this write then refuses.
    await handle.truncate(0);
    await handle.writeFile(text, 'utf8');
    return { kind: 'written' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
type GoverningOpened =
  | {
      readonly handle: FileHandle;
      readonly sources: readonly IgnoreSource[];
      readonly entries: readonly WalkEntry[] | undefined;
    }
  | Refused;

type GoverningFound =
  | {
      readonly path: string;
      readonly sources: readonly IgnoreSource[];
      readonly entries: readonly WalkEntry[] | undefined;
    }
  | Refused;

function stepRefusal(error: unknown): GrantRefusal {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
    return 'missing';
  }
  return 'not-a-file';
}

function inside(directory: FileHandle, name = ''): string {
  return join('/proc/self/fd', String(directory.fd), name);
}

async function openGoverning(
  root: string,
  segments: readonly string[],
): Promise<GoverningOpened> {
  const folder = await open(root, FOLDER).catch((error: unknown) =>
    refused(stepRefusal(error)),
  );
  if ('kind' in folder) {
    return folder;
  }
  let directory = folder;
  let relative = '';
  const sources: IgnoreSource[] = [];
  const exclude = await repositoryExcludeIn(directory);
  if (exclude !== undefined) {
    sources.push({ dir: '', text: exclude });
  }
  for (let depth = 0; ; depth += 1) {
    const entries = await listInside(directory);
    const own = await ignoreFileIn(directory, IGNORE_FILE, entries);
    if (own !== undefined) {
      sources.push({ dir: relative, text: own });
    }
    if (depth === segments.length) {
      return { handle: directory, sources, entries };
    }
    const segment = segments[depth] ?? '';
    if (!holdsName(entries, segment)) {
      await directory.close().catch(() => undefined);
      return refused('missing');
    }
    const next = await open(inside(directory, segment), STEP).catch((error: unknown) =>
      refused(stepRefusal(error)),
    );
    await directory.close().catch(() => undefined);
    if ('kind' in next) {
      return next;
    }
    directory = next;
    relative = relative === '' ? segment : `${relative}/${segment}`;
  }
}

async function ignoreFileIn(
  dir: FileHandle,
  name: string,
  listing?: readonly WalkEntry[],
): Promise<string | undefined> {
  const entries = listing ?? (await listInside(dir));
  if (!holdsFile(entries, name)) {
    return undefined;
  }
  return readIgnoreText(inside(dir, name));
}

async function repositoryExcludeIn(directory: FileHandle): Promise<string | undefined> {
  const git = await open(inside(directory, '.git'), STEP).catch(() => undefined);
  if (git === undefined) {
    return undefined;
  }
  try {
    const info = await open(inside(git, 'info'), STEP).catch(() => undefined);
    if (info === undefined) {
      return undefined;
    }
    try {
      return await ignoreFileIn(info, EXCLUDE_FILE);
    } finally {
      await info.close().catch(() => undefined);
    }
  } finally {
    await git.close().catch(() => undefined);
  }
}

async function walkGoverning(
  root: string,
  segments: readonly string[],
): Promise<GoverningFound> {
  const listed = await listDirectory(root);
  const sources: IgnoreSource[] = [...(await rootIgnores(root, listed ?? []))];
  let head = root;
  let relative = '';
  for (let depth = 0; ; depth += 1) {
    const entries = depth === 0 ? listed : await listDirectory(head);
    const own = await ignoreFileAt(head, IGNORE_FILE, entries);
    if (own !== undefined) {
      sources.push({ dir: relative, text: own });
    }
    if (depth === segments.length) {
      return { path: head, sources, entries };
    }
    const segment = segments[depth] ?? '';
    if (!holdsName(entries, segment)) {
      return refused('missing');
    }
    head = join(head, segment);
    const info = await lstat(head).catch(() => undefined);
    if (info === undefined) {
      return refused('missing');
    }
    if (!info.isDirectory()) {
      return refused('not-a-file');
    }
    relative = relative === '' ? segment : `${relative}/${segment}`;
  }
}

async function readLeaf(
  name: string,
  ignores: readonly IgnoreSource[],
  path: string,
): Promise<GrantedRead> {
  const info = await lstat(name).catch(() => undefined);
  if (info === undefined) {
    return refused('missing');
  }
  if (isIgnoredPath(ignores, path, false)) {
    return refused('not-granted');
  }
  if (!info.isFile()) {
    return refused('not-a-file');
  }
  if (info.size > MAX_GRANT_FILE_BYTES) {
    return refused('too-large');
  }
  const handle = await open(name, LEAF).catch((error: unknown) =>
    refused(stepRefusal(error)),
  );
  if ('kind' in handle) {
    return handle;
  }
  try {
    const opened = await handle.stat().catch(() => undefined);
    if (opened === undefined) {
      return refused('missing');
    }
    if (!opened.isFile()) {
      return refused('not-a-file');
    }
    if (opened.size > MAX_GRANT_FILE_BYTES) {
      return refused('too-large');
    }
    const bytes = await handle.readFile().catch(() => undefined);
    if (bytes === undefined) {
      return refused('missing');
    }
    const text = decodableText(bytes);
    return text === undefined ? refused('binary') : { kind: 'text', text };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function decodableText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) {
    return undefined;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}
