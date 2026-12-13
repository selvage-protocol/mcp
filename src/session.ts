/**
 * The session an agent drives: hosting a folder, joining an invite, reading a granted path,
 * applying an edit — the adapter over the vendored sync engine.
 *
 * It is the counterpart of the Neovim companion's `Companion` (`nvim_client`), one editor down:
 * the engine decides the room, and everything here is what an adapter that has no editor — no
 * buffers, no mirror directory, no cursor to draw — still owes the room. The three places it
 * parts company with the companion, and why:
 *
 * - **No mirror.** A room is not materialised into a directory of its own. The companion does
 *   that for native editor tooling to read; an agent has no such tooling, so a mirror would be a
 *   second copy of the truth with no reader. A host writes to the folder it shares and a guest
 *   writes nothing at all.
 * - **A host applies the room's changes to its working copy.** A host whose disk silently
 *   diverged from the room would be lying to whoever opens that folder next, and an agent has no
 *   unsaved-buffer concept to hold the difference. See `applyFromRoom`.
 * - **Identity, and a cursor only when asked.** The display name is what a human sees who joined.
 *   A selection is published only for a session opened with `publishCursor`, because a caret in
 *   someone's editor claims the agent is looking at a place in a file, and a caller that never
 *   asked for that should not have one invented for it (`engine.md` §6).
 *
 * The invite's fragment is a credential: it is handed back to a host because that is its whole
 * purpose, and it is never logged, never written to a file and never put in a diagnostic.
 */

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

/**
 * Why a session refused to do what it was asked. The first four are the session's own state, the
 * `not-granted` group is the grant's ruling on a path (`GrantRefusal`), and the rest are the
 * engine's or the file system's answer.
 */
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

/** A refusal with a code a tool layer can act on, rather than a message it has to parse. */
export class SessionRefused extends Error {
  readonly code: SessionRefusal;

  constructor(code: SessionRefusal, message: string) {
    super(message);
    this.name = 'SessionRefused';
    this.code = code;
  }
}

/**
 * The listing a host shares, read by the engine when it seals a state and replaced by the state
 * that follows. `grantedPaths()` on the engine answers the room's listing, which a guest learns
 * from the state; this is the host's own half of it — the folder as its own walk sees it.
 */
export interface SessionListing {
  current(): readonly string[];
  replace(paths: readonly string[]): void;
}

/** The engine's own surface, beyond the bridge's `Engine`: what an adapter needs of a session. */
export interface SessionEngine extends Engine {
  /** The wire invite with its fragment, for a host; `undefined` for a joiner. */
  inviteUrl(): string | undefined;
  /**
   * The role the room's state gives this connection's own key, or `undefined` while no state
   * commits it (`§13.4`). A connection in that window publishes nothing but its announcement
   * (`§13.1`'s step 4) — its holds included — so this is what says whether a hold has reached the
   * room yet, and `session().role` cannot: that one answers `guest` for a key no state commits.
   */
  appliedRole(): Role | undefined;
  disconnect(): Promise<void>;
  /** Ends the room for every seat; false when this connection is not the host. */
  closeRoom(): Promise<boolean>;
  rename(displayName: string): Promise<void>;
  /** Publishes a host's whole listing (`§7.1`). */
  grant(paths: readonly string[]): Promise<void>;
  /** The granted listing as this replica holds it. */
  grantedPaths(): string[];
}

export interface HostEngineOptions {
  /** A server base, in the one spelling `sessionBase` accepts. */
  readonly baseUrl: string;
  readonly displayName: string;
  readonly listing: SessionListing;
}

export interface JoinEngineOptions {
  /** The invite, either form, with its fragment. */
  readonly invite: string;
  readonly displayName: string;
}

/** What a session is opened with. A test hands in a stub and sees every call it makes. */
export interface EngineFactory {
  host(options: HostEngineOptions): Promise<SessionEngine>;
  join(options: JoinEngineOptions): Promise<SessionEngine>;
}

/**
 * The engine this adapter opens in production. `PeerEngine` is the bridge's own facade over a
 * `selvage/2` relay and satisfies `SessionEngine` as it stands, so a drift in that interface is
 * a compile error here rather than a surprise on a live server.
 */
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

/**
 * How a host that names no server address gets one: the relay this process runs for the room. The
 * session stops it when it ends, so a room cannot outlive the session that minted it.
 */
export type RelayStarter = () => Promise<HostRelay>;

/** Which half of a session this process holds: the room's host, or a seat somebody invited. */
export type Mode = 'host' | 'guest';

/**
 * One seat as this replica sees it: the room's own record of a peer, plus whether it published
 * awareness. `aware` says the peer has a cursor somewhere, not where — this adapter publishes
 * one only for a session that asked for it and has no business rendering another's.
 */
export interface Participant {
  readonly peerId: string;
  readonly displayName: string;
  readonly role: Role;
  readonly aware: boolean;
  /** Whether this is the connection this process holds. */
  readonly self: boolean;
  /** The document the peer's awareness names, when it names one. */
  readonly path?: string;
  /**
   * The peer's selection resolved to line and column, when the engine could resolve it. Absent
   * for a peer that publishes nothing, and for one whose anchors name a document this replica
   * cannot place them in — `aware` is what tells those two apart.
   */
  readonly cursor?: CursorPosition;
}

/** A peer's selection as a reader counts it: one-based lines and columns, in one document. */
export interface CursorPosition {
  readonly path: string;
  readonly anchor: Position;
  readonly head: Position;
}

/**
 * A refusal with no caller to hand it to: an incoming room change this host could not put on
 * disk, or a path the room asked for that the grant would not read. The session keeps the last
 * few so that `status` can report a host that has stopped keeping its folder true.
 */
export interface SessionProblem {
  readonly path: string | undefined;
  readonly cause: SessionRefusal;
  readonly message: string;
}

/** The room as this process holds it. */
export interface SessionStatus {
  readonly mode: Mode;
  /**
   * Whether the connection is carrying traffic. It is false once the session has seen a drop or
   * the room end (`reconnecting`, `disconnected`, `roomGone`) and true again as soon as an event
   * from the room arrives — this interface cannot see the socket itself, so it reports what the
   * room has said rather than what the transport is doing.
   */
  readonly live: boolean;
  readonly roomId: string;
  readonly role: Role;
  readonly participants: readonly Participant[];
  /** The granted listing as this replica holds it: the host's own walk, a guest's state. */
  readonly paths: readonly string[];
  /** The bound that left a host's own walk short of its folder, when one did. */
  readonly cut: GrantCut | undefined;
  /** The room's open-document set: the paths some seat is holding. */
  readonly documents: readonly string[];
  readonly problems: readonly SessionProblem[];
}

/**
 * What hosting answered with. Both links carry the same key in their fragment, and the fragment
 * is the credential: `inviteUrl` is the form a client joins with, `pageUrl` the form a person
 * opens in a browser.
 */
export interface HostedSession {
  readonly roomId: string;
  readonly role: Role;
  /** The client invite: `ws(s)://…/session`, what `session_join` takes. */
  readonly inviteUrl: string;
  /** The page link: `http(s)://…/`, what a person opens. */
  readonly pageUrl: string;
  readonly paths: readonly string[];
  readonly cut: GrantCut | undefined;
  readonly participants: readonly Participant[];
}

/** What joining answered with: the room, this seat's role, and the grant as it arrived. */
export interface JoinedSession {
  readonly roomId: string;
  readonly role: Role;
  readonly participants: readonly Participant[];
  readonly paths: readonly string[];
  readonly pathCount: number;
}

export interface HostOptions {
  /** The folder to share. Everything under it is enumerated by the grant's own walk. */
  readonly root: string;
  /**
   * The server's address, as a person spells it: `ws://`, `wss://`, `http://` or `https://`.
   * Left out, this process runs the relay the room lives on and the invite names its address.
   */
  readonly serverUrl?: string;
  readonly displayName: string;
  /**
   * Whether this seat publishes a cursor for the path each read, edit and write touches. Off
   * unless it is asked for: a caret in another seat's editor is a claim about where this agent
   * is, and a caller that did not ask for one should not have it invented.
   */
  readonly publishCursor?: boolean;
  /** Whether this session tells its client about room activity without being asked. */
  readonly notifyChanges?: boolean;
}

export interface JoinOptions {
  /** The whole link, fragment and all. Without the fragment there is nothing to read a room with. */
  readonly invite: string;
  readonly displayName: string;
  /** See {@link HostOptions.publishCursor}. */
  readonly publishCursor?: boolean;
  /** See {@link HostOptions.notifyChanges}. */
  readonly notifyChanges?: boolean;
}

/** What a read of a granted path found in the room's text. */
export interface SharedText {
  readonly path: string;
  readonly text: string;
}

/** What an edit did to the room's document, and what the host's own folder got of it. */
export interface EditOutcome {
  readonly path: string;
  /** The document's length in UTF-16 code units after the edit, as the replica holds it. */
  readonly length: number;
  /**
   * `none` for a guest, which writes nothing to disk; for a host, what its working copy got —
   * `written`, `unchanged` because the folder already held that text, or `refused` because the
   * grant would not take the write, which is also recorded in `status().problems`.
   */
  readonly disk: 'none' | 'written' | 'unchanged' | 'refused';
}

/**
 * One document as a wait or a notification reports it: a changed region, an arrival or a
 * departure, and the length the document holds now. `hunk` is empty for an arrival or a
 * departure, which are said in words rather than shown as a diff.
 */
export interface PathChange {
  readonly path: string;
  readonly kind: 'changed' | 'appeared' | 'disappeared';
  /** The document's length in UTF-16 code units after the change; `0` for a departure. */
  readonly length: number;
  readonly hunk: readonly string[];
  /** Whether `hunk` was cut to a bound, so the agent knows it is not the whole region. */
  readonly truncated: boolean;
}

/** What a wait saw: the changes since the last wait, or plainly that its deadline passed. */
export interface WaitReport {
  readonly changes: readonly PathChange[];
  readonly peersChanged: boolean;
  readonly listingChanged: boolean;
  /** True when the deadline passed with nothing to report, which is not a change. */
  readonly timedOut: boolean;
  /** True when the connection is no longer live, so a wait returned early rather than hang. */
  readonly ended: boolean;
  /** How many changes the size cap left out; they stay pending for the next wait. */
  readonly omitted: number;
  /** How many paths this wait watched. */
  readonly watched: number;
  /** How many documents the room held when the wait ended. */
  readonly documents: number;
  /** How many seats the room held when the wait ended. */
  readonly participants: number;
  /** The deadline this wait was given, for a report that says the deadline passed. */
  readonly timeoutMs: number;
}

/** What a wait is asked for: which paths, and how long it may block. */
export interface WaitOptions {
  /** The paths to watch; the whole grant and the open documents when absent. */
  readonly paths?: readonly string[] | undefined;
  readonly timeoutMs: number;
}

/**
 * Room activity as this adapter describes it, before any protocol framing: a document changed,
 * or the roster did. The transport turns one of these into a notification; the session decides
 * what is worth saying and how often.
 */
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

/** Where a session hands its activity, when the caller opted in. */
export type ActivityListener = (activity: Activity) => void;

export interface SessionOptions {
  /** The engine factory. Defaults to `realEngines`; a test hands in a stub. */
  readonly engines?: EngineFactory;
  /** How a host with no server address gets one. Defaults to `startHostRelay`; a test hands in a stub. */
  readonly startRelay?: RelayStarter;
  /**
   * How long a read or an edit waits for a document once this seat can ask the room for one. A
   * connection whose key no state commits yet publishes nothing, so it is waited for first and
   * separately, on the room's own `awareness_renew_ms` — see `awaitDocument`.
   */
  readonly documentWaitMs?: number;
  /** How long a join waits for the room's listing when the state names no documents. */
  readonly grantWaitMs?: number;
  /** How many problems `status` keeps. */
  readonly problemLimit?: number;
  /**
   * How often a published cursor is renewed. Defaults to the room's own `awareness_renew_ms`
   * (`§8.2`), which is the window an awareness state is renewed on and expires after.
   */
  readonly cursorRenewMs?: number;
  /** Where room activity goes when the session is opened with notifications on. */
  readonly notify?: ActivityListener;
}

/** The host's own listing, as the engine reads it when it seals a state (`§7.1`). */
class Listing implements SessionListing {
  private paths: readonly string[] = [];

  current(): readonly string[] {
    return this.paths;
  }

  replace(paths: readonly string[]): void {
    this.paths = [...paths];
  }
}

/**
 * Runs `work` after whatever is already in flight for `path` in `map`, and remembers it as that
 * path's turn. A second ask joins the one in flight rather than starting beside it; the entry is
 * dropped only while it is still the one the map holds, so a chain that outlives a session
 * neither answers the next session's ask for the same path nor clobbers its entry.
 */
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

/**
 * One live session per process.
 *
 * A second host or join while one is live is refused and the refusal names what is live, because
 * two sessions in one process is two answers to every question the tool layer asks — which room,
 * whose folder, whose role. Leaving frees the process for the next one.
 */
export class Session {
  private readonly engines: EngineFactory;
  private readonly startRelay: RelayStarter;
  private readonly documentWaitMs: number;
  private readonly grantWaitMs: number;
  private readonly problemLimit: number;
  /** How often a published cursor is renewed; the room's own window when the caller names none. */
  private readonly cursorRenewMs: number | undefined;
  private readonly notify: ActivityListener | undefined;
  /**
   * The relay this process runs for its own room, when it hosted without a server address. It
   * belongs to the session: leaving is what ends both.
   */
  private relay: HostRelay | undefined;
  private readonly listing = new Listing();
  private readonly problems: SessionProblem[] = [];
  /** The seed in flight per path, so a second ask for one joins it rather than reading again. */
  private readonly seeding = new Map<string, Promise<void>>();
  /** The write-back in flight per path, so two room changes for one path never write at once. */
  private readonly writing = new Map<string, Promise<void>>();
  /**
   * The local edit in flight per path. Two edits of one path read the replica and publish a
   * difference computed against what they read, so the second is held until the first has
   * published rather than reading the text the first started from.
   */
  private readonly editing = new Map<string, Promise<void>>();
  /**
   * The session-level mutations, one at a time. The transport answers each request on its own, so
   * a `session_host` and a `session_join` can be in flight together, and `assertFree` is a
   * check-then-act across the walk and the engine call: without this both would open a room.
   */
  private readonly mutations = new Map<string, Promise<void>>();
  /**
   * The watermark a wait reads: each path's text as of the last thing this session accounted
   * for, so a wait diffs against what the agent has already seen and not against where the
   * document happened to be when the wait was called. A local edit and a host's own seed move it
   * too, because those are changes this seat already knows about. Nothing clears it between
   * waits, which is why a change that lands while the agent is thinking is still there to report.
   */
  private readonly baseline = new Map<string, string>();
  /**
   * The same idea for notifications, advanced on every room change: a notification is a delta
   * from the last one, and it never touches `baseline`, so announcing a change does not consume
   * it from the wait that owes the agent a report of it.
   */
  private readonly notifyBaseline = new Map<string, string>();
  /** The peers the roster last reported, by id, for telling a join from a leave. */
  private lastPeers = new Map<string, string>();
  /** Whether the roster or the listing changed since a wait last reported it. */
  private pendingPeers = false;
  private pendingListing = false;
  /** Waits blocked on a change, each asked again when the room moves. */
  private readonly waiters = new Set<() => void>();
  /** Waits a session that is ending must settle, so none of them outlives its own room. */
  private readonly waitEnders = new Set<() => void>();
  /** When a path was last announced, so one path cannot storm a client. */
  private readonly notifyLastAt = new Map<string, number>();
  private notifyWindow: number[] = [];

  private engine: SessionEngine | undefined;
  private mode: Mode | undefined;
  /** The folder a host shares. A guest has none, which is why a guest writes nothing. */
  private root: string | undefined;
  private cut: GrantCut | undefined;
  private live = false;
  /** Whether the live session was opened with `publishCursor`. */
  /** Bumped the moment a leave starts: batches captured against the old session stop there. */
  private sessionGeneration = 0;
  private cursorEnabled = false;
  /** The last position published, kept so the renewal can repeat it. */
  private cursor: { readonly path: string; readonly at: number } | undefined;
  private cursorTimer: ReturnType<typeof setInterval> | undefined;
  /** Whether the live session opted in to telling its client about activity. */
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

  /** Whether a session is live, which is what `host` and `join` refuse over. */
  hasSession(): boolean {
    return this.engine !== undefined;
  }

  /**
   * Hosts a folder: enumerates it through the grant's own walk, publishes that listing, and
   * reports the room and the invite that opens it.
   *
   * The listing is in the engine's hands before the room is minted, so the first state a seat
   * ever receives already names this folder (`§7.1`).
   *
   * An engine that will not open the room is refused `host-failed`, the way a join is: a server
   * this process cannot reach is the caller's own address, and it belongs in an answer the caller
   * can read rather than in a fault of this server. The address is taken out of both refusals,
   * because a caller may have spelled it as an invite and a refusal is prose that can be logged.
   *
   * A host that names no address gets one from {@link RelayStarter}: this process runs the room's
   * relay, the invite names the address it advertises, and leaving the session stops it — a room
   * cannot outlive the session that minted it.
   */
  async host(options: HostOptions): Promise<HostedSession> {
    return await this.mutating(() => this.openHost(options));
  }

  private async openHost(options: HostOptions): Promise<HostedSession> {
    this.assertFree('host');
    const given = options.serverUrl?.trim();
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
    const root = resolve(options.root);
    const walked = await enumerateGrant(root);
    this.listing.replace(walked.paths);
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

  /**
   * Joins the room an invite names. The engine reads the fragment and never puts it on the
   * socket; all this half does is not lose it — a refusal from the invite is reported with the
   * invite taken out of it, so that a diagnostic cannot carry the key.
   */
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

  /** The live session's own state. A tool layer answering "where am I" asks this. */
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

  /**
   * Leaves the session: a guest ends its connection, and a host closes the room for everyone —
   * the room is the host's folder, so it cannot outlive the folder's owner. Either way the
   * process is free for the next session.
   */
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
    // A wait cannot outlive the session it was watching: it is settled here with the report an
    // ended wait carries, rather than being left to a deadline that would find no engine.
    this.endWaits();
    try {
      if (published) {
        // The caret does not outlive the session: a state left behind would show a seat that is
        // gone, at a position nothing is renewing.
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

  /** The granted listing as this replica holds it: the host's walk, or the state's listing. */
  grantedPaths(): readonly string[] {
    return [...this.requireLive('reading the grant').grantedPaths()];
  }

  /**
   * Every seat in the room: this connection's own peer record and the peers the room reports,
   * each with whether it has published awareness and, where the engine can place it, the
   * document and selection that awareness names.
   *
   * A cursor arrives as anchors, which are relative positions (`§8.1`): the engine resolves them
   * to offsets in the document this replica holds, and this adapter counts them into a line and
   * a column. A peer whose state names no document, or whose anchors cannot be placed here, is
   * still `aware` — this adapter reports where a person is, and never invents it (`engine.md` §6).
   */
  participants(): readonly Participant[] {
    const engine = this.requireLive('listing the room');
    const aware = new Set<string>();
    const where = new Map<string, string>();
    const cursors = new Map<string, CursorPosition>();
    // One line index per document this call resolves cursors in, built from one read of its
    // text: peers sharing a document share the index instead of each rescanning it.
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

  /**
   * Blocks until the room changes a watched path, or until the deadline passes.
   *
   * What it returns is what changed since the last wait, computed against the watermark this
   * session has kept since then, not against a snapshot taken now: a change that landed between
   * the last wait returning and this call is part of the report. It never spins — it is woken by
   * the room's own events and bounded by the deadline — and a deadline that passes says so
   * rather than looking like a change. Leaving the session under a wait settles it at once with
   * the report an ended wait carries, rather than leaving it to a deadline that would find no
   * room.
   */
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
      // One edit can arrive as more than one frame — a replacement is a delete and an insert —
      // so a wake waits for the stream to go quiet before it reports. The settle is not re-armed
      // by later wakes: a room under a continuous stream still returns within the settle rather
      // than being starved, and the frames after it are the next wait's.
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
        // The deadline re-reads before it gives up, so a change that landed on the last frame is
        // reported rather than called a quiet room.
        check(() => ({ ...this.summary(watch ?? this.defaultWatch(), true, false), timeoutMs: options.timeoutMs }));
      }, options.timeoutMs);
      const end = (): void => {
        finish(this.endedReport(watched));
      };
      this.waiters.add(wake);
      this.waitEnders.add(end);
    });
  }

  /**
   * The room's text for a granted path — the shared document, not a file on disk.
   *
   * The hold is taken and given up around the read: a hold is what asks the room for a document
   * (§13.7), and an agent browsing a folder should not leave every path it looked at held open in
   * everyone else's session. The text stays in this replica after the hold is released.
   */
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
    // A read has one place it can honestly name: the start of the file.
    this.showCursor(path, 0);
    return { path, text };
  }

  /** Replaces a granted file's whole text in the room. */
  async write(path: string, text: string): Promise<EditOutcome> {
    const wanted = toCrdt(text);
    if (overBound(wanted)) {
      throw new SessionRefused('too-large', `${path} is over the ${MAX_GRANT_FILE_BYTES} bytes a session carries`);
    }
    return await this.transform(path, () => wanted);
  }

  /**
   * Applies one range through `transform`, against the replica's own text as the hold finds it:
   * the ranges a caller sends are checked here, because the engine's index check is the last
   * thing that would fail and it fails as a `sessionError`, not as an answer.
   */
  async edit(path: string, change: TextChange): Promise<EditOutcome> {
    return await this.transform(path, (replica) => {
      assertChange(change, replica.length);
      return applyChange(replica, change);
    });
  }

  /**
   * Applies one local change through the engine's local-change path: `next` is handed the
   * replica's own text as this hold finds it and answers what the document should hold instead.
   * Only the difference between the two is published (§5), so a change cannot be computed against
   * one text and applied to another — a caller that has to read the text it replaces reads it
   * here, under the same hold, and not from a snapshot taken before. A `SessionRefused` thrown
   * from `next` is that caller's own refusal and publishes nothing.
   */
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
        // The end of the range the change replaced is where the edit happened; an empty change
        // names no place, so it publishes nothing.
        caret = delta.start + delta.text.length;
      }
    } finally {
      await engine.close(path);
    }
    if (caret !== undefined) {
      this.showCursor(path, caret);
    }
    // This seat's own edit is not a change to report back to it, so the watermark moves to what
    // the edit left. A room change that lands after it is still a diff against this.
    this.baseline.set(path, wanted);
    return { path, length: wanted.length, disk: await this.keepWorkingCopy(path, wanted) };
  }

  /** Renames this seat. The name is the whole of the identity an agent publishes. */
  async rename(displayName: string): Promise<void> {
    await this.requireLive('renaming this seat').rename(displayName);
  }

  /** A host's invite, with the fragment. `undefined` for a guest, which was invited. */
  inviteUrl(): string | undefined {
    return this.requireLive('asking for the invite').inviteUrl();
  }

  // --- the private half -------------------------------------------------------

  /** The one-live-session rule the class states, in the shape a caller reads it. */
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

  /**
   * Publishes this seat's cursor for `path`: a caret `at` code units into the room's text, with
   * the path beside it. Nothing happens unless the caller opted in.
   *
   * The state carries a path and a selection and no identity: a peer is attributed its cursor by
   * joining the awareness client id to the seat's own record (`§8.4`), which the session layer
   * publishes. The engine turns the offsets into relative positions, so what reaches the room is
   * anchored to the CRDT and survives edits (`§8.1`).
   */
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

  /**
   * Re-publishes the cursor on the room's renewal clock. An awareness state lapses at
   * `awareness_expire_ms` unless it is renewed, so a caret published once and then left alone
   * vanishes from every other seat; the interval is cleared when the session ends.
   */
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
    // Like every timer the engine starts: a session that is left holds no process open.
    timer.unref();
    this.cursorTimer = timer;
  }

  private stopCursorRenewal(): void {
    if (this.cursorTimer !== undefined) {
      clearInterval(this.cursorTimer);
      this.cursorTimer = undefined;
    }
  }

  /** The renewal window: the caller's number, or the room's own advertised one. */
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

  /**
   * What the room's own events say about this session. `live` follows the room rather than the
   * socket: this interface cannot see the transport, so a drop is taken from the events that
   * report one and the next event from the room is what says it is carrying again.
   */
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
        // Recording reads the replica and renders a hunk for the activity sink. A throw
        // there is contained and noted as a problem, as applyFromRoom does, and the waiters
        // are still woken: the change landed even if recording it did not.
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

  /**
   * A host's working copy follows the room. A host whose disk silently diverged from the room
   * would be lying to whoever opens that folder next, and an agent has no unsaved-buffer concept
   * to hold the difference; a guest writes nothing, because the folder is not its own.
   *
   * The file is read, and written back, through the same clamp as any other read of the folder,
   * and the write resolves the path for itself rather than under the name the read answered with:
   * a symbolic link out of the folder, an ignored path and a path that is not a file at all are
   * refusals rather than writes, whether the link was there when the read ran or was swapped in
   * after it. A path the room has and the folder does not is *not* created — a create has to
   * resolve every directory on the way with the same hold, which is the write side of the clamp —
   * and that refusal is kept in `problems` rather than swallowed.
   *
   * A path this replica holds no document for is refused the same way, and for the same reason the
   * rest of this class asks `engine.has` before it reads a text: the engine answers `''` for a path
   * nothing has arrived for, and an empty document the room really holds is answered with `''` too
   * (`§13.5`). The first is the absence of an answer, and a write-back that took it for the room's
   * own would empty the folder's copy of the file, whole, with no further event coming to put it
   * back.
   *
   * The change waits for the write-back already in flight for the same path: two of them overlap
   * on a file each empties before it writes, which can leave one version's head under another's
   * tail, and the room's text is read here, when the wait is over, so the last change is the one
   * that lands.
   */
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

  /**
   * One write-back of a path at a time, which is what `applyFromRoom` and `keepWorkingCopy` are
   * made of. A change arrives while the one before it is still reading the folder or still
   * writing, and both would open the same leaf and empty it before writing to it — the file can
   * end up holding one version's head and another's tail, and an older text can be the one that
   * lands last, which leaves the host's folder diverged with no further event coming to fix it.
   */
  private serialized<T>(path: string, work: () => Promise<T>): Promise<T> {
    return chain(this.writing, path, work);
  }


  /**
   * One session-level mutation at a time: `host`, `join` and `leave` each check what the process
   * holds and then await the walk, the room or the disconnect, so two of them in flight would
   * both pass the check. The chain is never rejected, which is why the next ask is not held back
   * by a refusal that was the previous caller's own.
   */
  private mutating<T>(work: () => Promise<T>): Promise<T> {
    return chain(this.mutations, '', work);
  }

  /** A host seeds the paths the room is holding and it has no document for (`§13.7`, §5). */
  private async seedRoom(documents: readonly string[]): Promise<void> {
    // One membership set for the batch: the listing can hold 100k paths, and copying or
    // scanning it per hold would make a room-wide seed quadratic in the grant size.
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

  /**
   * Puts this folder's text for `path` into the room, which is what a hold on a path nothing has
   * arrived for is asking for. A guest does nothing here: it has no folder to answer from.
   *
   * One seed per path at a time. The room can ask for the same path twice while the first ask is
   * still reading the folder — the hold this process itself just took comes back as the room's
   * open set, and a `documentsChanged` and an `awaitDocument` for one path are two callers of
   * this. The `engine.has` check and the insertion below are a check-then-act across
   * `readGrantedFile`'s await, so without the map both callers would find no document and each
   * insert the whole file, doubling the room's text; a second ask joins the seed already in
   * flight instead. The insertion lands in the replica before the call returns, so a completed
   * seed needs no memory of its own — the next ask is answered by `engine.has`.
   *
   * The map is not the whole of that check-then-act: the room can deliver the document into this
   * replica *while* the seed's own folder read is in flight, which no second ask is needed for.
   * `readAndSeed` takes the same look again once the read is over.
   */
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
    // A seed the room asked for is gated on the listing, as a read is: the room's hold is a
    // peer's ask, and a folder file the host's walk never granted is not the room's to pull
    // in by holding its name. A seed this seat's own tools ask for is not gated here: the
    // caller is the folder's own agent, and `read` already applies the listing gate itself
    // before it ever waits for a document.
    // A batch from a session that has since been left: its listing set and folder are the
    // old session's, and seeding from them would read the old folder into whatever follows.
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

  /**
   * The folder read and the one insertion a seed is, shared by every ask that joined it. The
   * replica is asked a second time between the two: what the read took may have been overtaken by
   * the room, and the room's text is the one that stays.
   */
  private async readAndSeed(engine: SessionEngine, root: string, path: string): Promise<void> {
    const read = await readGrantedFile(root, path);
    if (read.kind === 'refused') {
      throw new SessionRefused(read.cause, `${path} is in the room's open set and the grant will not read it`);
    }
    // The room can deliver the document while this folder is being read: the hold that asked for
    // the seed and the arrival are two things, and only the guard above saw the replica before the
    // read. A working copy is the truth for a path nothing has arrived for, and not for one that
    // has — so what arrived stays, and the file's text does not go in on top of it. Without this
    // the room holds the file's text twice, which is what an edit then refuses as ambiguous.
    if (engine.has(path)) {
      return;
    }
    engine.insert(path, 0, toCrdt(read.text));
    // The host's own seed is a change this seat already knows about, so it moves the watermark
    // rather than waiting to be reported back. It is also what a guest's first edit is diffed
    // against, which is why a host sees a hunk and not an arrival.
    this.baseline.set(path, engine.text(path));
  }

  /**
   * Waits for the room's document for `path`, bounded. A host answers its own ask from its
   * folder first; a guest waits for the host to seed it, re-reading the predicate on the room's
   * events and on a poll, and gives up at its own deadline with what it saw.
   *
   * Two things can be missing, and they are waited for apart, because only the second is a refusal
   * this adapter has any right to report. A connection whose key no state commits yet publishes
   * nothing but its announcement (`§13.1`'s step 4), so the hold it took on `path` has not reached
   * the room and its request for what this replica lacks has not gone out: nothing has been asked
   * for, whatever the room holds. `§7.1` lets a host fold a joiner's announcement into the publish
   * window the state that answered an earlier one opened, so the wait for that is the room's own
   * `awareness_renew_ms` (`§8.2`) — the number the room advertises, and never a longer deadline of
   * this adapter's own. The document's own deadline starts once this seat can ask, which is the
   * only moment a wait for it is a wait for an answer.
   */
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

  /**
   * Waits for a state that commits this seat's own key, which is what lets it publish at all.
   *
   * A connection no state commits publishes nothing but its announcement (`§13.1`'s step 4), its
   * holds included — which is why a hold on a path nothing has arrived for asks the room for
   * nothing until the seat is committed, and why a wait for the document a hold is about has to
   * come after this one. The bound is the room's own renewal window (`§7.1`, `§8.2`) plus a round
   * trip, so a room that advertises a different clock is waited for on that number.
   */
  private async awaitSeat(): Promise<boolean> {
    if (this.seatCommitted()) {
      return true;
    }
    return await this.until(() => this.seatCommitted(), this.seatWaitMs());
  }

  /** Whether a state has committed this seat's own key (`§13.4`), which is what a hold waits on. */
  private seatCommitted(): boolean {
    return this.engine?.appliedRole() !== undefined;
  }

  /** How long a seat may take to be committed: the room's renewal window, plus a round trip. */
  private seatWaitMs(): number {
    const renew = this.engine?.session().keepalive.awareness_renew_ms;
    return typeof renew === 'number' && renew > 0 ? renew + SEAT_MARGIN_MS : this.documentWaitMs;
  }

  /**
   * The host's own write-back, through the same clamp as an incoming change, and through the same
   * one-at-a-time rule: an incoming change for the path can be waiting in the chain when the edit
   * returns, and the folder follows the room, so what is written is the replica's text as this
   * turn finds it rather than the text the edit handed over.
   */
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

  /**
   * A path the room shares: the grant's own name rules, and the room's listing as this replica
   * holds it. The listing is why a read is asked of this and an edit is not: the text of a path
   * no seat is sharing is not in any replica to read, while an edit of a path outside the listing
   * is a document the room carries and nobody has published (`seedRefusal`'s gate is the name
   * rules and the size, not the listing).
   */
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

  /**
   * Waits for a predicate to hold, bounded: the engine's own events are what usually make it
   * true, a poll bounds how long a missed event could go unnoticed, and the deadline ends the
   * wait. The deadline re-reads the predicate, so a wait that lands on the answer is not lost.
   */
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

  /**
   * Waits, briefly, for a listing a join has not been told yet: §7.1's state carries it, and a
   * seat that opened with no documents waits for it the way the companion does (`engine.md` §4).
   *
   * The wait ending either way is why joining an empty room answers with an empty listing rather
   * than a refusal, and it is also why the wait's own answer is not thrown away: through this
   * interface an empty folder and a listing still on its way are the same absent number, so a
   * listing that never arrived is recorded with the wait that expired. `status` then says which
   * of the two this was instead of reporting both as an empty room.
   */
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

  /**
   * A room change to one document. The watermark a wait reads is not touched here — a wait finds
   * the change by comparing the document against it — but a notification, when the client asked
   * for one, is built now from the previous text this session announced.
   */
  private recordDocument(path: string): void {
    const engine = this.engine;
    if (this.notifyEnabled && this.notify !== undefined && engine !== undefined && engine.has(path)) {
      const current = engine.text(path);
      // The first announcement of a path this seat has already accounted for — its own edit, or
      // a seed — is a delta from that, not an arrival: the watermark is the fallback before this
      // channel has one of its own.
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

  /** Announces one document's change, at most once per path per window and never in a storm. */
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

  /** A roster change: who joined and who left, for a notification and for a wait's own line. */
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

  /**
   * What changed since the last wait, and the act of marking it reported. `undefined` means
   * there is nothing to say, which is what leaves a wait blocked rather than spinning.
   */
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
      // A room that is no longer live would otherwise keep a wait until its deadline for an
      // answer that is not coming.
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

  /** One watched path as it stands against the watermark, or `undefined` if it has not moved. */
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

  /** The paths a wait watches when the caller named none: the grant, the open set, and the last seen. */
  private defaultWatch(): readonly string[] {
    const engine = this.requireLive('waiting for a change');
    return [
      ...new Set([...engine.grantedPaths(), ...engine.session().documents, ...this.baseline.keys()]),
    ];
  }


  /** A report that carries no change: a deadline that passed, or a room that ended. */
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

  /**
   * Settles every wait this session is holding, with the ended report. Used when the session
   * is left and when the transport's input ends: a `wait_for_change` held to its deadline must
   * not hold the process past the client that closed stdin. It is the session that is gone and
   * not the room, so the report says nothing about a connection that may come back.
   */
  endWaits(): void {
    for (const end of [...this.waitEnders]) {
      end();
    }
    this.waitEnders.clear();
  }

  /** The report a wait gets when the session it was watching is left: nothing, and no deadline. */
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

  /** Keeps a refusal nobody asked for, so that `status` can report a host that has fallen behind. */
  private note(path: string | undefined, cause: SessionRefusal, message: string): void {
    this.problems.push({ path, cause, message });
    while (this.problems.length > this.problemLimit) {
      this.problems.shift();
    }
  }
}

/** How often a bounded wait re-reads its predicate between the events that wake it. */
const POLL_MS = 20;

/**
 * How long a wait lets the room go quiet after a wake before it reports. One edit can be several
 * frames, and a report between two of them would describe half a change.
 */
const WAIT_SETTLE_MS = 50;

/**
 * The largest report one wait or notification carries, in UTF-8 bytes of its rendered text. A
 * report that hits it says how many changes it left out, and those stay pending for the next
 * wait rather than being marked reported.
 */
export const MAX_REPORT_BYTES = 16 * 1024;

/** How often one path may be announced: a burst of keystrokes is one notification per window. */
const NOTIFY_PER_PATH_MS = 500;

/** How many notifications may go out in one window, across every path. */
const NOTIFY_MAX_PER_WINDOW = 20;
const NOTIFY_WINDOW_MS = 1_000;

/** How many names a roster notification carries. */
const NOTIFY_MAX_NAMES = 8;

/** The bytes one reported change costs, for the bound on a whole report. */
function sizeOfChange(change: PathChange): number {
  let total = Buffer.byteLength(change.path, 'utf8') + 1;
  for (const line of change.hunk) {
    total += Buffer.byteLength(line, 'utf8') + 1;
  }
  return total;
}

/** How many distinct seats a report names, without resolving a single cursor. */
function participantCount(info: SessionInfo): number {
  const seen = new Set<string>();
  seen.add(info.peer.peer_id);
  for (const peer of info.peers) {
    seen.add(peer.peer_id);
  }
  return seen.size;
}

/**
 * What a wait the room's own clocks bound is given beside them: one round trip, for the state a
 * host seals and the frame it reaches this seat as, so a wait on the room's number does not expire
 * on the same millisecond the room's own answer was sent in.
 */
const SEAT_MARGIN_MS = 1_000;

/** How often a published cursor is renewed when neither the caller nor the room names a window. */
const DEFAULT_CURSOR_RENEW_MS = 15_000;


/** A caller's change, checked against the text it says it changes. Absent checks fail as indices. */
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

/** Over the bytes a session will carry, by the same bound a listing walk applies to a file. */
function overBound(text: string): boolean {
  return text.length > MAX_GRANT_FILE_BYTES || Buffer.byteLength(text, 'utf8') > MAX_GRANT_FILE_BYTES;
}

/**
 * Writes the room's text into the folder a host shares, through the same clamp a read of it goes
 * through: `writeGrantedFile` resolves every segment inside the descriptor of the directory before
 * it and opens the leaf `O_NOFOLLOW` through that descriptor, so a name swapped for a symbolic
 * link is refused where it is opened rather than followed. The read that decides *whether* the
 * write is needed is a separate resolution of the same path and is never what authorises the
 * write. What is left over is what `readGrantedFile` leaves: a segment that is a mount point, and
 * a platform without `/proc/self/fd`, where the steps are checked by name.
 */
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

/**
 * The code a problem is recorded under. A refusal made here carries its own — most of them are the
 * grant's ruling on the path — and anything else has no code of its own to keep, so it is recorded
 * as nothing having been there, which is what a read that failed for a reason of its own amounts to.
 */
function causeOf(error: unknown): SessionRefusal {
  return error instanceof SessionRefused ? error.code : 'missing';
}

/** An error's own sentence, for a problem nobody asked for. */
function sentence(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
/**
 * `text` read back without `secret` in it, when there is one to take out. An invite's fragment is
 * a room key, and a refusal that quotes the link is a refusal that can be logged, shown or written
 * to a file with the key in it; an address a caller hands to `host` is taken out for the same
 * reason, because an invite handed where an address belongs is such a link.
 *
 * `secret` is the one string this server knows could be a credential, and it is the caller's own:
 * an engine that fails after minting a link of its own is not reached, because a host that fails
 * never has an invite in this process's hands. An empty secret is nothing to take out, and
 * splitting on it would put the placeholder between every two characters of the message instead.
 */
function masked(secret: string, text: string, placeholder = '[invite]'): string {
  return secret === '' ? text : text.split(secret).join(placeholder);
}
