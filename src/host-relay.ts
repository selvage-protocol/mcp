/**
 * The relay a host runs in its own process, so hosting a folder needs no `selvaged` deployed
 * beside it.
 *
 * It is the server half of `selvage/2` (`PROTOCOL.md` §2, §5, §6, §9) and nothing more: a room is
 * membership, and every frame past the handshake is relayed to the room's other seats without
 * being read — signatures, counters, roles, holds and CRDT sync are peer-side facts. The wire is
 * unchanged from a standalone server's, so a guest joins with the invite it was handed and cannot
 * tell which one answered.
 *
 * What it is not: the reference server. There is no connection cap, no inbound budget, no host
 * return, and the page a person would open is not served here — `/meta` and `/session` are the
 * whole surface. The bounds below are the ones a room can be held to without them.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';

import { WebSocketServer } from 'ws';
import type { RawData, WebSocket } from 'ws';

import {
  CLIENT_CAPABILITIES,
  DEFAULT_KEEPALIVE,
  MAX_DISPLAY_NAME_UNITS,
  WIRE_VERSION,
  code,
  event,
} from '../vendor/engine/index.ts';
// The close numbers and the endpoint path are `selvage/2` names the engine's seam does not
// re-export: a client only reads the numbers off a socket it is being closed on.
import { ENDPOINT_PATH, close } from '../vendor/engine/envelope.ts';

/** The most peers one room seats (§2.1). */
const MAX_PEERS_PER_ROOM = 128;

/** The largest frame this relay reads or writes (§2.1). Over it, `ws` drops the connection. */
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

/** How long a connection may sit unseated before `session.hello` is demanded of it (§2.1, §5). */
const HELLO_TIMEOUT_MS = 10_000;

/** The most one connection may be sent ahead of reading it (§2.1). Past it, the peer is dropped. */
const MAX_QUEUE_BYTES = 32 * 1024 * 1024;

/** How many ping intervals may pass unanswered before the connection is dropped (§2.1). */
const MISSED_PINGS = 2;

/**
 * How long a room survives its last connection ending (`§9`): a room is still joinable
 * throughout, and the deadline is cancelled by the connection that comes back.
 */
const ROOM_GRACE_MS = 30_000;

/** How long the host answers `tailscale ip -4` before its LAN address is used instead. */
const TAILSCALE_TIMEOUT_MS = 1_000;

/** A peer as `selvage/2` records it (§6.1): no role, because the room's state assigns that. */
interface RelayPeer {
  peer_id: string;
  display_name: string;
  awareness_client_id?: number;
}

interface Client {
  readonly id: string;
  readonly socket: WebSocket;
  peer: RelayPeer;
  roomId?: string;
  seated: boolean;
  /** Whether the last ping was answered, which is how a dead socket is found. */
  alive: boolean;
  /** Pings sent since the last pong; the connection ends when this reaches `MISSED_PINGS`. */
  missed: number;
  /** The deadline for this connection to seat itself, cleared once it has. */
  helloTimer?: ReturnType<typeof setTimeout>;
}

interface Room {
  readonly id: string;
  readonly token: string;
  readonly peers: Set<string>;
  /** The grace deadline, armed once the room holds no connection. */
  reap?: ReturnType<typeof setTimeout>;
}

export interface HostRelayOptions {
  /** The address an invite should name, overriding what this host works out for itself. */
  advertiseHost?: string;
  /** The port to listen on; `0`, the default, asks the system for one. */
  port?: number;
}

export interface HostRelay {
  /** The server base a room is minted at: `ws://<advertised host>:<port>`. */
  readonly baseUrl: string;
  /** Ends the listener and every connection on it. */
  stop(): Promise<void>;
}

/**
 * Starts a relay on every interface, at an ephemeral port unless one is named, and answers with
 * the base URL an invite should carry: the host's Tailscale address when it has one, else its
 * first non-internal IPv4 address, else the loopback — so a guest reaches it over the tailnet or
 * the LAN without a port forward.
 */
export async function startHostRelay(options: HostRelayOptions = {}): Promise<HostRelay> {
  const clients = new Map<string, Client>();
  const rooms = new Map<string, Room>();

  const meta = JSON.stringify({
    server: 'selvage-mcp host relay',
    wire_versions: [WIRE_VERSION],
    capabilities: [...CLIENT_CAPABILITIES],
    keepalive: { ...DEFAULT_KEEPALIVE, room_grace_ms: ROOM_GRACE_MS },
    roles: ['host', 'guest'],
  });
  const http = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    if (incoming.url?.split('?')[0] !== '/meta') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(meta);
  });
  const sockets = new WebSocketServer({
    server: http,
    maxPayload: MAX_FRAME_BYTES,
    verifyClient: (info, done) => {
      const path = (info.req.url ?? '').split('?')[0];
      done(path === ENDPOINT_PATH, 404, 'Not Found');
    },
  });

  // --- the room --------------------------------------------------------------

  /** Whether sending `bytes` more to this peer would pass its queue bound (§2.1). */
  const overQueue = (client: Client, bytes: number): boolean => {
    if (client.socket.bufferedAmount + bytes > MAX_QUEUE_BYTES) {
      client.socket.terminate();
      return true;
    }
    return false;
  };

  const send = (client: Client, name: string, params: unknown): void => {
    const payload = JSON.stringify({ v: WIRE_VERSION, event: name, params });
    if (!overQueue(client, Buffer.byteLength(payload))) {
      client.socket.send(payload);
    }
  };

  const alert = (client: Client, codeName: string, message: string): void => {
    send(client, event.sessionError, { code: codeName, message });
  };

  /** Answers a refusal: `session.error` and then the close number §11 gives the code. */
  const refuse = (client: Client, codeName: string, message: string): void => {
    alert(client, codeName, message);
    client.socket.close(closeCode(codeName), message);
  };

  const respond = (
    client: Client,
    id: number,
    result: unknown,
    error?: { code: string; message: string },
  ): void => {
    const body = error === undefined ? { result: result ?? {} } : { error };
    const payload = JSON.stringify({ v: WIRE_VERSION, id, ...body });
    if (!overQueue(client, Buffer.byteLength(payload))) {
      client.socket.send(payload);
    }
  };

  const broadcast = (room: Room, name: string, params: unknown, except?: string): void => {
    for (const peerId of room.peers) {
      if (peerId === except) {
        continue;
      }
      const client = clients.get(peerId);
      if (client !== undefined) {
        send(client, name, params);
      }
    }
  };

  const sessionParams = (
    room: Room,
    client: Client,
    extra: { token?: string },
  ): Record<string, unknown> => ({
    room_id: room.id,
    ...(extra.token === undefined ? {} : { token: extra.token }),
    self: client.peer,
    peers: [...room.peers]
      .filter((peerId) => peerId !== client.id)
      .map((peerId) => clients.get(peerId)?.peer)
      .filter((peer): peer is RelayPeer => peer !== undefined),
    capabilities: [...CLIENT_CAPABILITIES],
    keepalive: { ...DEFAULT_KEEPALIVE },
  });

  const armGrace = (room: Room): void => {
    room.reap = setTimeout(() => {
      room.reap = undefined;
      rooms.delete(room.id);
    }, ROOM_GRACE_MS);
  };

  /** A connection is gone: the room is told, and its grace arms when it was the last one. */
  const depart = (client: Client): void => {
    if (client.helloTimer !== undefined) {
      clearTimeout(client.helloTimer);
      client.helloTimer = undefined;
    }
    if (!clients.delete(client.id)) {
      return;
    }
    const room = rooms.get(client.roomId ?? '');
    if (room === undefined) {
      return;
    }
    room.peers.delete(client.id);
    broadcast(room, event.peerLeft, { peer_id: client.id });
    if (room.peers.size === 0) {
      armGrace(room);
    }
  };

  /**
   * The name a hello or rename may seat, judged as the reference server judges it
   * (`validate_name`): a control character anywhere refuses it, and blank or over the bound
   * refuse the trimmed form. `undefined` when the name cannot be seated.
   */
  const validDisplayName = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || /\p{Cc}/u.test(value)) {
      return undefined;
    }
    const trimmed = value.trim();
    if (trimmed === '' || trimmed.length > MAX_DISPLAY_NAME_UNITS) {
      return undefined;
    }
    return trimmed;
  };

  /** The handshake (`§5`): the first text frame seats the connection, minting or joining a room. */
  const hello = (
    client: Client,
    text: string,
    room: string | undefined,
    token: string | undefined,
  ): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      refuse(client, code.badMessage, 'not a session envelope');
      return;
    }
    if (!isRecord(parsed)) {
      refuse(client, code.badMessage, 'not a session envelope');
      return;
    }
    const message = parsed;
    if (message.method !== 'session.hello') {
      refuse(client, code.helloRequired, 'the first method must be session.hello');
      return;
    }
    const params = isRecord(message.params) ? message.params : {};
    const displayName = validDisplayName(params['display_name']);
    if (displayName === undefined) {
      refuse(
        client,
        code.badParams,
        'a display_name is blank, over the bound, or carries control characters',
      );
      return;
    }
    const awareness =
      typeof params['awareness_client_id'] === 'number'
        ? Math.trunc(params['awareness_client_id'])
        : undefined;
    const peer: RelayPeer = {
      peer_id: client.id,
      display_name: displayName,
      ...(awareness === undefined ? {} : { awareness_client_id: awareness }),
    };

    if (room === undefined) {
      // §5.1: a connection that names no room mints one, and the mint is what carries the token.
      const minted: Room = {
        id: `r-${hex(6)}`,
        token: hex(16),
        peers: new Set([client.id]),
      };
      rooms.set(minted.id, minted);
      client.peer = peer;
      client.roomId = minted.id;
      client.seated = true;
      send(client, event.roomCreated, sessionParams(minted, client, { token: minted.token }));
      return;
    }

    const existing = rooms.get(room);
    if (existing === undefined) {
      refuse(client, code.roomUnknown, `no such room: ${room}`);
      return;
    }
    if (token === undefined || token !== existing.token) {
      refuse(client, code.tokenInvalid, 'invalid room token');
      return;
    }
    if (existing.peers.size >= MAX_PEERS_PER_ROOM) {
      refuse(client, 'x.room_full', `the room seats ${String(MAX_PEERS_PER_ROOM)} peers`);
      return;
    }
    // §9: a connection seated inside the grace is the room coming back, so the deadline goes.
    if (existing.reap !== undefined) {
      clearTimeout(existing.reap);
      existing.reap = undefined;
    }
    existing.peers.add(client.id);
    client.peer = peer;
    client.roomId = existing.id;
    client.seated = true;
    send(client, event.roomJoined, sessionParams(existing, client, {}));
    broadcast(existing, event.peerJoined, { peer }, client.id);
  };

  /** A seated connection's text frame: the two requests `selvage/2` defines, and nothing else. */
  const request = (client: Client, text: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      alert(client, code.badMessage, 'not a session envelope');
      return;
    }
    if (!isRecord(parsed)) {
      alert(client, code.badMessage, 'not a session envelope');
      return;
    }
    const message = parsed;
    const id = typeof message.id === 'number' ? Math.trunc(message.id) : undefined;
    if (id === undefined) {
      alert(client, code.badMessage, 'a request needs an id');
      return;
    }
    const room = rooms.get(client.roomId ?? '');
    if (message.method === 'session.hello') {
      respond(client, id, undefined, {
        code: code.alreadySeated,
        message: 'this connection already completed the handshake',
      });
      return;
    }
    if (message.method === 'session.rename') {
      const params = isRecord(message.params) ? message.params : {};
      const displayName = validDisplayName(params['display_name']);
      // §5: a name over the bound is refused rather than truncated, and a refusal leaves the
      // connection seated.
      if (displayName === undefined) {
        respond(client, id, undefined, {
          code: code.badParams,
          message: 'the display_name is blank, over the bound, or carries control characters',
        });
        return;
      }
      if (room === undefined) {
        respond(client, id, undefined, { code: code.roomGone, message: 'the room is gone' });
        return;
      }
      client.peer = { ...client.peer, display_name: displayName };
      respond(client, id, {});
      // §6.2: the mover is told too, so a roster follows that event and no rule about self.
      broadcast(room, event.peerRenamed, {
        peer_id: client.id,
        display_name: displayName,
      });
      return;
    }
    respond(client, id, undefined, {
      code: code.unknownMethod,
      message: `no such method: ${String(message.method)}`,
    });
  };

  /** §3: a payload is relayed to the room's other seats and never read here. */
  const relay = (from: Client, data: RawData): void => {
    const room = rooms.get(from.roomId ?? '');
    if (room === undefined) {
      return;
    }
    const bytes = frameByteLength(data);
    for (const peerId of room.peers) {
      if (peerId === from.id) {
        continue;
      }
      const peer = clients.get(peerId);
      if (peer !== undefined && !overQueue(peer, bytes)) {
        peer.socket.send(data, { binary: true });
      }
    }
  };

  sockets.on('connection', (socket: WebSocket, upgrade: IncomingMessage) => {
    const query = new URLSearchParams((upgrade.url ?? '').split('?')[1] ?? '');
    const room = query.get('room') ?? undefined;
    const token = query.get('token') ?? undefined;
    const id = `p-${hex(8)}`;
    const client: Client = {
      id,
      socket,
      peer: { peer_id: id, display_name: '' },
      seated: false,
      alive: true,
      missed: 0,
    };
    clients.set(id, client);
    client.helloTimer = setTimeout(() => {
      if (!client.seated) {
        refuse(client, code.helloRequired, 'session.hello was not sent in time');
      }
    }, HELLO_TIMEOUT_MS);
    client.helloTimer.unref();

    socket.on('pong', () => {
      client.alive = true;
    });
    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        if (!client.seated) {
          refuse(client, code.badMessage, 'a binary frame before session.hello');
          return;
        }
        relay(client, data);
        return;
      }
      if (!client.seated) {
        hello(client, data.toString(), room, token);
        return;
      }
      request(client, data.toString());
    });
    socket.on('close', () => {
      depart(client);
    });
    socket.on('error', () => {
      depart(client);
    });
  });


  const port = await new Promise<number>((bound, failed) => {
    http.once('error', failed);
    http.listen(options.port ?? 0, '0.0.0.0', () => {
      const address = http.address();
      if (address === null || typeof address === 'string') {
        failed(new Error('the relay did not bind a port'));
        return;
      }
      bound(address.port);
    });
  });
  // §2.1: two unanswered intervals end the connection as an ordinary drop, which is `peer.left`.
  const keepalive = setInterval(() => {
    for (const client of clients.values()) {
      if (!client.alive) {
        client.missed += 1;
        if (client.missed >= MISSED_PINGS) {
          client.socket.terminate();
          continue;
        }
      } else {
        client.missed = 0;
      }
      client.alive = false;
      client.socket.ping();
    }
  }, DEFAULT_KEEPALIVE.ping_interval_ms);

  const host = options.advertiseHost ?? (await advertisedHost());
  let stopped = false;
  return {
    baseUrl: `ws://${host}:${String(port)}`,
    async stop(): Promise<void> {
      if (stopped) {
        return;
      }
      stopped = true;
      clearInterval(keepalive);
      for (const room of rooms.values()) {
        if (room.reap !== undefined) {
          clearTimeout(room.reap);
        }
      }
      rooms.clear();
      for (const client of clients.values()) {
        if (client.helloTimer !== undefined) {
          clearTimeout(client.helloTimer);
          client.helloTimer = undefined;
        }
        client.socket.terminate();
      }
      clients.clear();
      await new Promise<void>((closed) => {
        sockets.close(() => {
          closed();
        });
      });
      await new Promise<void>((closed) => {
        http.close(() => {
          closed();
        });
      });
    },
  };
}

/** The close number a refusal is closed with (§11), so a client reads it by number. */
function closeCode(codeName: string): number {
  switch (codeName) {
    case code.roomUnknown:
      return close.roomUnknown;
    case code.tokenInvalid:
      return close.tokenInvalid;
    case code.roomGone:
      return close.roomGone;
    default:
      return close.protocolError;
  }
}

function frameByteLength(data: RawData): number {
  if (Array.isArray(data)) {
    return data.reduce((sum, part) => sum + part.byteLength, 0);
  }
  return data.byteLength;
}

function hex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * The address an invite names: the host's Tailscale address when the command is there and
 * answers, else the first non-internal IPv4 address, else loopback. A relay nobody can reach is
 * still a mentionable one, and the invite's fragment is the credential either way.
 */
async function advertisedHost(): Promise<string> {
  const tailscale = await tailscaleIpv4();
  if (tailscale !== undefined) {
    return tailscale;
  }
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal && IPV4.test(address.address)) {
        return address.address;
      }
    }
  }
  return '127.0.0.1';
}

function tailscaleIpv4(): Promise<string | undefined> {
  return new Promise((done) => {
    execFile('tailscale', ['ip', '-4'], { timeout: TAILSCALE_TIMEOUT_MS }, (error, stdout) => {
      if (error !== null) {
        done(undefined);
        return;
      }
      const first = stdout
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line !== '');
      done(first !== undefined && IPV4.test(first) ? first : undefined);
    });
  });
}
