/**
 * Ride Buddy API Worker (CONTRACTS §8): stateless routing, authentication, validation and
 * rate limiting in front of the GroupRide Durable Objects, R2 and Supabase.
 */
import { bearerToken, verifierFor, type AuthUser } from "./auth/jwt";
import type { Env } from "./env";
import { deleteAccount } from "./http/account";
import {
  createGroupRide,
  endGroupRide,
  getGroupRide,
  joinGroupRide,
  patchGroupRide,
  removeMember,
  setMemberRole,
} from "./http/groupRides";
import { authFailureLimiter, checkUserRate } from "./http/rateLimit";
import { completeSegmentUpload, deleteRideSegments, presignSegmentDownload, presignSegmentUpload } from "./http/rawSegments";
import type { RequestContext } from "./http/request";
import { assertWebSocketUpgrade, forwardWebSocket } from "./http/websocket";
import { runScheduled } from "./housekeeping/scheduled";
import { clock } from "./lib/clock";
import { ApiError, errorResponse, jsonResponse } from "./lib/errors";
import { log } from "./lib/log";
import { UpstreamError } from "./supabase/rest";
import { SERVER_VERSION } from "./version";

export { GroupRide } from "./group/GroupRide";
export { UserQuota } from "./quota/UserQuota";

type Handler = (c: RequestContext) => Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  /** Names of the capture groups, in order. */
  params: string[];
  handler: Handler;
  websocket?: boolean;
}

const routes: Route[] = [
  { method: "POST", pattern: /^\/v1\/group-rides$/, params: [], handler: createGroupRide },
  { method: "POST", pattern: /^\/v1\/group-rides\/join$/, params: [], handler: joinGroupRide },
  { method: "GET", pattern: /^\/v1\/group-rides\/([^/]+)\/ws$/, params: ["id"], handler: forwardWebSocket, websocket: true },
  { method: "GET", pattern: /^\/v1\/group-rides\/([^/]+)$/, params: ["id"], handler: getGroupRide },
  { method: "PATCH", pattern: /^\/v1\/group-rides\/([^/]+)$/, params: ["id"], handler: patchGroupRide },
  { method: "PUT", pattern: /^\/v1\/group-rides\/([^/]+)\/members\/([^/]+)\/role$/, params: ["id", "userId"], handler: setMemberRole },
  { method: "DELETE", pattern: /^\/v1\/group-rides\/([^/]+)\/members\/([^/]+)$/, params: ["id", "userId"], handler: removeMember },
  { method: "POST", pattern: /^\/v1\/group-rides\/([^/]+)\/end$/, params: ["id"], handler: endGroupRide },
  { method: "POST", pattern: /^\/v1\/rides\/([^/]+)\/raw-segments\/complete$/, params: ["rideId"], handler: completeSegmentUpload },
  { method: "POST", pattern: /^\/v1\/rides\/([^/]+)\/raw-segments$/, params: ["rideId"], handler: presignSegmentUpload },
  { method: "GET", pattern: /^\/v1\/rides\/([^/]+)\/raw-segments\/([^/]+)$/, params: ["rideId", "segmentIndex"], handler: presignSegmentDownload },
  { method: "DELETE", pattern: /^\/v1\/rides\/([^/]+)\/raw-segments$/, params: ["rideId"], handler: deleteRideSegments },
  { method: "DELETE", pattern: /^\/v1\/me$/, params: [], handler: deleteAccount },
];

function match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
  for (const route of routes) {
    if (route.method !== method) continue;
    const m = route.pattern.exec(path);
    if (!m) continue;
    const params: Record<string, string> = {};
    route.params.forEach((name, i) => {
      params[name] = safeDecode(m[i + 1] ?? "");
    });
    return { route, params };
  }
  return null;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

async function authenticate(request: Request, env: Env): Promise<AuthUser> {
  const token = bearerToken(request.headers.get("Authorization"));
  if (!token) throw new ApiError("UNAUTHENTICATED", "missing bearer token");
  if (!env.SUPABASE_JWKS_URL || !env.SUPABASE_JWT_ISSUER) throw new ApiError("INTERNAL", "authentication is not configured");
  return verifierFor(env.SUPABASE_JWKS_URL, env.SUPABASE_JWT_ISSUER).verify(token);
}

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const nowMs = clock.now();
  if (url.pathname === "/v1/health" && (request.method === "GET" || request.method === "HEAD")) {
    return jsonResponse(200, { ok: true, version: SERVER_VERSION, serverTimeMs: nowMs });
  }
  const matched = match(request.method, url.pathname);
  if (!matched) throw new ApiError("NOT_FOUND", "no such endpoint");
  if (matched.route.websocket) assertWebSocketUpgrade(request);

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const ipWait = authFailureLimiter.peek(ip, nowMs);
  if (ipWait > 0) throw new ApiError("RATE_LIMITED", "too many failed authentications", {}, { "Retry-After": String(ipWait) });

  let user: AuthUser;
  try {
    user = await authenticate(request, env);
  } catch (error) {
    if (error instanceof ApiError && error.code === "UNAUTHENTICATED") authFailureLimiter.check(ip, nowMs);
    throw error;
  }
  const userWait = await checkUserRate(env.HTTP_RATE_LIMITER, user.userId, nowMs);
  if (userWait > 0) throw new ApiError("RATE_LIMITED", "too many requests", {}, { "Retry-After": String(userWait) });

  return matched.route.handler({ request, env, ctx, user, nowMs, params: matched.params });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handle(request, env, ctx);
    } catch (error) {
      if (error instanceof ApiError) return errorResponse(error.code, error.message, error.details, error.headers);
      if (error instanceof UpstreamError) {
        if (!error.retryable) {
          // A request Supabase rejected (constraint, missing function, bad key) fails the same
          // way on every retry: INTERNAL, not "retry later".
          log.error("upstream_rejected", error, { status: error.status, pgCode: error.pgCode });
          return errorResponse("INTERNAL", "internal error");
        }
        log.warn("upstream_error", { status: error.status, message: error.message });
        return errorResponse("UPSTREAM_UNAVAILABLE", "a backing service is unavailable; retry later");
      }
      log.error("unhandled_error", error, { path: new URL(request.url).pathname });
      return errorResponse("INTERNAL", "internal error");
    }
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await runScheduled(controller.scheduledTime, env);
  },
} satisfies ExportedHandler<Env>;
