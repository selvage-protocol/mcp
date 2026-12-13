import { existsSync, type Dirent } from 'node:fs';
import { constants, lstat, open, readdir, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

import {
  MAX_GRANT_FILE_BYTES, hostPlatform, isGrantedPath, isIgnoredPath, walkListing, } from '../vendor/bridge/index.ts';
import type {
  GrantRefusal, GrantedRead, IgnoreSource, ListingCut, ListingWalkSource, WalkEntry, } from '../vendor/bridge/index.ts';

export type GrantCut = ListingCut;

interface GrantEnumeration { readonly paths: string[]; readonly cut: GrantCut | undefined; }

const IGNORE_FILE = '.gitignore';
const EXCLUDE_FILE = 'exclude';

type DirectoryReader = (dir: string) => Promise<readonly WalkEntry[] | undefined>;

function fileSystemSource(list: DirectoryReader = listDirectory): ListingWalkSource<string> {
  return {
    platform: hostPlatform(), entries: list, ignoreText: (dir, entries) => ignoreFileAt(dir, IGNORE_FILE, entries),
    shareable: (dir, name) => isShareableFile(join(dir, name)), child: (dir, name) => Promise.resolve(join(dir, name)),
    rootIgnores: (dir, entries) => rootIgnores(dir, entries, list), };
}

const FILE_SYSTEM_SOURCE: ListingWalkSource<string> = fileSystemSource();

export async function enumerateGrant(root: string, source: ListingWalkSource<string> = FILE_SYSTEM_SOURCE): Promise<GrantEnumeration> {
  const walked = await walkListing(source, [{ dir: root, name: '' }]);
  return { paths: walked.paths, cut: walked.cut };
}

async function rootIgnores(dir: string, entries: readonly WalkEntry[], list: DirectoryReader = listDirectory,
): Promise<IgnoreSource[]> {
  if (!holds(entries, '.git', 'directory')) return [];
  const git = join(dir, '.git');
  if (!holds(await list(git), 'info', 'directory')) return [];
  const text = await ignoreFileAt(join(git, 'info'), EXCLUDE_FILE, undefined, list);
  return text === undefined ? [] : [{ dir: '', text }];
}

function kindOf(entry: Dirent): WalkEntry['kind'] {
  if (entry.isSymbolicLink()) return 'other';
  if (entry.isFile()) return 'file';
  return entry.isDirectory() ? 'directory' : 'other';
}

function toWalkEntries(entries: Dirent[] | undefined): WalkEntry[] | undefined {
  return entries?.map((entry) => ({ name: entry.name, kind: kindOf(entry) }));
}

async function listDirectory(dir: string): Promise<WalkEntry[] | undefined> {
  return toWalkEntries(await readdir(dir, { withFileTypes: true }).catch(() => undefined));
}

async function listInside(dir: FileHandle): Promise<WalkEntry[] | undefined> {
  return toWalkEntries(await readdir(inside(dir), { withFileTypes: true }).catch(() => undefined));
}

function holds(entries: readonly WalkEntry[] | undefined, name: string, kind?: WalkEntry['kind']): boolean {
  return entries?.some((entry) => entry.name === name && (kind === undefined || entry.kind === kind)) ?? false;
}

async function ignoreText(entries: readonly WalkEntry[] | undefined, name: string, target: string,
): Promise<string | undefined> {
  return holds(entries, name, 'file') ? readIgnoreText(target) : undefined;
}

async function ignoreFileAt(dir: string, name: string, listing?: readonly WalkEntry[],
  list: DirectoryReader = listDirectory): Promise<string | undefined> {
  return ignoreText(listing ?? (await list(dir)), name, join(dir, name));
}

async function readIgnoreText(name: string): Promise<string | undefined> {
  const handle = await open(name, LEAF).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const info = await handle.stat().catch(() => undefined);
    if (info === undefined || !info.isFile()) return undefined;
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

export async function readGrantedFile(root: string, path: string): Promise<GrantedRead> {
  return withLeafDir(root, path, (name, sources) => readLeaf(name, sources, path));
}

// Resolves the directory holding path's leaf, then runs the leaf operation there.
// Where /proc/self/fd exists each step is taken inside the previous descriptor, so a
// name swapped for a link mid-resolution is refused; elsewhere steps are checked by name.
async function withLeafDir<T extends GrantedRead | GrantedWrite>(root: string,
  path: string, leaf: (name: string, sources: readonly IgnoreSource[]) => Promise<T>): Promise<T> {
  if (!isGrantedPath(path)) return refused('not-granted') as T;
  const segments = path.split('/');
  const leafName = segments.pop();
  if (leafName === undefined) return refused('not-granted') as T;
  if (!PINNED_STEPS) {
    const directory = await walkGoverning(root, segments);
    if ('kind' in directory) return directory as T;
    if (!holds(directory.entries, leafName)) return refused('missing') as T;
    return leaf(join(directory.path, leafName), directory.sources);
  }
  const directory = await openGoverning(root, segments);
  if ('kind' in directory) return directory as T;
  try {
    if (!holds(directory.entries, leafName)) return refused('missing') as T;
    return await leaf(inside(directory.handle, leafName), directory.sources);
  } finally {
    await directory.handle.close().catch(() => undefined);
  }
}

type Refused = { readonly kind: 'refused'; readonly cause: GrantRefusal };

function refused(cause: GrantRefusal): Refused {
  return { kind: 'refused', cause };
}

type GrantedWrite = { readonly kind: 'written' } | Refused;

export async function writeGrantedFile(root: string, path: string, text: string): Promise<GrantedWrite> {
  return withLeafDir(root, path, (name, sources) => writeLeaf(name, sources, path, text));
}

async function writeLeaf(name: string, ignores: readonly IgnoreSource[], path: string,
  text: string): Promise<GrantedWrite> {
  if (isIgnoredPath(ignores, path, false)) return refused('not-granted');
  if (Buffer.byteLength(text, 'utf8') > MAX_GRANT_FILE_BYTES) return refused('too-large');
  const handle = await openJudgedLeaf(name, LEAF_WRITE);
  if ('kind' in handle) return handle;
  try {
    await handle.truncate(0);
    await handle.writeFile(text, 'utf8');
    return { kind: 'written' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// Opens a leaf and judges it off its own descriptor: type and size from stat, not a name.
async function openJudgedLeaf(name: string, flags: number): Promise<FileHandle | Refused> {
  const handle = await open(name, flags).catch((error: unknown) => refused(stepRefusal(error)));
  if ('kind' in handle) return handle;
  const opened = await handle.stat().catch(() => undefined);
  const refusal = opened === undefined
      ? refused('missing')
      : !opened.isFile()
        ? refused('not-a-file')
        : opened.size > MAX_GRANT_FILE_BYTES
          ? refused('too-large')
          : undefined;
  if (refusal !== undefined) {
    await handle.close().catch(() => undefined);
    return refusal;
  }
  return handle;
}

type GoverningOpened =
  | { readonly handle: FileHandle; readonly sources: readonly IgnoreSource[]; readonly entries: readonly WalkEntry[] | undefined }
  | Refused;

type GoverningFound =
  | { readonly path: string; readonly sources: readonly IgnoreSource[]; readonly entries: readonly WalkEntry[] | undefined }
  | Refused;

function stepRefusal(error: unknown): GrantRefusal {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return 'missing';
  return 'not-a-file';
}

function inside(directory: FileHandle, name = ''): string {
  return join('/proc/self/fd', String(directory.fd), name);
}

async function openGoverning(root: string, segments: readonly string[]): Promise<GoverningOpened> {
  const folder = await open(root, FOLDER).catch((error: unknown) => refused(stepRefusal(error)));
  if ('kind' in folder) return folder;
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
    if (!holds(entries, segment)) {
      await directory.close().catch(() => undefined);
      return refused('missing');
    }
    const next = await open(inside(directory, segment), STEP).catch((error: unknown) => refused(stepRefusal(error)));
    await directory.close().catch(() => undefined);
    if ('kind' in next) return next;
    directory = next;
    relative = relative === '' ? segment : `${relative}/${segment}`;
  }
}

async function ignoreFileIn(dir: FileHandle, name: string, listing?: readonly WalkEntry[],
): Promise<string | undefined> {
  return ignoreText(listing ?? (await listInside(dir)), name, inside(dir, name));
}

async function repositoryExcludeIn(directory: FileHandle): Promise<string | undefined> {
  const git = await open(inside(directory, '.git'), STEP).catch(() => undefined);
  if (git === undefined) return undefined;
  try {
    const info = await open(inside(git, 'info'), STEP).catch(() => undefined);
    if (info === undefined) return undefined;
    try {
      return await ignoreFileIn(info, EXCLUDE_FILE);
    } finally {
      await info.close().catch(() => undefined);
    }
  } finally {
    await git.close().catch(() => undefined);
  }
}

async function walkGoverning(root: string, segments: readonly string[]): Promise<GoverningFound> {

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
    if (!holds(entries, segment)) return refused('missing');
    head = join(head, segment);
    const info = await lstat(head).catch(() => undefined);
    if (info === undefined) return refused('missing');
    if (!info.isDirectory()) return refused('not-a-file');
    relative = relative === '' ? segment : `${relative}/${segment}`;
  }
}

async function readLeaf(name: string, ignores: readonly IgnoreSource[], path: string): Promise<GrantedRead> {
  const info = await lstat(name).catch(() => undefined);
  if (info === undefined) return refused('missing');
  if (isIgnoredPath(ignores, path, false)) return refused('not-granted');
  if (!info.isFile()) return refused('not-a-file');
  if (info.size > MAX_GRANT_FILE_BYTES) return refused('too-large');
  const handle = await openJudgedLeaf(name, LEAF);
  if ('kind' in handle) return handle;
  try {
    const bytes = await handle.readFile().catch(() => undefined);
    if (bytes === undefined) return refused('missing');
    // Judged again from the bytes: a file grown since sizing is refused here.
    if (bytes.length > MAX_GRANT_FILE_BYTES) return refused('too-large');
    const text = decodableText(bytes);
    return text === undefined ? refused('binary') : { kind: 'text', text };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function decodableText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}
