import { resolve } from 'node:path';

import { PeerEngine } from '../vendor/bridge/index.ts';
import {
  MAX_GRANT_FILE_BYTES, applyChange, isGrantedPath, toCrdt, } from '../vendor/bridge/index.ts';
import type { Engine, TextChange } from '../vendor/bridge/index.ts';
import { hasLoneSurrogate } from '../vendor/bridge/editing.ts';
import { sessionBase } from '../vendor/engine/index.ts';
import type { EngineEvent, PeerInfo, Role, SessionInfo } from '../vendor/engine/index.ts';
import { fastDiff, positionIndex, renderHunk } from './changes.ts';
import type { Position } from './changes.ts';
import { enumerateGrant, readGrantedFile, writeGrantedFile } from './grant.ts';
import type { GrantCut } from './grant.ts';
import { startHostRelay } from './host-relay.ts';
import type { HostRelay } from './host-relay.ts';
import { pageLink } from './invite.ts';

export type SessionRefusal =
  | 'busy' | 'no-session' | 'not-a-server' | 'join-failed' | 'host-failed' | 'no-invite' | 'not-granted'
  | 'missing' | 'not-a-file' | 'too-large' | 'binary' | 'read-only' | 'bad-change' | 'room-error'
  | 'write-failed' | 'timed-out' | 'no-document';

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
  grantedPaths(): string[];
}

export interface HostEngineOptions { readonly baseUrl: string; readonly displayName: string; readonly listing: SessionListing; }

export interface JoinEngineOptions { readonly invite: string; readonly displayName: string; }

export interface EngineFactory {
  host(options: HostEngineOptions): Promise<SessionEngine>;
  join(options: JoinEngineOptions): Promise<SessionEngine>;
}

export const realEngines: EngineFactory = {
  host: (options: HostEngineOptions) => PeerEngine.host({
      baseUrl: options.baseUrl, displayName: options.displayName, listing: options.listing, }),
  join: (options: JoinEngineOptions) =>
    PeerEngine.join({ invite: options.invite, displayName: options.displayName }), };

export type RelayStarter = () => Promise<HostRelay>;

export type Mode = 'host' | 'guest';

export interface Participant {
  readonly peerId: string; readonly displayName: string; readonly role: Role; readonly aware: boolean;
  readonly self: boolean; readonly path?: string; readonly cursor?: CursorPosition;
}

export interface CursorPosition { readonly path: string; readonly anchor: Position; readonly head: Position; }

export interface SessionProblem { readonly path: string | undefined; readonly cause: SessionRefusal; readonly message: string; }

export interface SessionStatus {
  readonly mode: Mode; readonly live: boolean; readonly roomId: string; readonly role: Role;
  readonly participants: readonly Participant[]; readonly paths: readonly string[];
  readonly cut: GrantCut | undefined; readonly documents: readonly string[];
  readonly problems: readonly SessionProblem[];
}

export interface HostedSession {
  readonly roomId: string; readonly role: Role; readonly inviteUrl: string; readonly pageUrl: string;
  readonly paths: readonly string[]; readonly cut: GrantCut | undefined;
  readonly participants: readonly Participant[];
}

export interface JoinedSession {
  readonly roomId: string; readonly role: Role; readonly participants: readonly Participant[];
  readonly paths: readonly string[]; readonly pathCount: number;
}

export interface HostOptions {
  readonly root: string; readonly serverUrl?: string; readonly displayName: string;
  readonly publishCursor?: boolean; readonly notifyChanges?: boolean;
}

export interface JoinOptions {
  readonly invite: string; readonly displayName: string; readonly publishCursor?: boolean;
  readonly notifyChanges?: boolean;
}

export interface SharedText { readonly path: string; readonly text: string; }

export interface EditOutcome {
  readonly path: string; readonly length: number; readonly disk: 'none' | 'written' | 'unchanged' | 'refused';
}

export interface PathChange {
  readonly path: string; readonly kind: 'changed' | 'appeared' | 'disappeared'; readonly length: number;
  readonly hunk: readonly string[]; readonly truncated: boolean;
}

export interface WaitReport {
  readonly changes: readonly PathChange[]; readonly peersChanged: boolean; readonly listingChanged: boolean;
  readonly timedOut: boolean; readonly ended: boolean; readonly omitted: number; readonly watched: number;
  readonly documents: number; readonly participants: number; readonly timeoutMs: number;
}

export interface WaitOptions { readonly paths?: readonly string[] | undefined; readonly timeoutMs: number; }

export type Activity = | {
      readonly kind: 'document';
      readonly path: string;
      readonly length: number;
      readonly hunk: readonly string[];
      readonly truncated: boolean;
      readonly appeared: boolean;
    } | {
      readonly kind: 'peers';
      readonly joined: readonly string[];
      readonly left: readonly string[];
    };

export type ActivityListener = (activity: Activity) => void;

export interface SessionOptions {
  readonly engines?: EngineFactory; readonly startRelay?: RelayStarter; readonly documentWaitMs?: number;
  readonly grantWaitMs?: number; readonly problemLimit?: number; readonly cursorRenewMs?: number;
  readonly notify?: ActivityListener;
}

function makeListing(): SessionListing {
  let paths: readonly string[] = [];
  return {
    current: () => [...paths], replace: (next) => {
      paths = [...next];
    }, };
}

function chain<T>(map: Map<string, Promise<void>>, path: string, work: () => Promise<T>): Promise<T> {
  const previous = map.get(path) ?? Promise.resolve();
  const next = previous.then(work, work);
  const settled: Promise<void> = next.then(() => undefined, () => undefined);
  map.set(path, settled);
  void settled.then(() => {
    if (map.get(path) === settled) map.delete(path);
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
  private readonly listing = makeListing();
  private readonly problems: SessionProblem[] = [];
  private readonly seeding = new Map<string, Promise<void>>();
  private readonly writing = new Map<string, Promise<void>>();
  private readonly editing = new Map<string, Promise<void>>();
  private readonly mutations = new Map<string, Promise<void>>();
  private readonly baseline = new Map<string, string>();
  private readonly notifyBaseline = new Map<string, string>();
  private readonly notifyGone = new Set<string>();
  private listingSet = new Set<string>();
  private lastPeers = new Map<string, string>();
  private pendingPeers = false;
  private pendingListing = false;
  private readonly waiters = new Set<() => void>();
  private readonly waitEnders = new Set<() => void>();
  private readonly notifyLastAt = new Map<string, number>();
  private notifyWindow: number[] = [];
  private readonly notifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // The granted listing as last read from the engine, in the three shapes its readers need.
  private listingCache:
    | { readonly paths: readonly string[]; readonly set: ReadonlySet<string>; readonly sorted: readonly string[] }
    | undefined;
  // The default watch set, cached against watchGeneration (see takeChanges).
  private watchCache:
    | { readonly generation: number; readonly paths: readonly string[]; readonly set: ReadonlySet<string> }
    | undefined;
  private watchGeneration = 0;
  private readonly dirtyPaths = new Set<string>();
  private readonly sweptPaths = new Set<string>();
  private sweptGeneration = -1;
  // Paths whose watermark this seat set itself: examined on every check until an
  // event-driven examination aligns them (the facade cache is not updated by own inserts,
  // so a remote revert to the cached text emits no documentChanged).
  private readonly unverifiedPaths = new Set<string>();
  private engine: SessionEngine | undefined;
  private mode: Mode | undefined;
  private root: string | undefined;
  private cut: GrantCut | undefined;
  private live = false;
  private roomGone = false;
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
    this.problemLimit = Math.max(0, options.problemLimit ?? 20);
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
        throw new SessionRefused('host-failed', errorText(error));
      }
    }
    const address = relay?.baseUrl ?? given ?? '';
    const base = sessionBase(address);
    if (base === undefined) {
      await relay?.stop();
      throw new SessionRefused('not-a-server', masked(address, `not a session address: ${address}`, '[address]'));
    }
    let engine: SessionEngine;
    try {
      engine = await this.engines.host({
        baseUrl: base, displayName: options.displayName, listing: this.listing, });
    } catch (error: unknown) {
      await relay?.stop();
      throw new SessionRefused('host-failed', masked(address, errorText(error), '[address]'));
    }
    // The relay is assigned before adoption, so ending a half-adopted session stops it too.
    this.relay = relay;
    try {
      this.adopt(engine, {
        mode: 'host',
        root,
        cut: walked.cut,
        publishCursor: options.publishCursor === true,
        notifyChanges: options.notifyChanges === true,
        listingPaths: walked.paths,
      });
      const invite = engine.inviteUrl();
      if (invite === undefined) {
        await this.end();
        throw new SessionRefused('no-invite', 'the room came up without an invite to hand on');
      }
      const info = engine.session();
      return {
        roomId: info.roomId,
        role: info.role,
        inviteUrl: invite,
        pageUrl: pageLink(invite),
        paths: walked.paths,
        cut: walked.cut,
        participants: this.participantsWith(engine, info),
      };
    } catch (error: unknown) {
      if (error instanceof SessionRefused && error.code === 'no-invite') {
        throw error;
      }
      // A fault from adoption onward must not leave a half-adopted session (and its relay)
      // behind a failed call: ending it is the failed host's cleanup.
      await this.end().catch(() => undefined);
      throw new SessionRefused('host-failed', masked(address, errorText(error), '[address]'));
    }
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
      throw new SessionRefused('join-failed', masked(invite, errorText(error)));
    }
    try {
      this.adopt(engine, {
        mode: 'guest',
        publishCursor: options.publishCursor === true,
        notifyChanges: options.notifyChanges === true,
      });
      await this.settleGrant();
      const info = engine.session();
      const paths = this.grantedPaths();
      return {
        roomId: info.roomId, role: info.role, participants: this.participants(), paths, pathCount: paths.length, };
    } catch (error: unknown) {
      await this.end().catch(() => undefined);
      if (error instanceof SessionRefused) throw error;
      throw new SessionRefused('join-failed', masked(invite, errorText(error)));
    }
  }

  status(): SessionStatus {
    const engine = this.requireLive('reporting the session');
    const info = engine.session();
    return {
      mode: this.mode as Mode, live: this.live, roomId: info.roomId, role: info.role,
      participants: this.participantsWith(engine, info), paths: this.grantedPaths(), cut: this.cut, documents: info.documents,
      problems: [...this.problems], };
  }

  async leave(): Promise<void> {
    this.sessionGeneration += 1;
    await this.mutating(() => this.end());
  }

  private async end(): Promise<void> {
    const engine = this.requireLive('leaving');
    this.sessionGeneration += 1;
    const mode = this.mode;
    const relay = this.relay;
    this.relay = undefined;
    const published = this.cursor !== undefined;
    this.resetSessionState();
    this.engine = undefined;
    this.mode = undefined;
    this.root = undefined;
    this.cut = undefined;
    this.live = false;
    this.notifyEnabled = false;

    this.endWaits();
    try {
      if (published) {

        engine.setAwareness(null);
      }
      if (mode === 'host') await engine.closeRoom();
    } finally {
      try {
        await engine.disconnect();
      } finally {
        await relay?.stop();
      }
    }
  }

  private listingView(): {
    readonly paths: readonly string[];
    readonly set: ReadonlySet<string>;
    readonly sorted: readonly string[];
  } {
    if (this.listingCache === undefined) {
      const paths = this.requireLive('reading the grant').grantedPaths();
      this.listingCache = { paths, set: new Set(paths), sorted: [...paths].sort() };
    }
    return this.listingCache;
  }

  grantedPaths(): readonly string[] {
    return [...this.listingView().paths];
  }

  /**
   * The granted listing sorted, for a caller that answers from it in order. The array is
   * shared with the cache: read and slice it, never mutate it.
   */
  sortedGrantedPaths(): readonly string[] {
    return this.listingView().sorted;
  }

  participants(): readonly Participant[] {
    const engine = this.requireLive('listing the room');
    return this.participantsWith(engine, engine.session());
  }

  /** {@link participants} against a session snapshot the caller already took in the same breath. */
  private participantsWith(engine: SessionEngine, info: SessionInfo): readonly Participant[] {
    const found = new Map<string, { path?: string; cursor?: CursorPosition }>();
    const indexByPath = new Map<string, (offset: number) => Position>();
    let sharedPath: string | undefined;
    let sharedIndex: ((offset: number) => Position) | undefined;
    for (const presence of engine.presence()) {
      const peer: PeerInfo | undefined = presence.peer;
      const state = presence.state;
      if (peer === undefined || state === undefined) continue;
      const path = state.path;
      let cursor: CursorPosition | undefined;
      if (path !== undefined && state.selection !== undefined) {
        const resolved = engine.resolveSelection(path, state.selection);
        if (resolved !== undefined) {
          let index: ((offset: number) => Position) | undefined =
            path === sharedPath ? sharedIndex : indexByPath.get(path);
          if (index === undefined) {
            index = positionIndex(engine.text(path));
            indexByPath.set(path, index);
          }
          sharedPath = path;
          sharedIndex = index;
          cursor = { path, anchor: index(resolved.anchor), head: index(resolved.head) };
        }
      }
      found.set(peer.peer_id, {
        ...(path === undefined ? {} : { path }),
        ...(cursor === undefined ? {} : { cursor }),
      });
    }
    const rows: Participant[] = [];
    const seen = new Set<string>();
    const addRow = (peer: PeerInfo): void => {
      if (seen.has(peer.peer_id)) return;
      seen.add(peer.peer_id);
      const entry = found.get(peer.peer_id);
      rows.push({
        peerId: peer.peer_id, displayName: peer.display_name, role: peer.role, aware: entry !== undefined,
        self: peer.peer_id === info.peer.peer_id, ...(entry?.path === undefined ? {} : { path: entry.path }),
        ...(entry?.cursor === undefined ? {} : { cursor: entry.cursor }), });
    };
    addRow(info.peer);
    for (const peer of info.peers) addRow(peer);
    return rows;
  }

  async waitForChange(options: WaitOptions): Promise<WaitReport> {
    const watch = options.paths;
    const includeRoster = options.paths === undefined;
    const ready = this.takeChanges(watch, includeRoster);
    if (ready !== undefined) return ready;
    const watched = watch === undefined ? this.defaultWatch() : [...new Set(watch)];
    return await new Promise<WaitReport>((settle, reject) => {
      let finished = false;
      let settling: NodeJS.Timeout | undefined;
      const finish = (report: WaitReport | undefined, error?: unknown): void => {
        if (finished) return;
        finished = true;
        if (settling !== undefined) clearTimeout(settling);
        clearTimeout(deadline);
        this.waiters.delete(wake);
        this.waitEnders.delete(end);
        if (report === undefined) {
          reject(error);
        } else {
          settle(report);
        }
      };
      const check = (fallback?: () => WaitReport, examineAll = false): void => {
        try {
          const report = this.takeChanges(watch, includeRoster, examineAll) ?? fallback?.();
          if (report !== undefined) finish(report);
        } catch (error) {
          finish(undefined, error);
        }
      };

      const wake = (): void => {
        if (settling !== undefined) return;
        settling = setTimeout(() => {
          settling = undefined;
          check();
        }, WAIT_SETTLE_MS);
      };
      const deadline = setTimeout(() => {

        check(() => this.report(watch ?? this.defaultWatch(), { timedOut: true, timeoutMs: options.timeoutMs }, this.engine?.session()), true);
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
    const generation = this.sessionGeneration;
    this.assertShared(path);
    await engine.open(path);
    let text: string;
    try {
      await this.awaitDocument(path);
      if (generation !== this.sessionGeneration || this.engine !== engine) {
        throw new SessionRefused('no-session', `reading ${path} outlived the session it started in`);
      }
      text = engine.text(path);
    } finally {
      await engine.close(path);
    }
    this.showCursor(path, 0, engine, generation);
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
    const generation = this.sessionGeneration;
    return await chain(this.editing, path, () => this.editNow(path, next, generation));
  }

  private async editNow(
    path: string,
    next: (replica: string) => string,
    generation: number,
  ): Promise<EditOutcome> {
    if (generation !== this.sessionGeneration) {
      throw new SessionRefused('no-session', `editing ${path} outlived the session it started in`);
    }
    const engine = this.requireLive('editing a document');
    // Settle an uncommitted seat first: it may yet resolve as a viewer, and the
    // engine discards speculative edits then, after this server already published.
    if (engine.appliedRole() === undefined) {
      if (!(await this.awaitSeat(engine))) {
        throw new SessionRefused('timed-out',
          `no state has committed this seat within ${this.seatWaitMs(engine)} ms, so whether it may edit ${path} is not known yet`);
      }
      if (generation !== this.sessionGeneration || this.engine !== engine) {
        throw new SessionRefused('no-session', `editing ${path} outlived the session it started in`);
      }
    }
    if (engine.appliedRole() === 'viewer') {
      throw new SessionRefused('read-only',
        `this seat holds ${path} in a room that seats it as a viewer, whose edits nobody else receives`);
    }
    this.assertGrantPath(path);
    if (!this.listingSet.has(path)) {
      await this.until(() => this.listingSet.has(path), this.grantWaitMs);
    }
    if (generation !== this.sessionGeneration || this.engine !== engine) {
      throw new SessionRefused('no-session', `editing ${path} outlived the session it started in`);
    }
    if (!this.listingSet.has(path)) {
      throw new SessionRefused('not-granted',
        `${path} is not in the room's listing, so there is no shared text for it here`);
    }
    await engine.open(path);
    let wanted: string;
    let caret: number | undefined;
    try {
      await this.awaitDocument(path);
      if (generation !== this.sessionGeneration || this.engine !== engine) {
        throw new SessionRefused('no-session', `editing ${path} outlived the session it started in`);
      }
      const replica = engine.text(path);
      wanted = next(replica);
      // The diff refuses malformed text itself, so no separate surrogate pass over both
      // texts precedes it: the refusal below is the same answer that pass gave, once.
      let delta: TextChange;
      try {
        delta = fastDiff(replica, wanted);
      } catch (error: unknown) {
        if (
          error instanceof RangeError &&
          error.message === 'cannot diff text containing an unpaired UTF-16 surrogate'
        ) {
          throw new SessionRefused('bad-change', 'cannot diff text containing an unpaired UTF-16 surrogate');
        }
        throw error;
      }
      if (overBound(wanted)) {
        throw new SessionRefused('too-large', `${path} would be over the ${MAX_GRANT_FILE_BYTES} bytes a session carries`);
      }
      if (delta.end > delta.start) engine.delete(path, delta.start, delta.end - delta.start);
      if (delta.text !== '') engine.insert(path, delta.start, delta.text);
      if (delta.start !== delta.end || delta.text !== '') {

        caret = delta.start + delta.text.length;
      }
    } finally {
      await engine.close(path);
    }
    const stale = generation !== this.sessionGeneration || this.engine !== engine;
    if (caret !== undefined && !stale) this.showCursor(path, caret, engine, generation);
    if (!stale) {
      this.baseline.set(path, wanted);
      this.unverifiedPaths.add(path);
      this.watchGeneration += 1;
    }
    return { path, length: wanted.length, disk: await this.keepWorkingCopy(path, wanted, engine, generation) };
  }

  async rename(displayName: string): Promise<void> {
    await this.requireLive('renaming this seat').rename(displayName);
  }

  inviteUrl(): string | undefined {
    return this.requireLive('asking for the invite').inviteUrl();
  }

  private assertFree(what: 'host' | 'join'): void {
    const engine = this.engine;
    if (engine === undefined) return;
    const info = engine.session();
    throw new SessionRefused('busy',
      `${what} was asked for while this process is already ${this.mode} of room ${info.roomId}: leave that session first`,
    );
  }

  private adopt(
    engine: SessionEngine,
    state: {
      readonly mode: Mode;
      readonly root?: string;
      readonly cut?: GrantCut;
      readonly publishCursor: boolean;
      readonly notifyChanges: boolean;
      readonly listingPaths?: readonly string[];
    },
  ): void {
    this.sessionGeneration += 1;
    this.resetSessionState();
    this.engine = engine;
    this.mode = state.mode;
    this.root = state.root;
    this.cut = state.cut;
    this.live = true;
    this.cursorEnabled = state.publishCursor;
    this.notifyEnabled = state.notifyChanges;
    this.lastPeers = new Map(engine.session().peers.map((peer) => [peer.peer_id, peer.display_name]));
    // A host's listing is the walk it just handed the engine, which the replica may not
    // report back yet; a guest's is whatever its state already carries, and `grantChanged`
    // rebuilds this set when the rest arrives.
    this.listingSet = new Set(state.listingPaths ?? engine.grantedPaths());
    engine.on((event) => {
      // A stale engine's late event must not land in whatever session follows it.
      if (this.engine === engine) {
        this.noteEvent(event);
      }
    });
  }

  private resetSessionState(): void {
    this.problems.length = 0;
    this.seeding.clear();
    this.writing.clear();
    this.editing.clear();
    this.stopCursorRenewal();
    this.cursor = undefined;
    this.baseline.clear();
    this.notifyBaseline.clear();
    this.notifyGone.clear();
    this.listingSet.clear();
    this.roomGone = false;
    this.lastPeers.clear();
    this.pendingPeers = false;
    this.pendingListing = false;
    this.notifyLastAt.clear();
    this.clearNotifyTimers();
    this.notifyWindow = [];
    this.listingCache = undefined;
    this.watchCache = undefined;
    this.dirtyPaths.clear();
    this.sweptPaths.clear();
    this.sweptGeneration = -1;
    this.unverifiedPaths.clear();
  }

  private showCursor(path: string, at: number, engine: SessionEngine, generation: number): void {
    if (!this.cursorEnabled) return;
    if (this.engine !== engine || generation !== this.sessionGeneration) return;
    this.cursor = { path, at };
    engine.setSelection(path, { anchor: at, head: at });
    this.armCursorRenewal();
  }

  private armCursorRenewal(): void {
    if (this.cursorTimer !== undefined) return;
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

  private roomRenewMs(): number | undefined {
    const room = this.engine?.session().keepalive.awareness_renew_ms;
    return typeof room === 'number' && room > 0 ? room : undefined;
  }

  private renewalMs(): number {
    if (this.cursorRenewMs !== undefined) return this.cursorRenewMs;
    return this.roomRenewMs() ?? DEFAULT_CURSOR_RENEW_MS;
  }

  private requireLive(what: string): SessionEngine {
    const engine = this.engine;
    if (engine === undefined) {
      throw new SessionRefused('no-session',
        `${what} needs a live session and there is none: host a folder or join an invite first`);
    }
    return engine;
  }

  private markLive(): void {
    if (!this.roomGone) this.live = true;
  }

  private noteEvent(event: EngineEvent): void {
    switch (event.type) {
      case 'reconnecting': case 'disconnected': this.live = false;
        this.wakeWaiters();
        break;
      case 'roomGone': this.roomGone = true;
        this.live = false;
        this.wakeWaiters();
        break;
      case 'documentChanged': {
        this.markLive();
        void this.applyFromRoom(event.path);

        try {
          this.recordDocument(event.path);
        } catch (error: unknown) {
          this.note(event.path, 'room-error', `recording the change to ${event.path} failed: ${errorText(error)}`);
          this.wakeWaiters();
        }
        break;
      }
      case 'documentsChanged': this.markLive();
        this.watchGeneration += 1;
        this.listingCache = undefined;
        // A document entering or leaving the open set can appear or disappear without a
        // per-document event, so everything accounted for is marked for the next check.
        for (const path of this.baseline.keys()) this.dirtyPaths.add(path);
        for (const path of event.documents) this.dirtyPaths.add(path);
        void this.seedRoom(event.documents);
        break;
      case 'grantChanged': this.markLive();
        this.listingCache = undefined;
        this.watchGeneration += 1;
        this.pendingListing = true;
        this.listingSet = new Set(this.engine?.grantedPaths() ?? []);
        this.wakeWaiters();
        break;
      case 'peersChanged': {
        this.markLive();
        try {
          this.recordPeers(event.peers);
        } catch (error: unknown) {
          this.note(undefined, 'room-error', `recording the room's peers failed: ${errorText(error)}`);
          this.wakeWaiters();
        }
        break;
      }
      case 'presenceChanged': case 'hostAttached': this.markLive();
        break;
      case 'sessionError': this.note(undefined, 'room-error',
          `the room refused something with no request to attach it to: ${event.code} ${event.message}`);
        break;
    }
  }

  private async applyFromRoom(path: string): Promise<void> {
    const generation = this.sessionGeneration;
    const engineAtSchedule = this.engine;
    const rootAtSchedule = this.root;
    await chain(this.writing, path, async () => {
      if (generation !== this.sessionGeneration || this.engine !== engineAtSchedule ||
          engineAtSchedule === undefined || rootAtSchedule === undefined) return;
      const engine = engineAtSchedule;
      const root = rootAtSchedule;
      if (!this.listingSet.has(path)) {
        this.note(path, 'not-granted',
          `the room changed ${path}, which is not in the room's listing, so this folder was left alone`);
        return;
      }
      try {
        await this.writeBack(root, path, `the room changed ${path}, which this folder will not resolve`, () => {
          if (!engine.has(path)) {
            this.note(path, 'no-document',
              `the room changed ${path} and this replica holds no document for it, so the folder was left alone`);
            return undefined;
          }
          const text = engine.text(path);
          return generation === this.sessionGeneration && this.engine === engine ? text : undefined;
        });
      } catch (error: unknown) {
        if (generation === this.sessionGeneration && this.engine === engine) {
          this.note(path, 'write-failed', `the room changed ${path} and writing it failed: ${errorText(error)}`);
        }
      }
    });
  }

  private async writeBack(root: string, path: string, refusedMessage: string,
    text: () => string | undefined): Promise<EditOutcome['disk']> {
    const current = await readGrantedFile(root, path);
    if (current.kind === 'refused') {
      this.note(path, current.cause, refusedMessage);
      return 'refused';
    }
    const wanted = text();
    if (wanted === undefined) return 'refused';
    if (current.text === wanted) return 'unchanged';
    await writeWorkingCopy(root, path, wanted);
    return 'written';
  }

  private mutating<T>(work: () => Promise<T>): Promise<T> {
    return chain(this.mutations, '', work);
  }

  private async seedRoom(documents: readonly string[]): Promise<void> {

    const granted = this.listingView().set;
    const generation = this.sessionGeneration;
    for (const path of documents) {
      if (generation !== this.sessionGeneration) return;
      try {
        await this.seedDocument(path, granted, generation);
      } catch (error: unknown) {
        this.note(path, causeOf(error), `the room holds ${path} and this host could not seed it: ${errorText(error)}`);
      }
    }
  }

  private async seedDocument(path: string, granted?: ReadonlySet<string>, generation?: number): Promise<void> {
    const engine = this.requireLive('seeding a document');
    const root = this.root;
    if (root === undefined || engine.has(path)) return;
    // A seed is gated on the listing whenever it would pull a folder file into a replica
    // that holds nothing for the path, whoever asked.
    if (generation !== undefined && generation !== this.sessionGeneration) return;
    const effectiveGeneration = generation ?? this.sessionGeneration;
    if (!(granted ?? this.listingSet).has(path)) {
      throw new SessionRefused('not-granted',
        `${path} is not in the room's listing, so this host will not seed it from its folder`);
    }
    const inFlight = this.seeding.get(path);
    if (inFlight !== undefined) {
      await inFlight;
      return;
    }
    const seed = this.readAndSeed(engine, root, path, effectiveGeneration);
    this.seeding.set(path, seed);
    try {
      await seed;
    } finally {
      if (this.seeding.get(path) === seed) this.seeding.delete(path);
    }
  }

  private async readAndSeed(
    engine: SessionEngine,
    root: string,
    path: string,
    generation: number,
  ): Promise<void> {
    const read = await readGrantedFile(root, path);
    if (read.kind === 'refused') {
      throw new SessionRefused(read.cause, `${path} is in the room's open set and the grant will not read it`);
    }
    if (generation !== this.sessionGeneration || this.engine !== engine) return;
    if (engine.has(path)) return;
    engine.insert(path, 0, toCrdt(read.text));

    const seeded = engine.text(path);
    if (generation === this.sessionGeneration && this.engine === engine) {
      this.baseline.set(path, seeded);
      this.unverifiedPaths.add(path);
      this.watchGeneration += 1;
    }
  }

  private async awaitDocument(path: string): Promise<void> {
    const engine = this.requireLive('waiting for a document');
    if (this.mode === 'host') await this.seedDocument(path);
    if (engine.has(path)) return;
    if (!(await this.awaitSeat(engine))) {
      throw new SessionRefused('timed-out',
        `no state has committed this seat within ${this.seatWaitMs(engine)} ms, so nothing this seat publishes has reached the room and ${path} was never asked for: a host may take its own awareness_renew_ms to answer an announcement`,
      );
    }
    const arrived = await this.until(() => engine.has(path), this.documentWaitMs);
    if (!arrived) {
      const open = engine.session().documents;
      throw new SessionRefused('timed-out',
        `no text for ${path} arrived within ${this.documentWaitMs} ms: the room's open set is ${open.length === 0 ? 'empty' : open.join(', ')}`,
      );
    }
  }

  // An uncommitted seat publishes nothing, holds included. Ask for a
  // document only after commit.
  private async awaitSeat(engine: SessionEngine): Promise<boolean> {
    if (this.seatCommitted(engine)) return true;
    return await this.until(() => this.seatCommitted(engine), this.seatWaitMs(engine));
  }

  private seatCommitted(engine: SessionEngine): boolean {
    return engine.appliedRole() !== undefined;
  }

  private seatWaitMs(engine: SessionEngine): number {
    const renew = engine.session().keepalive.awareness_renew_ms;
    return typeof renew === 'number' && renew > 0 ? renew + SEAT_MARGIN_MS : this.documentWaitMs;
  }

  private async keepWorkingCopy(
    path: string,
    text: string,
    engineAtCall: SessionEngine,
    generation: number,
  ): Promise<EditOutcome['disk']> {
    const root = this.root;
    if (root === undefined) return 'none';
    return chain(this.writing, path, async () => {
      if (generation !== this.sessionGeneration || this.engine !== engineAtCall) return 'refused';
      const wanted = engineAtCall.has(path) ? engineAtCall.text(path) : text;
      try {
        return await this.writeBack(root, path, `${path} holds the edit in the room and this folder would not resolve it`, () =>
          generation === this.sessionGeneration && this.engine === engineAtCall ? wanted : undefined);
      } catch (error: unknown) {
        if (generation === this.sessionGeneration && this.engine === engineAtCall) {
          this.note(path, 'write-failed', `${path} holds the edit in the room and writing it failed: ${errorText(error)}`);
        }
        return 'refused';
      }
    });
  }

  private assertGrantPath(path: string): void {
    if (!isGrantedPath(path)) {
      throw new SessionRefused('not-granted', `${JSON.stringify(path)} is not a path the grant names`);
    }
  }

  private assertShared(path: string): void {
    this.assertGrantPath(path);
    if (!this.listingView().set.has(path)) {
      throw new SessionRefused('not-granted',
        `${path} is not in the room's listing, so there is no shared text for it here`);
    }
  }

  private async until(holds: () => boolean, ms: number): Promise<boolean> {
    if (holds()) return true;
    const engine = this.requireLive('waiting');
    return await new Promise<boolean>((settle) => {
      let finished = false;
      const finish = (value: boolean): void => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        clearInterval(poll);
        off();
        settle(value);
      };
      const off = engine.on(() => {
        if (holds()) finish(true);
      });
      const poll = setInterval(() => {
        if (holds()) finish(true);
      }, POLL_MS);
      const deadline = setTimeout(() => {
        finish(holds());
      }, ms);
    });
  }

  private async settleGrant(): Promise<void> {
    const engine = this.requireLive('settling the grant');
    const info = engine.session();
    if (info.role === 'host' || info.documents.length > 0 || engine.grantedPaths().length > 0) return;
    const arrived = await this.until(() => (this.engine?.grantedPaths().length ?? 0) > 0, this.grantWaitMs);
    if (!arrived) {
      this.note(undefined, 'timed-out',
        `no listing arrived within ${this.grantWaitMs} ms, which an empty folder and one still on its way both look like here: this replica holds ${engine.grantedPaths().length} granted path(s)`,
      );
    }
  }

  private recordDocument(path: string): void {
    this.dirtyPaths.add(path);
    if (this.watchCache !== undefined && !this.watchCache.set.has(path)) {
      this.watchGeneration += 1;
    }
    const engine = this.engine;
    if (this.notifyEnabled && this.notify !== undefined && engine !== undefined && engine.has(path)) {
      const current = engine.text(path);
      const before = this.notifyGone.has(path)
        ? undefined
        : (this.notifyBaseline.get(path) ?? this.baseline.get(path));
      if (before === undefined) {
        if (hasLoneSurrogate(current)) {
          this.note(path, 'bad-change', 'cannot report text containing an unpaired UTF-16 surrogate');
        } else {
          if (this.emitDocument(path, current.length, [], false, true)) {
            this.notifyBaseline.set(path, current);
            this.notifyGone.delete(path);
          }
        }
      } else {
        if (this.notifyThrottled(path, Date.now())) {
          // No hunk is built for a throttled announcement: the retry re-records the document
          // when the gate opens and renders then, from the watermark this attempt leaves
          // untouched. A malformed text keeps its note and schedules no retry.
          if (hasLoneSurrogate(before) || hasLoneSurrogate(current)) {
            this.note(path, 'bad-change', 'cannot report text containing an unpaired UTF-16 surrogate');
          } else {
            this.scheduleNotifyRetry(path);
          }
        } else {
          const hunk = renderHunk(before, current);
          if (hunk.refusal !== undefined) {
            this.note(path, 'bad-change', hunk.refusal);
          } else if (hunk.lines.length > 0) {
            if (this.emitDocument(path, current.length, hunk.lines, hunk.truncated, false)) {
              this.notifyBaseline.set(path, current);
            }
          } else {
            this.notifyBaseline.set(path, current);
          }
        }
      }
    } else if (engine !== undefined && !engine.has(path)) {
      // The document is gone: its next arrival is an arrival again, not a change
      // diffed from the text it replaced.
      this.notifyBaseline.delete(path);
      this.notifyGone.add(path);
    }
    this.wakeWaiters();
  }

  private emitDocument(path: string, length: number, hunk: readonly string[],
    truncated: boolean, appeared: boolean): boolean {
    const notify = this.notify;
    if (notify === undefined) return false;
    if (!this.admitNotify(path)) {
      this.scheduleNotifyRetry(path);
      return false;
    }
    notify({ kind: 'document', path, length, hunk, truncated, appeared });
    return true;
  }

  private scheduleNotifyRetry(path: string): void {
    if (this.notifyTimers.has(path)) return;
    const generation = this.sessionGeneration;
    const engine = this.engine;
    const timer = setTimeout(() => {
      this.notifyTimers.delete(path);
      if (generation !== this.sessionGeneration || this.engine !== engine) return;
      this.recordDocument(path);
    }, NOTIFY_PER_PATH_MS);
    timer.unref();
    this.notifyTimers.set(path, timer);
  }

  private clearNotifyTimers(): void {
    for (const timer of this.notifyTimers.values()) clearTimeout(timer);
    this.notifyTimers.clear();
  }

  private notifyThrottled(path: string | undefined, now: number): boolean {
    if (path !== undefined) {
      const last = this.notifyLastAt.get(path);
      if (last !== undefined && now - last < NOTIFY_PER_PATH_MS) return true;
    }
    this.notifyWindow = this.notifyWindow.filter((at) => now - at < NOTIFY_WINDOW_MS);
    return this.notifyWindow.length >= NOTIFY_MAX_PER_WINDOW;
  }

  private admitNotify(path: string | undefined): boolean {
    const now = Date.now();
    if (this.notifyThrottled(path, now)) return false;
    if (path !== undefined) this.notifyLastAt.set(path, now);
    this.notifyWindow.push(now);
    return true;
  }


  private recordPeers(peers: readonly PeerInfo[]): void {
    const now = new Map(peers.map((peer) => [peer.peer_id, peer.display_name]));
    const joined = [...now].filter(([id]) => !this.lastPeers.has(id));
    const left = [...this.lastPeers].filter(([id]) => !now.has(id));
    this.lastPeers = now;
    if (joined.length === 0 && left.length === 0) return;
    this.pendingPeers = true;
    if (this.notifyEnabled && this.notify !== undefined && this.admitNotify(undefined)) {
      this.notify({
        kind: 'peers', joined: joined.slice(0, NOTIFY_MAX_NAMES).map(([, name]) => name),
        left: left.slice(0, NOTIFY_MAX_NAMES).map(([, name]) => name), });
    }
    this.wakeWaiters();
  }

  private takeChanges(watch: readonly string[] | undefined, includeRoster: boolean,
    examineAll = false): WaitReport | undefined {
    const engine = this.requireLive('waiting for a change');
    const watched = watch === undefined ? this.defaultWatch() : [...new Set(watch)];
    if (this.sweptGeneration !== this.watchGeneration) {
      this.sweptPaths.clear();
      this.sweptGeneration = this.watchGeneration;
    }
    const changes: PathChange[] = [];
    const committed: { readonly path: string; readonly after: string | undefined }[] = [];
    // Reserve for the report's own lines (summary, omission and roster lines), which
    // `sizeOfChange` does not count.
    let bytes = 512;
    let omitted = 0;
    for (const path of watched) {
      const dirty = this.dirtyPaths.has(path);
      if (!examineAll && !dirty) {
        if (this.sweptPaths.has(path) && !this.unverifiedPaths.has(path)) continue;
        if (this.baseline.has(path) && !this.unverifiedPaths.has(path)) continue;
        if (!this.unverifiedPaths.has(path)) {
          this.sweptPaths.add(path);
          if (!engine.has(path)) continue;
        }
      }
      let found: { readonly change: PathChange; readonly after: string | undefined } | undefined;
      try {
        found = this.changeFor(path, engine);
      } catch (error) {
        this.sweptPaths.delete(path);
        throw error;
      }
      if (found === undefined) {
        this.dirtyPaths.delete(path);
        if (dirty) this.unverifiedPaths.delete(path);
        continue;
      }
      if (dirty) this.unverifiedPaths.delete(path);
      const change = found.change;
      const size = sizeOfChange(change);
      if (changes.length > 0 && bytes + size > MAX_REPORT_BYTES) {
        omitted += 1;
        this.sweptPaths.delete(path);
        continue;
      }
      changes.push(change);
      bytes += size;
      committed.push({ path, after: found.after });
    }
    if (changes.length === 1 && bytes > MAX_REPORT_BYTES && (changes[0]?.hunk.length ?? 0) > 0) {
      // One change is always admitted; if it alone busts the bound (a hunk of long
      // multi-byte lines can), its lines are cut until the report fits, and said so.
      const only = changes[0] as PathChange;
      const fitted = [...only.hunk];
      while (fitted.length > 1 && bytes > MAX_REPORT_BYTES) {
        bytes -= Buffer.byteLength(fitted.pop() as string, 'utf8') + 1;
      }
      changes[0] = { ...only, hunk: fitted, truncated: true };
    }
    const peers = includeRoster && this.pendingPeers;
    const listing = includeRoster && this.pendingListing;
    if (changes.length === 0 && (this.roomGone || (!peers && !listing))) {

      return this.live ? undefined : this.report(watched, { ended: true }, engine.session());
    }
    const info = engine.session();
    // The watermark moves to the text each hunk was computed from, never a re-read: a
    // change landing during this loop is the next wait's to report, not this one's to skip.
    for (const { path, after } of committed) {
      if (after === undefined) {
        this.baseline.delete(path);
        this.unverifiedPaths.delete(path);
      } else {
        this.baseline.set(path, after);
      }
      this.dirtyPaths.delete(path);
      if (this.watchCache !== undefined && !this.watchCache.set.has(path)) this.watchGeneration += 1;
    }
    if (peers) this.pendingPeers = false;
    if (listing) this.pendingListing = false;
    return this.report(watched, { changes, peersChanged: peers, listingChanged: listing, omitted }, info);
  }

  private changeFor(
    path: string,
    engine: SessionEngine,
  ): { readonly change: PathChange; readonly after: string | undefined } | undefined {
    const before = this.baseline.get(path);
    if (!engine.has(path)) {
      return before === undefined
        ? undefined
        : { change: { path, kind: 'disappeared', length: 0, hunk: [], truncated: false }, after: undefined };
    }
    const after = engine.text(path);
    if (before === undefined) {
      if (hasLoneSurrogate(after)) {
        throw new SessionRefused('bad-change', `${path}: cannot report text containing an unpaired UTF-16 surrogate`);
      }
      return { change: { path, kind: 'appeared', length: after.length, hunk: [], truncated: false }, after };
    }
    const hunk = renderHunk(before, after);
    if (hunk.refusal !== undefined) {
      throw new SessionRefused('bad-change', `${path}: ${hunk.refusal}`);
    }
    if (hunk.lines.length === 0) return undefined;
    return { change: { path, kind: 'changed', length: after.length, hunk: hunk.lines, truncated: hunk.truncated }, after };
  }

  private defaultWatch(): readonly string[] {
    if (this.watchCache?.generation === this.watchGeneration) return this.watchCache.paths;
    const engine = this.requireLive('waiting for a change');
    const paths = [...new Set([...this.listingView().paths, ...engine.session().documents, ...this.baseline.keys()])];
    this.watchCache = { generation: this.watchGeneration, paths, set: new Set(paths) };
    return paths;
  }

  private report(watched: readonly string[], fields: Partial<WaitReport>, info?: SessionInfo): WaitReport {
    return {
      changes: [], peersChanged: false, listingChanged: false, timedOut: false,
      ended: false, omitted: 0, timeoutMs: 0, ...fields,
      watched: watched.length, documents: info?.documents.length ?? 0,
      participants: info === undefined ? 0 : participantCount(info), };
  }

  private wakeWaiters(): void {
    for (const wake of [...this.waiters]) wake();
  }

  endWaits(): void {
    for (const end of [...this.waitEnders]) end();
    this.waitEnders.clear();
  }

  private endedReport(watched: readonly string[]): WaitReport {
    return this.report(watched, { ended: true });
  }

  private note(path: string | undefined, cause: SessionRefusal, message: string): void {
    this.problems.push({ path, cause, message });
    while (this.problems.length > this.problemLimit) this.problems.shift();
  }
}

const POLL_MS = 20;
const WAIT_SETTLE_MS = 50;
const MAX_REPORT_BYTES = 16 * 1024;
const NOTIFY_PER_PATH_MS = 500;
const NOTIFY_MAX_PER_WINDOW = 20;
const NOTIFY_WINDOW_MS = 1_000;
const NOTIFY_MAX_NAMES = 8;

function sizeOfChange(change: PathChange): number {
  let total = Buffer.byteLength(change.path, 'utf8') + 80;
  for (const line of change.hunk) total += Buffer.byteLength(line, 'utf8') + 1;
  return total;
}

function participantCount(info: SessionInfo): number {
  const seen = new Set<string>();
  seen.add(info.peer.peer_id);
  for (const peer of info.peers) seen.add(peer.peer_id);
  return seen.size;
}

const SEAT_MARGIN_MS = 1_000;
const DEFAULT_CURSOR_RENEW_MS = 15_000;

function assertChange(change: TextChange, length: number): void {
  const fits = Number.isInteger(change.start) && Number.isInteger(change.end) && change.start >= 0 &&
    change.end >= change.start && change.end <= length;
  if (!fits) {
    throw new SessionRefused('bad-change',
      `a change of [${change.start}, ${change.end}) does not fit the ${length} code units the replica holds`);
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
    throw new SessionRefused(written.cause, `${JSON.stringify(path)} is not a file this folder will write`);
  }
}

function causeOf(error: unknown): SessionRefusal {
  return error instanceof SessionRefused ? error.code : 'missing';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function masked(secret: string, text: string, placeholder = '[invite]'): string {
  if (secret === '') {
    return text;
  }
  // The fragment and the token value are the credential-bearing parts, and they survive a
  // rewrite between the invite's page and wire spellings even when the whole string does
  // not. Long values only: a short token is a substring the world is full of.
  const parts = [secret];
  const hash = secret.indexOf('#');
  if (hash !== -1 && secret.length - hash > 8) {
    parts.push(secret.slice(hash));
    for (const pair of secret.slice(hash + 1).split('&')) {
      const value = pair.slice(pair.indexOf('=') + 1);
      if (pair.includes('=') && value.length > 8) {
        parts.push(pair, value);
      }
    }
  }
  const token = /[?&]token=([^&#\s]+)/.exec(secret)?.[1];
  if (token !== undefined && token.length > 8) {
    parts.push(token);
  }
  let out = text;
  for (const part of parts) {
    out = out.split(part).join(placeholder);
  }
  return out;
}
