export type RequestId = string | number;

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: RequestId;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResultResponse {
  readonly jsonrpc: '2.0';
  readonly id: RequestId;
  readonly result: unknown;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: '2.0';
  readonly id?: RequestId;
  readonly error: JsonRpcError;
}

export type JsonRpcResponse = JsonRpcResultResponse | JsonRpcErrorResponse;

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const NOT_INITIALIZED = -32000;

export function result(id: RequestId, value: unknown): JsonRpcResultResponse {
  return { jsonrpc: '2.0', id, result: value };
}

// Omit id instead of sending null. MCP ids are never null, so an unreadable
// one cannot be echoed.
export function errorResponse(id: RequestId | undefined, error: JsonRpcError): JsonRpcErrorResponse {
  return id === undefined ? { jsonrpc: '2.0', error } : { jsonrpc: '2.0', id, error };
}

export function encode(message: JsonRpcMessage): string {
  return `${JSON.stringify(message)}\n`;
}

export type ParsedLine =
  | { readonly kind: 'request'; readonly request: JsonRpcRequest }
  | { readonly kind: 'notification'; readonly notification: JsonRpcNotification }
  | { readonly kind: 'unsolicited'; readonly reason: string }
  | { readonly kind: 'fault'; readonly error: JsonRpcError; readonly id?: RequestId };

function isRequestId(value: unknown): value is RequestId {
  return (
    typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readableId(value: Record<string, unknown>): RequestId | undefined {
  return isRequestId(value['id']) ? value['id'] : undefined;
}

export function parseLine(line: string): ParsedLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error: unknown) {
    return {
      kind: 'fault',
      error: {
        code: PARSE_ERROR,
        message: `Parse error: ${error instanceof Error ? error.message : 'the line is not JSON'}`,
      },
    };
  }

  if (Array.isArray(parsed)) {
    return {
      kind: 'fault',
      error: { code: INVALID_REQUEST, message: 'Invalid Request: batches are not part of MCP' },
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: 'fault',
      error: { code: INVALID_REQUEST, message: 'Invalid Request: the message is not an object' },
    };
  }

  const id = readableId(parsed);
  const malformed = (message: string): ParsedLine => ({
    kind: 'fault',
    error: { code: INVALID_REQUEST, message },
    ...(id === undefined ? {} : { id }),
  });

  if (parsed['jsonrpc'] !== '2.0') {
    return malformed('Invalid Request: the message does not say "jsonrpc": "2.0"');
  }

  const method = parsed['method'];
  if (method === undefined) {
    if (parsed['result'] !== undefined || parsed['error'] !== undefined) {
      const { result: replied } = parsed;
      return {
        kind: 'unsolicited',
        reason: `a response (id ${JSON.stringify(parsed['id'])}, ${'error' in parsed ? 'error' : `result ${JSON.stringify(replied)}`}) to a request this server never sent`,
      };
    }
    return malformed('Invalid Request: the message has neither a method nor a result');
  }
  if (typeof method !== 'string') {
    return malformed('Invalid Request: "method" is not a string');
  }

  if ('id' in parsed && !isRequestId(parsed['id'])) {
    return parsed['id'] === null
      ? malformed('Invalid Request: "id" is null, which no request may be')
      : malformed('Invalid Request: "id" is neither a string nor an integer');
  }
  const carried = 'params' in parsed ? { params: parsed['params'] } : {};
  if (id === undefined) {
    return { kind: 'notification', notification: { jsonrpc: '2.0', method, ...carried } };
  }
  return { kind: 'request', request: { jsonrpc: '2.0', id, method, ...carried } };
}

export function requestParams(
  request: JsonRpcRequest,
): { readonly ok: true; readonly params: Record<string, unknown> } | { readonly ok: false; readonly error: JsonRpcError } {
  if (request.params === undefined) {
    return { ok: true, params: {} };
  }
  if (!isRecord(request.params)) {
    return {
      ok: false,
      error: { code: INVALID_PARAMS, message: 'Invalid params: "params" is not an object' },
    };
  }
  return { ok: true, params: request.params };
}
