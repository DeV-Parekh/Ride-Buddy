/** Error codes and HTTP mapping (CONTRACTS §12). */
export const HTTP_STATUS = {
  VALIDATION_FAILED: 400,
  CONFIRMATION_REQUIRED: 400,
  UNAUTHENTICATED: 401,
  TOKEN_EXPIRED: 401,
  NOT_A_MEMBER: 403,
  NOT_LEADER: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INVITE_NOT_FOUND: 404,
  GROUP_FULL: 409,
  RIDE_NOT_SYNCED: 409,
  UPLOAD_INCOMPLETE: 409,
  CONFLICT: 409,
  RIDE_ENDED: 410,
  PAYLOAD_TOO_LARGE: 413,
  UPGRADE_REQUIRED: 426,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  UPSTREAM_UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof HTTP_STATUS;

/** WebSocket-only codes (CONTRACTS §12). */
export type WsErrorCode =
  | "BAD_MESSAGE"
  | "UNKNOWN_TYPE"
  | "STALE_POSITION"
  | "ALERT_NOT_FOUND"
  | "LIMIT_EXCEEDED"
  | "HELLO_TIMEOUT"
  | "UNSUPPORTED_PROTOCOL"
  | "REPLACED";

export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }

  get status(): number {
    return HTTP_STATUS[this.code];
  }
}

/** Result type for Durable Object RPC methods: errors cross the RPC boundary as data. */
export type RpcFailure = { ok: false; code: ErrorCode; message: string };
export type RpcResult<T> = { ok: true; value: T } | RpcFailure;

export function rpcOk<T>(value: T): RpcResult<T> {
  return { ok: true, value };
}

export function rpcError(code: ErrorCode, message: string): RpcFailure {
  return { ok: false, code, message };
}

/** Unwraps an RPC result, turning an error into an ApiError for the HTTP layer. */
export function unwrap<T>(result: RpcResult<T>): T {
  if (result.ok) return result.value;
  throw new ApiError(result.code, result.message);
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

export function errorResponse(
  code: ErrorCode,
  message: string,
  details: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(HTTP_STATUS[code], { error: { code, message, details } }, headers);
}
