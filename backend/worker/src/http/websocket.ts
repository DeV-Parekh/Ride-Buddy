/**
 * WebSocket upgrade (CONTRACTS §7.1). The Worker authenticates the token so invalid requests
 * never cost a Durable Object request, strips any client-supplied X-RB-* headers, adds the
 * verified identity and forwards the original upgrade request to the ride's object.
 *
 * When the object refuses an upgrade with 429 (abuse penalty after a 4029 close), this
 * isolate remembers it until Retry-After, so further attempts from that rider are refused
 * here without a Durable Object request. Best effort: other isolates ask the object once.
 */
import { ApiError } from "../lib/errors";
import { clock } from "../lib/clock";
import { isUuid } from "../lib/uuid";
import { SUBPROTOCOL } from "../group/limits";
import { rideStub, type RequestContext } from "./request";

export function assertWebSocketUpgrade(request: Request): void {
  const upgrade = request.headers.get("Upgrade");
  const protocols = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((p) => p.trim());
  if (request.method !== "GET" || upgrade?.toLowerCase() !== "websocket" || !protocols.includes(SUBPROTOCOL)) {
    throw new ApiError("UPGRADE_REQUIRED", `WebSocket upgrade with subprotocol ${SUBPROTOCOL} required`);
  }
}

const MAX_PENALTIES = 10_000;
/** `${groupRideId}:${userId}` → time until which upgrades are refused. */
const penalties = new Map<string, number>();

function rememberPenalty(key: string, untilMs: number): void {
  penalties.delete(key);
  penalties.set(key, untilMs);
  if (penalties.size > MAX_PENALTIES) {
    const oldest = penalties.keys().next().value;
    if (oldest !== undefined) penalties.delete(oldest);
  }
}

export async function forwardWebSocket(c: RequestContext): Promise<Response> {
  const groupRideId = (c.params.id ?? "").toLowerCase();
  if (!isUuid(groupRideId)) throw new ApiError("NOT_FOUND", "group ride not found");
  const penaltyKey = `${groupRideId}:${c.user.userId}`;
  const now = clock.now();
  const until = penalties.get(penaltyKey);
  if (until !== undefined) {
    if (until > now) {
      throw new ApiError("RATE_LIMITED", "too many frames; reconnect later", {}, { "Retry-After": String(Math.ceil((until - now) / 1000)) });
    }
    penalties.delete(penaltyKey);
  }
  const headers = new Headers();
  for (const [name, value] of c.request.headers) {
    if (!name.toLowerCase().startsWith("x-rb-")) headers.set(name, value);
  }
  headers.set("X-RB-User-Id", c.user.userId);
  headers.set("X-RB-Token-Exp", String(c.user.tokenExp));
  const response = await rideStub(c.env, groupRideId).fetch(new Request(c.request, { headers }));
  if (response.status === 429) {
    const retryAfterS = Number(response.headers.get("Retry-After"));
    if (Number.isFinite(retryAfterS) && retryAfterS > 0) rememberPenalty(penaltyKey, now + retryAfterS * 1000);
  }
  return response;
}
