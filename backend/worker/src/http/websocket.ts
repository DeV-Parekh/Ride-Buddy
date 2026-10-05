/**
 * WebSocket upgrade (CONTRACTS §7.1). The Worker authenticates the token so invalid requests
 * never cost a Durable Object request, strips any client-supplied X-RB-* headers, adds the
 * verified identity and forwards the original upgrade request to the ride's object.
 */
import { ApiError } from "../lib/errors";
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

export async function forwardWebSocket(c: RequestContext): Promise<Response> {
  const groupRideId = (c.params.id ?? "").toLowerCase();
  if (!isUuid(groupRideId)) throw new ApiError("NOT_FOUND", "group ride not found");
  const headers = new Headers();
  for (const [name, value] of c.request.headers) {
    if (!name.toLowerCase().startsWith("x-rb-")) headers.set(name, value);
  }
  headers.set("X-RB-User-Id", c.user.userId);
  headers.set("X-RB-Token-Exp", String(c.user.tokenExp));
  return rideStub(c.env, groupRideId).fetch(new Request(c.request, { headers }));
}
