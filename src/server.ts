import {
  INVALID_PARAMS,
  INVALID_REQUEST,
  INTERNAL_ERROR,
  METHOD_NOT_FOUND,
  NOT_INITIALIZED,
  errorResponse,
  requestParams,
  result,
} from './jsonrpc.ts';
import type { JsonRpcNotification, JsonRpcRequest, JsonRpcResponse } from './jsonrpc.ts';
import { LOG_LEVELS } from './notify.ts';
import type { LoggingControl } from './notify.ts';
import { ToolRegistry } from './registry.ts';
import type { ToolDescription } from './registry.ts';

export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export interface ServerInfo {
  readonly name: string;
  readonly version: string;
}

export interface ServerOptions {
  readonly serverInfo: ServerInfo;
  readonly registry?: ToolRegistry;
  readonly instructions?: string;
  readonly logging?: LoggingControl;
  readonly log?: (message: string) => void;
}

export type Phase = 'fresh' | 'initializing' | 'ready';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function negotiateVersion(requested: string): string {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : LATEST_PROTOCOL_VERSION;
}

export class Server {
  private readonly serverInfo: ServerInfo;
  private readonly registry: ToolRegistry;
  private readonly instructions: string | undefined;
  private readonly logging: LoggingControl | undefined;
  private readonly log: (message: string) => void;
  private currentPhase: Phase = 'fresh';

  constructor(options: ServerOptions) {
    this.serverInfo = options.serverInfo;
    this.registry = options.registry ?? new ToolRegistry();
    this.instructions = options.instructions;
    this.logging = options.logging;
    this.log = options.log ?? (() => undefined);
  }

  get phase(): Phase {
    return this.currentPhase;
  }

  async answer(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    switch (request.method) {
      case 'initialize':
        return this.initialize(request);
      case 'ping':
        return result(request.id, {});
      case 'tools/list':
        return this.gated(request, () => this.listTools(request));
      case 'tools/call':
        return this.gated(request, () => this.callTool(request));
      case 'logging/setLevel':
        return this.gated(request, () => this.setLogLevel(request));
      // No server/discover case. Its METHOD_NOT_FOUND is how a 2026-07-28
      // client detects a legacy server and falls back to initialize.
      default:
        this.log(`refusing unknown method ${request.method}`);
        return errorResponse(request.id, {
          code: METHOD_NOT_FOUND,
          message: `Method not found: ${request.method}`,
        });
    }
  }

  notify(notification: JsonRpcNotification): void {
    if (notification.method === 'notifications/initialized') {
      if (this.currentPhase === 'initializing') {
        this.currentPhase = 'ready';
        return;
      }
      this.log(`ignoring notifications/initialized while ${this.currentPhase}`);
      return;
    }
    this.log(`ignoring notification ${notification.method}`);
  }

  private async gated(
    request: JsonRpcRequest,
    work: () => JsonRpcResponse | Promise<JsonRpcResponse>,
  ): Promise<JsonRpcResponse> {
    if (this.currentPhase === 'fresh') {
      this.log(`refusing ${request.method} before initialize`);
      return errorResponse(request.id, {
        code: NOT_INITIALIZED,
        message: 'Bad Request: Server not initialized',
      });
    }
    return work();
  }

  private initialize(request: JsonRpcRequest): JsonRpcResponse {
    if (this.currentPhase !== 'fresh') {
      this.log('refusing a second initialize');
      return errorResponse(request.id, {
        code: INVALID_REQUEST,
        message: 'Invalid Request: Server already initialized',
      });
    }
    const read = requestParams(request);
    if (!read.ok) {
      return errorResponse(request.id, read.error);
    }
    const requested = read.params['protocolVersion'];
    if (typeof requested !== 'string') {
      return errorResponse(request.id, {
        code: INVALID_PARAMS,
        message: 'Invalid params: "protocolVersion" is missing or is not a string',
      });
    }
    for (const name of ['capabilities', 'clientInfo']) {
      const value = read.params[name];
      if (value !== undefined && !isRecord(value)) {
        return errorResponse(request.id, {
          code: INVALID_PARAMS,
          message: `Invalid params: "${name}" is not an object`,
        });
      }
    }
    this.currentPhase = 'initializing';
    const negotiated = negotiateVersion(requested);
    this.log(`initialized on protocol ${negotiated} (client asked for ${requested})`);
    return result(request.id, {
      protocolVersion: negotiated,
      capabilities: { tools: {}, ...(this.logging === undefined ? {} : { logging: {} }) },
      serverInfo: { name: this.serverInfo.name, version: this.serverInfo.version },
      ...(this.instructions === undefined ? {} : { instructions: this.instructions }),
    });
  }

  private listTools(request: JsonRpcRequest): JsonRpcResponse {
    const read = requestParams(request);
    if (!read.ok) {
      return errorResponse(request.id, read.error);
    }
    const cursor = read.params['cursor'];
    if (cursor !== undefined) {
      return errorResponse(request.id, {
        code: INVALID_PARAMS,
        message:
          typeof cursor === 'string'
            ? 'Invalid params: this server lists every tool in one page and issued no cursor'
            : 'Invalid params: "cursor" is not a string',
      });
    }
    const tools: readonly ToolDescription[] = this.registry.list();
    return result(request.id, { tools });
  }

  private setLogLevel(request: JsonRpcRequest): JsonRpcResponse {
    if (this.logging === undefined) {
      return errorResponse(request.id, {
        code: METHOD_NOT_FOUND,
        message: 'Method not found: logging/setLevel',
      });
    }
    const read = requestParams(request);
    if (!read.ok) {
      return errorResponse(request.id, read.error);
    }
    const level = read.params['level'];
    if (typeof level !== 'string' || !(LOG_LEVELS as readonly string[]).includes(level)) {
      return errorResponse(request.id, {
        code: INVALID_PARAMS,
        message: `Invalid params: "level" is not one of ${LOG_LEVELS.join(', ')}`,
      });
    }
    this.logging?.setLevel(level as (typeof LOG_LEVELS)[number]);
    return result(request.id, {});
  }

  private async callTool(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    const read = requestParams(request);
    if (!read.ok) {
      return errorResponse(request.id, read.error);
    }
    const name = read.params['name'];
    if (typeof name !== 'string' || name === '') {
      return errorResponse(request.id, {
        code: INVALID_PARAMS,
        message: 'Invalid params: "name" is missing or is not a tool name',
      });
    }
    const args = read.params['arguments'];
    if (args !== undefined && !isRecord(args)) {
      return errorResponse(request.id, {
        code: INVALID_PARAMS,
        message: 'Invalid params: "arguments" is not an object',
      });
    }
    const outcome = await this.registry.call(name, args ?? {});
    switch (outcome.kind) {
      case 'called':
        return result(request.id, outcome.result);
      case 'unknownTool':
        this.log(`refusing an unknown tool: ${name}`);
        return errorResponse(request.id, {
          code: INVALID_PARAMS,
          message: `Invalid params: no tool named "${name}"`,
        });
      case 'invalidArguments':
        return errorResponse(request.id, {
          code: INVALID_PARAMS,
          message: `Invalid params for "${name}": ${outcome.problems.join('; ')}`,
          data: { problems: outcome.problems },
        });
      case 'failed':
        this.log(`tool ${name} failed: ${outcome.reason}`);
        return errorResponse(request.id, {
          code: INTERNAL_ERROR,
          message: `Internal error: ${name} failed`,
        });
    }
  }
}
