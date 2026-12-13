import { resolve } from 'node:path';

import { PeerEngine } from '../vendor/bridge/index.ts';
import {
  MAX_GRANT_FILE_BYTES,
  applyChange,
  diff,
  isGrantedPath,
  toCrdt,
} from '../vendor/bridge/index.ts';
import type { Engine, TextChange } from '../vendor/bridge/index.ts';
import { hasLoneSurrogate } from '../vendor/bridge/editing.ts';
import { sessionBase } from '../vendor/engine/index.ts';
import type { EngineEvent, PeerInfo, Role, SessionInfo } from '../vendor/engine/index.ts';
import { MAX_HUNK_LINES, positionIndex, renderHunk } from './changes.ts';
import type { Position } from './changes.ts';
import { enumerateGrant, readGrantedFile, writeGrantedFile } from './grant.ts';
import type { GrantCut } from './grant.ts';
import { startHostRelay } from './host-relay.ts';
import type { HostRelay } from './host-relay.ts';
import { pageLink } from './invite.ts';

export type SessionRefusal =
  | 'busy'
  | 'no-session'
  | 'not-a-server'
  | 'join-failed'
  | 'host-failed'
  | 'no-invite'
  | 'not-granted'
  | 'missing'
  | 'not-a-file'
  | 'too-large'
  | 'binary'
  | 'read-only'
  | 'bad-change'
  | 'room-error'
  | 'write-failed'
  | 'timed-out'
  | 'no-document';

export class SessionRefused extends Error {
  readonly code: SessionRefusal;

  constructor(code: SessionRefusal, message: string) {
    super(message);
    this.name = 'SessionRefused';
    this.code = code;
  }
}

export interface SessionListing {
  current(): readonly string[];
  replace(paths: readonly string[]): void;
}

export interface SessionEngine extends Engine {
  inviteUrl(): string | undefined;
  appliedRole(): Role | undefined;
  disconnect(): Promise<void>;
  closeRoom(): Promise<boolean>;
  rename(displayName: string): Promise<void>;
  grant(paths: readonly string[]): Promise<void>;
  grantedPaths(): string[];
}

export interface HostEngineOptions {
  readonly baseUrl: string;
  readonly displayName: string;
  readonly listing: SessionListing;
}

export interface JoinEngineOptions {
  readonly invite: string;
  readonly displayName: string;
}

export interface EngineFactory {
  host(options: HostEngineOptions): Promise<SessionEngine>;
  join(options: JoinEngineOptions): Promise<SessionEngine>;
}

export const realEngines: EngineFactory = {
  host: (options: HostEngineOptions) =>
    PeerEngine.host({
      baseUrl: options.baseUrl,
      displayName: options.displayName,
      listing: options.listing,
    }),
  join: (options: JoinEngineOptions) =>
    PeerEngine.join({ invite: options.invite, displayName: options.displayName }),
};

export type RelayStarter = () => Promise<HostRelay>;

export type Mode = 'host' | 'guest';

export interface Participant {
  readonly peerId: string;
  readonly displayName: string;
  readonly role: Role;
  readonly aware: boolean;
  readonly self: boolean;
  readonly path?: string;
  readonly cursor?: CursorPosition;
}

export interface CursorPosition {
  readonly path: string;
  readonly anchor: Position;
  readonly head: Position;
}

export interface SessionProblem {
  readonly path: string | undefined;
  readonly cause: SessionRefusal;
  readonly message: string;
}

export interface SessionStatus {
  readonly mode: Mode;
  readonly live: boolean;
  readonly roomId: string;
  readonly role: Role;
  readonly participants: readonly Participant[];
  readonly paths: readonly string[];
  readonly cut: GrantCut | undefined;
  readonly documents: readonly string[];
  readonly problems: readonly SessionProblem[];
}

export interface HostedSession {
  readonly roomId: string;
  readonly role: Role;
  readonly inviteUrl: string;
  readonly pageUrl: string;
  readonly paths: readonly string[];
  readonly cut: GrantCut | undefined;
  readonly participants: readonly Participant[];
}

export interface JoinedSession {
  readonly roomId: string;
  readonly role: Role;
  readonly participants: readonly Participant[];
  readonly paths: readonly string[];
  readonly pathCount: number;
}

export interface HostOptions {
  readonly root: string;
  readonly serverUrl?: string;
  readonly displayName: string;
  readonly publishCursor?: boolean;
  readonly notifyChanges?: boolean;
}

export interface JoinOptions {
  readonly invite: string;
  readonly displayName: string;
  readonly publishCursor?: boolean;
  readonly notifyChanges?: boolean;
}

export interface SharedText {
  readonly path: string;
  readonly text: string;
}

export interface EditOutcome {
  readonly path: string;
  readonly length: number;
  readonly disk: 'none' | 'written' | 'unchanged' | 'refused';
}

export interface PathChange {
  readonly path: string;
  readonly kind: 'changed' | 'appeared' | 'disappeared';
  readonly length: number;
  readonly hunk: readonly string[];
  readonly truncated: boolean;
}

export interface WaitReport {
  readonly changes: readonly PathChange[];
  readonly peersChanged: boolean;
  readonly listingChanged: boolean;
  readonly timedOut: boolean;
  readonly ended: boolean;
  readonly omitted: number;
  readonly watched: number;
  readonly documents: number;
  readonly participants: number;
  readonly timeoutMs: number;
}

export interface WaitOptions {
  readonly paths?: readonly string[] | undefined;
  readonly timeoutMs: number;
}

export type Activity =
  | {
      readonly kind: 'document';
      readonly path: string;
      readonly length: number;
      readonly hunk: readonly string[];
      readonly truncated: boolean;
      readonly appeared: boolean;
    }
  | {
      readonly kind: 'peers';
      readonly joined: readonly string[];
      readonly left: readonly string[];
    };

export type ActivityListener = (activity: Activity) => void;

export interface SessionOptions {
  readonly engines?: EngineFactory;
  readonly startRelay?: RelayStarter;
  readonly documentWaitMs?: number;
  readonly grantWaitMs?: number;
  readonly problemLimit?: number;
  readonly cursorRenewMs?: number;
  readonly notify?: ActivityListener;
}

class Listing implements SessionListing {
  private paths: readonly string[] = [];

  current(): readonly string[] {
    return this.paths;
  }

  replace(paths: readonly string[]): void {
    this.paths = [...paths];
  }
}

function chain<T>(map: Map<string, Promise<void>>, path: string, work: () => Promise<T>): Promise<T> {
  const previous = map.get(path) ?? Promise.resolve();
  const next = previous.then(work, work);
  const settled: Promise<void> = next.then(
    () => undefined,
    () => undefined,
  );
  map.set(path, settled);
  void settled.then(() => {
    if (map.get(path) === settled) {
      map.delete(path);
    }
  });
  return next;
}

export class Session {
  private readonly engines: EngineFactory;
  private readonly startRelay: RelayStarter;
  private readonly documentWaitMs: number;
  private readonly grantWaitMs: number;
  private readonly problemLimit: number;
  private readonly cursorRenewMs: number | undefined;
  private readonly notify: ActivityListener | undefined;
  private relay: HostRelay | undefined;
  private readonly listing = new Listing();
  private readonly problems: SessionProblem[] = [];
  private readonly seeding = new Map<string, Promise<void>>();
  private readonly writing = new Map<string, Promise<void>>();
  private readonly editing = new Map<string, Promise<void>>();
  private readonly mutations = new Map<string, Promise<void>>();
  private readonly baseline = new Map<string, string>();
  private readonly notifyBaseline = new Map<string, string>();
  private lastPeers = new Map<string, string>();
  private pendingPeers = false;
  private pendingListing = false;
  private readonly waiters = new Set<() => void>();
  private readonly waitEnders = new Set<() => void>();
  private readonly notifyLastAt = new Map<string, number>();
  private notifyWindow: number[] = [];

  private engine: SessionEngine | undefined;
  private mode: Mode | undefined;
  private root: string | undefined;
  private cut: GrantCut | undefined;
  private live = false;
  private sessionGeneration = 0;
  private cursorEnabled = false;
  private cursor: { readonly path: string; readonly at: number } | undefined;
  private cursorTimer: ReturnType<typeof setInterval> | undefined;
  private notifyEnabled = false;

  constructor(options: SessionOptions = {}) {
    this.engines = options.engines ?? realEngines;
    this.startRelay = options.startRelay ?? startHostRelay;
    this.documentWaitMs = options.documentWaitMs ?? 5_000;
    this.grantWaitMs = options.grantWaitMs ?? 250;
    this.problemLimit = options.problemLimit ?? 20;
    this.cursorRenewMs = options.cursorRenewMs;
    this.notify = options.notify;
  }

  hasSession(): boolean {
    return this.engine !== undefined;
  }

  async host(options: HostOptions): Promise<HostedSession> {
    return await this.mutating(() => this.openHost(options));
  }

  private async openHost(options: HostOptions): Promise<HostedSession> {
    this.assertFree('host');
    const given = options.serverUrl?.trim();
    const root = resolve(options.root);
    const walked = await enumerateGrant(root);
    this.listing.replace(walked.paths);
    let relay: HostRelay | undefined;
    if (given === undefined || given === '') {
      try {
        relay = await this.startRelay();
      } catch (error: unknown) {
        throw new SessionRefused('host-failed', sentence(error));
      }
    }
    const address = relay?.baseUrl ?? given ?? '';
    const base = sessionBase(address);
    if (base === undefined) {
      await relay?.stop();
      throw new SessionRefused(
        'not-a-server',
        masked(address, `not a session address: ${address}`, '[address]'),
      );
    }
    let engine: SessionEngine;
    try {
      engine = await this.engines.host({
        baseUrl: base,
        displayName: options.displayName,
        listing: this.listing,
      });
    } catch (error: unknown) {
      await relay?.stop();
      throw new SessionRefused(
        'host-failed',
        masked(address, sentence(error), '[address]'),
      );
    }
    this.adopt(
      engine,
      'host',
      root,
      walked.cut,
      options.publishCursor === true,
      options.notifyChanges === true,
    );
    this.relay = relay;
    const invite = engine.inviteUrl();
    if (invite === undefined) {
      await this.end();
      throw new SessionRefused('no-invite', 'the room came up without an invite to hand on');
    }
    return {
      roomId: engine.session().roomId,
      role: engine.session().role,
      inviteUrl: invite,
      pageUrl: pageLink(invite),
      paths: walked.paths,
      cut: walked.cut,
      participants: this.participants(),
    };
  }

  async join(options: JoinOptions): Promise<JoinedSession> {
    return await this.mutating(() => this.openJoin(options));
  }

  private async openJoin(options: JoinOptions): Promise<JoinedSession> {
    this.assertFree('join');
    const invite = options.invite.trim();
    let engine: SessionEngine;
    try {
      engine = await this.engines.join({ invite, displayName: options.displayName });
    } catch (error: unknown) {
      throw new SessionRefused('join-failed', masked(invite, sentence(error)));
    }
    this.adopt(
      engine,
      'guest',
      undefined,
      undefined,
      options.publishCursor === true,
      options.notifyChanges === true,
    );
    await this.settleGrant();
    const info = engine.session();
    const paths = this.grantedPaths();
    return {
      roomId: info.roomId,
      role: info.role,
      participants: this.participants(),
      paths,
      pathCount: paths.length,
    };
  }

  status(): SessionStatus {
    const engine = this.requireLive('reporting the session');
    const info = engine.session();
    return {
      mode: this.mode as Mode,
      live: this.live,
      roomId: info.roomId,
      role: info.role,
      participants: this.participants(),
      paths: this.grantedPaths(),
      cut: this.cut,
      documents: info.documents,
      problems: [...this.problems],
    };
  }

  async leave(): Promise<void> {
    this.sessionGeneration += 1;
    await this.mutating(() => this.end());
  }

  private async end(): Promise<void> {
    const engine = this.requireLive('leaving');
    const mode = this.mode;
    const relay = this.relay;
    this.relay = undefined;
    this.stopCursorRenewal();
    const published = this.cursor !== undefined;
    this.cursor = undefined;
    this.engine = undefined;
    this.mode = undefined;
    this.root = undefined;
    this.cut = undefined;
    this.live = false;
    this.problems.length = 0;
    this.seeding.clear();
    this.writing.clear();
    this.editing.clear();
    this.baseline.clear();
    this.notifyBaseline.clear();
    this.lastPeers.clear();
    this.pendingPeers = false;
    this.pendingListing = false;
    this.notifyLastAt.clear();
    this.notifyWindow = [];
    this.notifyEnabled = false;
    this.endWaits();
    try {
      if (published) {
        engine.setAwareness(null);
      }
      if (mode === 'host') {
        await engine.closeRoom();
      }
    } finally {
      try {
        await engine.disconnect();
      } finally {
        await relay?.stop();
      }
    }
  }

  grantedPaths(): readonly string[] {
    return [...this.requireLive('reading the grant').grantedPaths()];
  }

  participants(): readonly Participant[] {
    const engine = this.requireLive('listing the room');
    const aware = new Set<string>();
    const where = new Map<string, string>();
    const cursors = new Map<string, CursorPosition>();
    const indexByPath = new Map<string, (offset: number) => Position>();
    for (const presence of engine.presence()) {
      const peer: PeerInfo | undefined = presence.peer;
      const state = presence.state;
      if (peer === undefined || state === undefined) {
        continue;
      }
      aware.add(peer.peer_id);
      if (state.path === undefined) {
        continue;
      }
      where.set(peer.peer_id, state.path);
      if (state.selection === undefined) {
        continue;
      }
      const resolved = engine.resolveSelection(state.path, state.selection);
      if (resolved === undefined) {
        continue;
      }
      let index = indexByPath.get(state.path);
      if (index === undefined) {
        index = positionIndex(engine.text(state.path));
        indexByPath.set(state.path, index);
      }
      cursors.set(peer.peer_id, {
        path: state.path,
        anchor: index(resolved.anchor),
        head: index(resolved.head),
      });
    }
    const info = engine.session();
    const rows: Participant[] = [];
    const seen = new Set<string>();
    for (const peer of [info.peer, ...info.peers]) {
      if (seen.has(peer.peer_id)) {
        continue;
      }
      seen.add(peer.peer_id);
      const path = where.get(peer.peer_id);
      const cursor = cursors.get(peer.peer_id);
      rows.push({
        peerId: peer.peer_id,
        displayName: peer.display_name,
        role: peer.role,
        aware: aware.has(peer.peer_id),
        self: peer.peer_id === info.peer.peer_id,
        ...(path === undefined ? {} : { path }),
        ...(cursor === undefined ? {} : { cursor }),
      });
    }
    return rows;
  }

  async waitForChange(options: WaitOptions): Promise<WaitReport> {
    const watch = options.paths;
    const includeRoster = options.paths === undefined;
    const ready = this.takeChanges(watch, includeRoster);
    if (ready !== undefined) {
      return ready;
    }
    const watched = [...new Set(watch ?? this.defaultWatch())];
    return await new Promise<WaitReport>((settle, reject) => {
      let finished = false;
      let settling: NodeJS.Timeout | undefined;
      const finish = (report: WaitReport | undefined, error?: unknown): void => {
        if (finished) {
          return;
        }
        finished = true;
        if (settling !== undefined) {
          clearTimeout(settling);
        }
        clearTimeout(deadline);
        this.waiters.delete(wake);
        this.waitEnders.delete(end);
        if (report === undefined) {
          reject(error);
        } else {
          settle(report);
        }
      };
      const check = (fallback?: () => WaitReport): void => {
        try {
          const report = this.takeChanges(watch, includeRoster) ?? fallback?.();
          if (report !== undefined) {
            finish(report);
          }
        } catch (error) {
          finish(undefined, error);
        }
      };
      const wake = (): void => {
        if (settling !== undefined) {
          return;
        }
        settling = setTimeout(() => {
          settling = undefined;
          check();
        }, WAIT_SETTLE_MS);
      };
      const deadline = setTimeout(() => {
        check(() => ({ ...this.summary(watch ?? this.defaultWatch(), true, false), timeoutMs: options.timeoutMs }));
      }, options.timeoutMs);
      const end = (): void => {
        finish(this.endedReport(watched));
      };
      this.waiters.add(wake);
      this.waitEnders.add(end);
    });
  }

  async read(path: string): Promise<SharedText> {
    const engine = this.requireLive('reading a granted path');
    this.assertShared(path);
    await engine.open(path);
    let text: string;
    try {
      await this.awaitDocument(path);
      text = engine.text(path);
    } finally {
      await engine.close(path);
    }
    this.showCursor(path, 0);
    return { path, text };
  }

  async write(path: string, text: string): Promise<EditOutcome> {
    const wanted = toCrdt(text);
    if (overBound(wanted)) {
      throw new SessionRefused('too-large', `${path} is over the ${MAX_GRANT_FILE_BYTES} bytes a session carries`);
    }
    return await this.transform(path, () => wanted);
  }

  async edit(path: string, change: TextChange): Promise<EditOutcome> {
    return await this.transform(path, (replica) => {
      assertChange(change, replica.length);
      return applyChange(replica, change);
    });
  }

  async transform(path: string, next: (replica: string) => string): Promise<EditOutcome> {
    return await chain(this.editing, path, () => this.editNow(path, next));
  }

  private async editNow(path: string, next: (replica: string) => string): Promise<EditOutcome> {
    const engine = this.requireLive('editing a document');
    if (engine.session().role === 'viewer') {
      throw new SessionRefused(
        'read-only',
        `this seat holds ${path} in a room that seats it as a viewer, whose edits nobody else receives`,
      );
    }
    if (!isGrantedPath(path)) {
      throw new SessionRefused('not-granted', `${JSON.stringify(path)} is not a path the grant names`);
    }
    await engine.open(path);
    let wanted: string;
    let caret: number | undefined;
    try {
      await this.awaitDocument(path);
      const replica = engine.text(path);
      wanted = next(replica);
      if (hasLoneSurrogate(replica) || hasLoneSurrogate(wanted)) {
        throw new SessionRefused('bad-change', 'cannot diff text containing an unpaired UTF-16 surrogate');
      }
      if (overBound(wanted)) {
        throw new SessionRefused('too-large', `${path} would be over the ${MAX_GRANT_FILE_BYTES} bytes a session carries`);
      }
      const delta = diff(replica, wanted);
      if (delta.end > delta.start) {
        engine.delete(path, delta.start, delta.end - delta.start);
      }
      if (delta.text !== '') {
        engine.insert(path, delta.start, delta.text);
      }
      if (delta.start !== delta.end || delta.text !== '') {
        caret = delta.start + delta.text.length;
      }
    } finally {
      await engine.close(path);
    }
    if (caret !== undefined) {
      this.showCursor(path, caret);
    }
    this.baseline.set(path, wanted);
    return { path, length: wanted.length, disk: await this.keepWorkingCopy(path, wanted) };
  }

  async rename(displayName: string): Promise<void> {
    await this.requireLive('renaming this seat').rename(displayName);
  }

  inviteUrl(): string | undefined {
    return this.requireLive('asking for the invite').inviteUrl();
  }

  private assertFree(what: 'host' | 'join'): void {
    const engine = this.engine;
    if (engine === undefined) {
      return;
    }
    const info = engine.session();
    throw new SessionRefused(
      'busy',
      `${what} was asked for while this process is already ${this.mode} of room ${info.roomId}: leave that session first`,
    );
  }

  private adopt(
    engine: SessionEngine,
    mode: Mode,
    root: string | undefined,
    cut: GrantCut | undefined,
    publishCursor: boolean,
    notifyChanges: boolean,
  ): void {
    this.engine = engine;
    this.mode = mode;
    this.root = root;
    this.cut = cut;
    this.live = true;
    this.problems.length = 0;
    this.seeding.clear();
    this.writing.clear();
    this.editing.clear();
    this.stopCursorRenewal();
    this.cursorEnabled = publishCursor;
    this.cursor = undefined;
    this.baseline.clear();
    this.notifyBaseline.clear();
    this.pendingPeers = false;
    this.pendingListing = false;
    this.notifyLastAt.clear();
    this.notifyWindow = [];
    this.notifyEnabled = notifyChanges;
    this.lastPeers = new Map(engine.session().peers.map((peer) => [peer.peer_id, peer.display_name]));
    engine.on((event) => {
      this.noteEvent(event);
    });
  }

  private showCursor(path: string, at: number): void {
    if (!this.cursorEnabled) {
      return;
    }
    const engine = this.engine;
    if (engine === undefined) {
      return;
    }
    this.cursor = { path, at };
    engine.setSelection(path, { anchor: at, head: at });
    this.armCursorRenewal();
  }

  private armCursorRenewal(): void {
    if (this.cursorTimer !== undefined) {
      return;
    }
    const timer = setInterval(() => {
      const engine = this.engine;
      const cursor = this.cursor;
      if (engine !== undefined && cursor !== undefined) {
        engine.setSelection(cursor.path, { anchor: cursor.at, head: cursor.at });
      }
    }, this.renewalMs());
    timer.unref();
    this.cursorTimer = timer;
  }

  private stopCursorRenewal(): void {
    if (this.cursorTimer !== undefined) {
      clearInterval(this.cursorTimer);
      this.cursorTimer = undefined;
    }
  }

  private renewalMs(): number {
    if (this.cursorRenewMs !== undefined) {
      return this.cursorRenewMs;
    }
    const room = this.engine?.session().keepalive.awareness_renew_ms;
    return typeof room === 'number' && room > 0 ? room : DEFAULT_CURSOR_RENEW_MS;
  }

  private requireLive(what: string): SessionEngine {
    const engine = this.engine;
    if (engine === undefined) {
      throw new SessionRefused(
        'no-session',
        `${what} needs a live session and there is none: host a folder or join an invite first`,
      );
    }
    return engine;
  }

  private noteEvent(event: EngineEvent): void {
    switch (event.type) {
      case 'reconnecting':
      case 'disconnected':
      case 'roomGone':
        this.live = false;
        this.wakeWaiters();
        break;
      case 'documentChanged': {
        this.live = true;
        void this.applyFromRoom(event.path);
        try {
          this.recordDocument(event.path);
        } catch (error: unknown) {
          this.note(event.path, 'room-error', `recording the change to ${event.path} failed: ${sentence(error)}`);
          this.wakeWaiters();
        }
        break;
      }
      case 'documentsChanged':
        this.live = true;
        void this.seedRoom(event.documents);
        break;
      case 'grantChanged':
        this.live = true;
        this.pendingListing = true;
        this.wakeWaiters();
        break;
      case 'peersChanged': {
        this.live = true;
        try {
          this.recordPeers(event.peers);
        } catch (error: unknown) {
          this.note(undefined, 'room-error', `recording the room's peers failed: ${sentence(error)}`);
          this.wakeWaiters();
        }
        break;
      }
      case 'presenceChanged':
      case 'hostAttached':
        this.live = true;
        break;
      case 'sessionError':
        this.note(
          undefined,
          'room-error',
          `the room refused something with no request to attach it to: ${event.code} ${event.message}`,
        );
        break;
      case 'hostDetached':
        break;
    }
  }

  private async applyFromRoom(path: string): Promise<void> {
    await this.serialized(path, async () => {
      const engine = this.engine;
      const root = this.root;
      if (engine === undefined || root === undefined) {
        return;
      }
      try {
        const current = await readGrantedFile(root, path);
        if (current.kind === 'refused') {
          this.note(path, current.cause, `the room changed ${path}, which this folder will not resolve`);
          return;
        }
        // text() is '' for a missing document and for an empty one. has()
        // separates them, or a missing document would empty the file.
        if (!engine.has(path)) {
          this.note(
            path,
            'no-document',
            `the room changed ${path} and this replica holds no document for it, so the folder was left alone`,
          );
          return;
        }
        const text = engine.text(path);
        if (current.text === text) {
          return;
        }
        await writeWorkingCopy(root, path, text);
      } catch (error: unknown) {
        this.note(path, 'write-failed', `the room changed ${path} and writing it failed: ${sentence(error)}`);
      }
    });
  }

  private serialized<T>(path: string, work: () => Promise<T>): Promise<T> {
    return chain(this.writing, path, work);
  }

  private mutating<T>(work: () => Promise<T>): Promise<T> {
    return chain(this.mutations, '', work);
  }

  private async seedRoom(documents: readonly string[]): Promise<void> {
    const granted = new Set(this.grantedPaths());
    const generation = this.sessionGeneration;
    for (const path of documents) {
      if (generation !== this.sessionGeneration) {
        return;
      }
      try {
        await this.seedDocument(path, true, granted, generation);
      } catch (error: unknown) {
        this.note(path, causeOf(error), `the room holds ${path} and this host could not seed it: ${sentence(error)}`);
      }
    }
  }

  private async seedDocument(
    path: string,
    fromRoom: boolean,
    granted?: ReadonlySet<string>,
    generation?: number,
  ): Promise<void> {
    const engine = this.requireLive('seeding a document');
    const root = this.root;
    if (root === undefined || engine.has(path)) {
      return;
    }
    if (generation !== undefined && generation !== this.sessionGeneration) {
      return;
    }
    if (fromRoom && !(granted ?? new Set(this.grantedPaths())).has(path)) {
      throw new SessionRefused(
        'not-granted',
        `${path} is not in the room's listing, so this host will not seed it from its folder`,
      );
    }
    const inFlight = this.seeding.get(path);
    if (inFlight !== undefined) {
      await inFlight;
      return;
    }
    const seed = this.readAndSeed(engine, root, path);
    this.seeding.set(path, seed);
    try {
      await seed;
    } finally {
      if (this.seeding.get(path) === seed) {
        this.seeding.delete(path);
      }
    }
  }

  private async readAndSeed(engine: SessionEngine, root: string, path: string): Promise<void> {
    const read = await readGrantedFile(root, path);
    if (read.kind === 'refused') {
      throw new SessionRefused(read.cause, `${path} is in the room's open set and the grant will not read it`);
    }
    if (engine.has(path)) {
      return;
    }
    engine.insert(path, 0, toCrdt(read.text));
    this.baseline.set(path, engine.text(path));
  }

  private async awaitDocument(path: string): Promise<void> {
    const engine = this.requireLive('waiting for a document');
    if (this.mode === 'host') {
      await this.seedDocument(path, false);
    }
    if (engine.has(path)) {
      return;
    }
    if (!(await this.awaitSeat())) {
      throw new SessionRefused(
        'timed-out',
        `no state has committed this seat within ${this.seatWaitMs()} ms, so nothing this seat publishes has reached the room and ${path} was never asked for: a host may take its own awareness_renew_ms to answer an announcement`,
      );
    }
    const arrived = await this.until(() => this.engine?.has(path) === true, this.documentWaitMs);
    if (!arrived) {
      const open = engine.session().documents;
      throw new SessionRefused(
        'timed-out',
        `no text for ${path} arrived within ${this.documentWaitMs} ms: the room's open set is ${open.length === 0 ? 'empty' : open.join(', ')}`,
      );
    }
  }

  // An uncommitted seat publishes nothing, holds included. Ask for a
  // document only after commit.
  private async awaitSeat(): Promise<boolean> {
    if (this.seatCommitted()) {
      return true;
    }
    return await this.until(() => this.seatCommitted(), this.seatWaitMs());
  }

  private seatCommitted(): boolean {
    return this.engine?.appliedRole() !== undefined;
  }

  private seatWaitMs(): number {
    const renew = this.engine?.session().keepalive.awareness_renew_ms;
    return typeof renew === 'number' && renew > 0 ? renew + SEAT_MARGIN_MS : this.documentWaitMs;
  }

  private async keepWorkingCopy(path: string, text: string): Promise<EditOutcome['disk']> {
    const root = this.root;
    if (root === undefined) {
      return 'none';
    }
    return this.serialized(path, async () => {
      const engine = this.engine;
      const wanted = engine !== undefined && engine.has(path) ? engine.text(path) : text;
      try {
        const current = await readGrantedFile(root, path);
        if (current.kind === 'refused') {
          this.note(path, current.cause, `${path} holds the edit in the room and this folder would not resolve it`);
          return 'refused';
        }
        if (current.text === wanted) {
          return 'unchanged';
        }
        await writeWorkingCopy(root, path, wanted);
        return 'written';
      } catch (error: unknown) {
        this.note(path, 'write-failed', `${path} holds the edit in the room and writing it failed: ${sentence(error)}`);
        return 'refused';
      }
    });
  }

  private assertShared(path: string): void {
    if (!isGrantedPath(path)) {
      throw new SessionRefused('not-granted', `${JSON.stringify(path)} is not a path the grant names`);
    }
    if (!this.grantedPaths().includes(path)) {
      throw new SessionRefused(
        'not-granted',
        `${path} is not in the room's listing, so there is no shared text for it here`,
      );
    }
  }

  private async until(holds: () => boolean, ms: number): Promise<boolean> {
    if (holds()) {
      return true;
    }
    const engine = this.requireLive('waiting');
    return await new Promise<boolean>((settle) => {
      let finished = false;
      const finish = (value: boolean): void => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(deadline);
        clearInterval(poll);
        off();
        settle(value);
      };
      const off = engine.on(() => {
        if (holds()) {
          finish(true);
        }
      });
      const poll = setInterval(() => {
        if (holds()) {
          finish(true);
        }
      }, POLL_MS);
      const deadline = setTimeout(() => {
        finish(holds());
      }, ms);
    });
  }

  private async settleGrant(): Promise<void> {
    const engine = this.requireLive('settling the grant');
    const info = engine.session();
    if (info.role === 'host' || info.documents.length > 0 || engine.grantedPaths().length > 0) {
      return;
    }
    const arrived = await this.until(
      () => (this.engine?.grantedPaths().length ?? 0) > 0,
      this.grantWaitMs,
    );
    if (!arrived) {
      this.note(
        undefined,
        'timed-out',
        `no listing arrived within ${this.grantWaitMs} ms, which an empty folder and one still on its way both look like here: this replica holds ${engine.grantedPaths().length} granted path(s)`,
      );
    }
  }

  private recordDocument(path: string): void {
    const engine = this.engine;
    if (this.notifyEnabled && this.notify !== undefined && engine !== undefined && engine.has(path)) {
      const current = engine.text(path);
      const before = this.notifyBaseline.get(path) ?? this.baseline.get(path);
      if (before === undefined) {
        if (hasLoneSurrogate(current)) {
          this.note(path, 'bad-change', 'cannot report text containing an unpaired UTF-16 surrogate');
        } else {
          this.notifyBaseline.set(path, current);
          this.emitDocument(path, current.length, [], false, true);
        }
      } else {
        const hunk = renderHunk(before, current);
        if (hunk.refusal !== undefined) {
          this.note(path, 'bad-change', hunk.refusal);
        } else {
          this.notifyBaseline.set(path, current);
          if (hunk.lines.length > 0) {
            this.emitDocument(path, current.length, hunk.lines, hunk.truncated, false);
          }
        }
      }
    }
    this.wakeWaiters();
  }

  private emitDocument(
    path: string,
    length: number,
    hunk: readonly string[],
    truncated: boolean,
    appeared: boolean,
  ): void {
    const notify = this.notify;
    if (notify === undefined) {
      return;
    }
    const now = Date.now();
    const last = this.notifyLastAt.get(path);
    if (last !== undefined && now - last < NOTIFY_PER_PATH_MS) {
      return;
    }
    this.notifyWindow = this.notifyWindow.filter((at) => now - at < NOTIFY_WINDOW_MS);
    if (this.notifyWindow.length >= NOTIFY_MAX_PER_WINDOW) {
      return;
    }
    this.notifyLastAt.set(path, now);
    this.notifyWindow.push(now);
    notify({ kind: 'document', path, length, hunk: hunk.slice(0, MAX_HUNK_LINES), truncated, appeared });
  }

  private recordPeers(peers: readonly PeerInfo[]): void {
    const now = new Map(peers.map((peer) => [peer.peer_id, peer.display_name]));
    const joined = [...now].filter(([id]) => !this.lastPeers.has(id));
    const left = [...this.lastPeers].filter(([id]) => !now.has(id));
    this.lastPeers = now;
    if (joined.length === 0 && left.length === 0) {
      return;
    }
    this.pendingPeers = true;
    if (this.notifyEnabled && this.notify !== undefined) {
      this.notify({
        kind: 'peers',
        joined: joined.slice(0, NOTIFY_MAX_NAMES).map(([, name]) => name),
        left: left.slice(0, NOTIFY_MAX_NAMES).map(([, name]) => name),
      });
    }
    this.wakeWaiters();
  }

  private takeChanges(
    watch: readonly string[] | undefined,
    includeRoster: boolean,
  ): WaitReport | undefined {
    const engine = this.requireLive('waiting for a change');
    const watched = [...new Set(watch ?? this.defaultWatch())];
    const changes: PathChange[] = [];
    const committed: string[] = [];
    let bytes = 0;
    let omitted = 0;
    for (const path of watched) {
      const change = this.changeFor(path, engine);
      if (change === undefined) {
        continue;
      }
      const size = sizeOfChange(change);
      if (changes.length > 0 && bytes + size > MAX_REPORT_BYTES) {
        omitted += 1;
        continue;
      }
      changes.push(change);
      bytes += size;
      committed.push(path);
    }
    const peers = includeRoster && this.pendingPeers;
    const listing = includeRoster && this.pendingListing;
    if (changes.length === 0 && !peers && !listing) {
      return this.live ? undefined : this.summary(watched, false, true);
    }
    const info = engine.session();
    for (const path of committed) {
      if (engine.has(path)) {
        this.baseline.set(path, engine.text(path));
      } else {
        this.baseline.delete(path);
      }
    }
    if (peers) {
      this.pendingPeers = false;
    }
    if (listing) {
      this.pendingListing = false;
    }
    return {
      changes,
      peersChanged: peers,
      listingChanged: listing,
      timedOut: false,
      ended: false,
      omitted,
      watched: watched.length,
      documents: info.documents.length,
      participants: participantCount(info),
      timeoutMs: 0,
    };
  }

  private changeFor(path: string, engine: SessionEngine): PathChange | undefined {
    const before = this.baseline.get(path);
    if (!engine.has(path)) {
      return before === undefined
        ? undefined
        : { path, kind: 'disappeared', length: 0, hunk: [], truncated: false };
    }
    const after = engine.text(path);
    if (before === undefined) {
      if (hasLoneSurrogate(after)) {
        throw new SessionRefused('bad-change', `${path}: cannot report text containing an unpaired UTF-16 surrogate`);
      }
      return { path, kind: 'appeared', length: after.length, hunk: [], truncated: false };
    }
    const hunk = renderHunk(before, after);
    if (hunk.refusal !== undefined) {
      throw new SessionRefused('bad-change', `${path}: ${hunk.refusal}`);
    }
    if (hunk.lines.length === 0) {
      return undefined;
    }
    return { path, kind: 'changed', length: after.length, hunk: hunk.lines, truncated: hunk.truncated };
  }

  private defaultWatch(): readonly string[] {
    const engine = this.requireLive('waiting for a change');
    return [
      ...new Set([...engine.grantedPaths(), ...engine.session().documents, ...this.baseline.keys()]),
    ];
  }

  private summary(watched: readonly string[], timedOut: boolean, ended: boolean): WaitReport {
    const engine = this.requireLive('waiting for a change');
    const info = engine.session();
    return {
      changes: [],
      peersChanged: false,
      listingChanged: false,
      timedOut,
      ended,
      omitted: 0,
      watched: watched.length,
      documents: info.documents.length,
      participants: participantCount(info),
      timeoutMs: 0,
    };
  }

  private wakeWaiters(): void {
    for (const wake of [...this.waiters]) {
      wake();
    }
  }

  endWaits(): void {
    for (const end of [...this.waitEnders]) {
      end();
    }
    this.waitEnders.clear();
  }

  private endedReport(watched: readonly string[]): WaitReport {
    return {
      changes: [],
      peersChanged: false,
      listingChanged: false,
      timedOut: false,
      ended: true,
      omitted: 0,
      watched: watched.length,
      documents: 0,
      participants: 0,
      timeoutMs: 0,
    };
  }

  private note(path: string | undefined, cause: SessionRefusal, message: string): void {
    this.problems.push({ path, cause, message });
    while (this.problems.length > this.problemLimit) {
      this.problems.shift();
    }
  }
}

const POLL_MS = 20;

const WAIT_SETTLE_MS = 50;

export const MAX_REPORT_BYTES = 16 * 1024;

const NOTIFY_PER_PATH_MS = 500;

const NOTIFY_MAX_PER_WINDOW = 20;
const NOTIFY_WINDOW_MS = 1_000;

const NOTIFY_MAX_NAMES = 8;

function sizeOfChange(change: PathChange): number {
  let total = Buffer.byteLength(change.path, 'utf8') + 1;
  for (const line of change.hunk) {
    total += Buffer.byteLength(line, 'utf8') + 1;
  }
  return total;
}

function participantCount(info: SessionInfo): number {
  const seen = new Set<string>();
  seen.add(info.peer.peer_id);
  for (const peer of info.peers) {
    seen.add(peer.peer_id);
  }
  return seen.size;
}

const SEAT_MARGIN_MS = 1_000;

const DEFAULT_CURSOR_RENEW_MS = 15_000;

function assertChange(change: TextChange, length: number): void {
  const fits =
    Number.isInteger(change.start) &&
    Number.isInteger(change.end) &&
    change.start >= 0 &&
    change.end >= change.start &&
    change.end <= length;
  if (!fits) {
    throw new SessionRefused(
      'bad-change',
      `a change of [${change.start}, ${change.end}) does not fit the ${length} code units the replica holds`,
    );
  }
}

function overBound(text: string): boolean {
  return text.length > MAX_GRANT_FILE_BYTES || Buffer.byteLength(text, 'utf8') > MAX_GRANT_FILE_BYTES;
}

async function writeWorkingCopy(root: string, path: string, text: string): Promise<void> {
  if (overBound(text)) {
    throw new SessionRefused('too-large', `${path} is over the ${MAX_GRANT_FILE_BYTES} bytes a session carries`);
  }
  const written = await writeGrantedFile(root, path, text);
  if (written.kind === 'refused') {
    throw new SessionRefused(
      written.cause,
      `${JSON.stringify(path)} is not a file this folder will write`,
    );
  }
}

function causeOf(error: unknown): SessionRefusal {
  return error instanceof SessionRefused ? error.code : 'missing';
}

function sentence(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Invite fragments are room keys. Strip them from errors that may be logged.
function masked(secret: string, text: string, placeholder = '[invite]'): string {
  return secret === '' ? text : text.split(secret).join(placeholder);
}
