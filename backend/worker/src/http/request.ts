/** Request helpers shared by the HTTP handlers. */
import type { Env } from "../env";
import type { AuthUser } from "../auth/jwt";
import { ApiError } from "../lib/errors";
import { parse, type Schema } from "../lib/schema";
import { SupabaseClient } from "../supabase/rest";
import type { R2Credentials } from "../r2/presign";

export interface RequestContext {
  request: Request;
  env: Env;
  ctx: ExecutionContext;
  user: AuthUser;
  nowMs: number;
  params: Record<string, string>;
}

const MAX_BODY_BYTES = 16 * 1024;

/** Reads and validates a JSON body; errors map to CONTRACTS §12 codes. */
export async function readBody<T>(request: Request, schema: Schema<T>): Promise<T> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(contentType)) {
    throw new ApiError("VALIDATION_FAILED", "Content-Type must be application/json", { fields: ["(body)"] });
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new ApiError("PAYLOAD_TOO_LARGE", "request body is too large");
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) throw new ApiError("PAYLOAD_TOO_LARGE", "request body is too large");
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new ApiError("VALIDATION_FAILED", "body is not valid JSON", { fields: ["(body)"] });
  }
  return validate(schema, data);
}

export function validate<T>(schema: Schema<T>, data: unknown): T {
  const result = parse(schema, data);
  if (!result.ok) {
    throw new ApiError("VALIDATION_FAILED", result.issues.map((i) => `${i.path}: ${i.message}`).join("; ").slice(0, 300), {
      fields: result.issues.map((i) => i.path),
    });
  }
  return result.value;
}

export function supabaseFor(env: Env): SupabaseClient {
  return new SupabaseClient({ url: env.SUPABASE_URL, secretKey: env.SUPABASE_SECRET_KEY });
}

export function r2CredentialsFor(env: Env): R2Credentials {
  if (!env.R2_ACCOUNT_ID || !env.R2_BUCKET || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    throw new ApiError("UPSTREAM_UNAVAILABLE", "raw storage is not configured");
  }
  return {
    accountId: env.R2_ACCOUNT_ID,
    bucket: env.R2_BUCKET,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  };
}

const LOCATION_HINTS = new Set<DurableObjectLocationHint>(["wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me"]);

/** The ride's Durable Object, created near India by default (research §1.3). */
export function rideStub(env: Env, groupRideId: string): DurableObjectStub<import("../group/GroupRide").GroupRide> {
  const hint = (env.DO_LOCATION_HINT ?? "apac-se") as DurableObjectLocationHint;
  return env.GROUP_RIDE.getByName(groupRideId, LOCATION_HINTS.has(hint) ? { locationHint: hint } : {});
}

/** The user's quota object (no location hint: it is tiny and rarely called). */
export function quotaStub(env: Env, userId: string): DurableObjectStub<import("../quota/UserQuota").UserQuota> {
  return env.USER_QUOTA.getByName(userId);
}

/** Consumes one unit of a daily quota; throws 429 RATE_LIMITED with Retry-After when spent. */
export async function consumeQuota(env: Env, userId: string, request: import("../quota/UserQuota").QuotaRequest): Promise<void> {
  const decision = await quotaStub(env, userId).consume(request);
  if (!decision.ok) {
    throw new ApiError(
      "RATE_LIMITED",
      "daily limit reached; try again tomorrow",
      { limit: decision.limit },
      { "Retry-After": String(decision.retryAfterS) },
    );
  }
}

/** `group_ride_eligibility(p_user_id)` (backend/db, service role only): the rider's DPDP gates. */
export interface Eligibility {
  adultConfirmed: boolean;
  groupLocationSharingConsent: boolean;
  rawUploadConsent: boolean;
}

/** Reads the rider's age confirmation and consents in one subrequest; anything but `true` counts as not given. */
export async function eligibilityOf(c: RequestContext): Promise<Eligibility> {
  const row = await supabaseFor(c.env).rpc<Partial<Record<keyof Eligibility, unknown>> | null>("group_ride_eligibility", {
    p_user_id: c.user.userId,
  });
  return {
    adultConfirmed: row?.adultConfirmed === true,
    groupLocationSharingConsent: row?.groupLocationSharingConsent === true,
    rawUploadConsent: row?.rawUploadConsent === true,
  };
}

export function wsUrlFor(env: Env, request: Request, groupRideId: string): string {
  const host = env.API_PUBLIC_HOST || new URL(request.url).host;
  return `wss://${host}/v1/group-rides/${groupRideId}/ws`;
}
