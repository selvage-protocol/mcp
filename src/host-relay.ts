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
import { ENDPOINT_PATH, close } from '../vendor/engine/envelope.ts';

const MAX_PEERS_PER_ROOM = 128;

const MAX_FRAME_BYTES = 8 * 1024 * 1024;

const HELLO_TIMEOUT_MS = 10_000;

const MAX_QUEUE_BYTES = 32 * 1024 * 1024;

const MISSED_PINGS = 2;

const ROOM_GRACE_MS = 30_000;

const TAILSCALE_TIMEOUT_MS = 1_000;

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
  alive: boolean;
  missed: number;
  helloTimer?: ReturnType<typeof setTimeout>;
}

interface Room {
  readonly id: string;
  readonly token: string;
  readonly peers: Set<string>;
  reap?: ReturnType<typeof setTimeout>;
}

export interface HostRelayOptions {
  advertiseHost?: string;
  port?: number;
}

export interface HostRelay {
  readonly baseUrl: string;
  stop(): Promise<void>;
}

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

  const overQueue = (client: Client, bytes: number): boolean => {
    if (client.socket.bufferedAmount + bytes > MAX_QUEUE_BYTES) {
      client.socket.terminate();
      return true;
    }
    return false;
  };

  /** Sends one text payload to a peer, or ends it when the queue bound would pass. */
  const transmit = (client: Client, payload: string): void => {
    if (!overQueue(client, Buffer.byteLength(payload, 'utf8'))) {
      client.socket.send(payload);
    }
  };

  const send = (client: Client, name: string, params: unknown): void => {
    transmit(client, JSON.stringify({ v: WIRE_VERSION, event: name, params }));
  };

  const alert = (client: Client, codeName: string, message: string): void => {
    send(client, event.sessionError, { code: codeName, message });
  };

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
    transmit(client, JSON.stringify({ v: WIRE_VERSION, id, ...body }));
  };

  const broadcast = (room: Room, name: string, params: unknown, except?: string): void => {
    const payload = JSON.stringify({ v: WIRE_VERSION, event: name, params });
    for (const peerId of room.peers) {
      if (peerId === except) {
        continue;
      }
      const client = clients.get(peerId);
      if (client !== undefined) {
        transmit(client, payload);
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

  const roomOf = (client: Client): Room | undefined =>
    client.roomId === undefined ? undefined : rooms.get(client.roomId);

  const depart = (client: Client): void => {
    if (client.helloTimer !== undefined) {
      clearTimeout(client.helloTimer);
      client.helloTimer = undefined;
    }
    if (!clients.delete(client.id)) {
      return;
    }
    const room = roomOf(client);
    if (room === undefined) {
      return;
    }
    room.peers.delete(client.id);
    broadcast(room, event.peerLeft, { peer_id: client.id });
    if (room.peers.size === 0) {
      armGrace(room);
    }
  };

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

  const parseEnvelope = (text: string): Record<string, unknown> | undefined => {
    try {
      const parsed: unknown = JSON.parse(text);
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };

  const paramsOf = (message: Record<string, unknown>): Record<string, unknown> =>
    isRecord(message.params) ? message.params : {};

  const hello = (
    client: Client,
    text: string,
    room: string | undefined,
    token: string | undefined,
  ): void => {
    const message = parseEnvelope(text);
    if (message === undefined) {
      refuse(client, code.badMessage, 'not a session envelope');
      return;
    }
    if (message.method !== 'session.hello') {
      refuse(client, code.helloRequired, 'the first method must be session.hello');
      return;
    }
    const params = paramsOf(message);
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

  const request = (client: Client, text: string): void => {
    const message = parseEnvelope(text);
    if (message === undefined) {
      alert(client, code.badMessage, 'not a session envelope');
      return;
    }
    const id = typeof message.id === 'number' ? Math.trunc(message.id) : undefined;
    if (id === undefined) {
      alert(client, code.badMessage, 'a request needs an id');
      return;
    }
    const room = roomOf(client);
    if (message.method === 'session.hello') {
      respond(client, id, undefined, {
        code: code.alreadySeated,
        message: 'this connection already completed the handshake',
      });
      return;
    }
    if (message.method === 'session.rename') {
      const params = paramsOf(message);
      const displayName = validDisplayName(params['display_name']);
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

  const relay = (from: Client, data: RawData): void => {
    const room = roomOf(from);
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
