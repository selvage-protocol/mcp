import { sessionBase } from '../../vendor/engine/index.ts';
import type {
  AwarenessState,
  EngineEvent,
  EngineEventListener,
  OffsetSelection,
  PeerInfo,
  Presence,
  Role,
  Selection,
  SessionBase,
  SessionInfo,
} from '../../vendor/engine/index.ts';
import { SessionRefused } from '../../src/session.ts';
import type {
  EngineFactory,
  HostEngineOptions,
  JoinEngineOptions,
  SessionEngine,
  SessionRefusal,
} from '../../src/session.ts';
import assert from 'node:assert/strict';

export const INVITE = `ws://room.example/session?room=room-1&token=tok-1#k=${'a'.repeat(43)}&h=${'b'.repeat(43)}`;

export function refused(code: SessionRefusal): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof SessionRefused, `expected a refusal, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    return true;
  };
}

const BASE = sessionBase('ws://stub.invalid');
if (BASE === undefined) {
  throw new Error('the stub names a base the engine refuses, which cannot happen');
}

export function peer(
  peerId: string,
  displayName: string,
  role: Role,
  awarenessClientId?: number,
): PeerInfo {
  return {
    peer_id: peerId,
    display_name: displayName,
    role,
    ...(awarenessClientId === undefined ? {} : { awareness_client_id: awarenessClientId }),
  };
}

export interface StubOptions {
  readonly roomId?: string;
  readonly role?: Role;
  readonly committed?: boolean;
  readonly keepalive?: SessionInfo['keepalive'];
  readonly invite?: string | undefined;
  readonly listing?: readonly string[];
  readonly documents?: readonly string[];
  readonly texts?: ReadonlyMap<string, string>;
  readonly self?: PeerInfo;
  readonly peers?: readonly PeerInfo[];
  readonly presence?: readonly Presence[];
  readonly resolveSelection?: (path: string, selection: Selection) => OffsetSelection | undefined;
  readonly onOpen?: (path: string, engine: StubEngine) => void;
  readonly onHas?: (path: string, engine: StubEngine) => void;
  readonly onText?: (path: string, engine: StubEngine) => void;
}

export class StubEngine implements SessionEngine {
  readonly calls: string[] = [];
  readonly roomId: string;
  role: Role;
  invite: string | undefined;
  listing: readonly string[];
  documents: readonly string[];
  readonly texts: Map<string, string>;
  readonly self: PeerInfo;
  peers: readonly PeerInfo[];
  presenceList: readonly Presence[];
  connected = true;
  committed: boolean;
  keepalive: SessionInfo['keepalive'];

  private readonly listeners = new Set<EngineEventListener>();
  private readonly onOpen: ((path: string, engine: StubEngine) => void) | undefined;
  private readonly onHas: ((path: string, engine: StubEngine) => void) | undefined;
  private readonly onText: ((path: string, engine: StubEngine) => void) | undefined;
  private readonly resolve: ((path: string, selection: Selection) => OffsetSelection | undefined) | undefined;

  constructor(options: StubOptions = {}) {
    this.roomId = options.roomId ?? 'room-1';
    this.role = options.role ?? 'guest';
    this.committed = options.committed ?? true;
    this.keepalive = options.keepalive ?? {
      ping_interval_ms: 15_000,
      awareness_renew_ms: 5_000,
      awareness_expire_ms: 15_000,
    };
    this.invite = options.invite;
    this.listing = [...(options.listing ?? [])];
    this.documents = [...(options.documents ?? [])];
    this.texts = new Map(options.texts ?? []);
    this.self = options.self ?? peer('self', 'agent', options.role ?? 'guest');
    this.peers = [...(options.peers ?? [])];
    this.presenceList = [...(options.presence ?? [])];
    this.onOpen = options.onOpen;
    this.onHas = options.onHas;
    this.onText = options.onText;
    this.resolve = options.resolveSelection;
  }

  session(): SessionInfo {
    return {
      roomId: this.roomId,
      role: this.role,
      peer: this.self,
      peers: [...this.peers],
      documents: [...this.documents],
      capabilities: [],
      keepalive: { ...this.keepalive },
      baseUrl: BASE as SessionBase,
    };
  }

  appliedRole(): Role | undefined {
    return this.committed ? this.role : undefined;
  }

  text(path: string): string {
    const current = this.texts.get(path) ?? '';
    this.onText?.(path, this);
    return current;
  }

  has(path: string): boolean {
    this.onHas?.(path, this);
    return this.texts.has(path);
  }

  async open(path: string): Promise<void> {
    this.calls.push(`open ${path}`);
    this.onOpen?.(path, this);
  }

  async close(path: string): Promise<void> {
    this.calls.push(`close ${path}`);
  }

  insert(path: string, index: number, text: string): void {
    this.calls.push(`insert ${path} ${index} ${JSON.stringify(text)}`);
    const current = this.text(path);
    this.texts.set(path, current.slice(0, index) + text + current.slice(index));
  }

  delete(path: string, index: number, length: number): void {
    this.calls.push(`delete ${path} ${index} ${length}`);
    const current = this.text(path);
    this.texts.set(path, current.slice(0, index) + current.slice(index + length));
  }

  setSelection(path: string, selection: OffsetSelection): void {
    this.calls.push(`setSelection ${path} ${selection.anchor}..${selection.head}`);
  }

  setAwareness(state: AwarenessState | null): void {
    this.calls.push(`setAwareness ${state === null ? 'null' : JSON.stringify(state)}`);
  }

  presence(): Presence[] {
    return [...this.presenceList];
  }

  resolveSelection(path: string, selection: Selection): OffsetSelection | undefined {
    return this.resolve?.(path, selection);
  }

  on(listener: EngineEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  inviteUrl(): string | undefined {
    return this.invite;
  }

  async disconnect(): Promise<void> {
    this.calls.push('disconnect');
    this.connected = false;
    this.listeners.clear();
  }

  async closeRoom(): Promise<boolean> {
    this.calls.push('closeRoom');
    return this.role === 'host';
  }

  async rename(displayName: string): Promise<void> {
    this.calls.push(`rename ${displayName}`);
    this.self.display_name = displayName;
  }

  async grant(paths: readonly string[]): Promise<void> {
    this.calls.push(`grant ${paths.join(',')}`);
    this.listing = [...paths];
  }

  grantedPaths(): string[] {
    return [...this.listing];
  }

  emit(event: EngineEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  remote(path: string, text: string): void {
    this.texts.set(path, text);
  }
}

export class StubFactory implements EngineFactory {
  readonly hosted: HostEngineOptions[] = [];
  readonly joined: JoinEngineOptions[] = [];
  hostResult: StubEngine | undefined;
  hostError: unknown;
  joinResult: StubEngine | undefined;
  joinError: unknown;

  constructor(engine?: StubEngine) {
    this.hostResult = engine;
    this.joinResult = engine;
  }

  async host(options: HostEngineOptions): Promise<StubEngine> {
    this.hosted.push(options);
    if (this.hostError !== undefined) {
      throw this.hostError;
    }
    return this.hostResult ?? new StubEngine({ role: 'host' });
  }

  async join(options: JoinEngineOptions): Promise<StubEngine> {
    this.joined.push(options);
    if (this.joinError !== undefined) {
      throw this.joinError;
    }
    return this.joinResult ?? new StubEngine();
  }
}
