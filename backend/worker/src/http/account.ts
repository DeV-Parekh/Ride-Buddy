/**
 * DELETE /v1/me: DPDP erasure (ARCHITECTURE §6, CONTRACTS §8). Order matters:
 * 1. raw files under raw/{userId}/ are purged from R2;
 * 2. the user is erased from every group ride whose Durable Object may still hold their data
 *    (active, or ended within the archive retry window) so no later archive writes them back;
 * 3. the Supabase auth user is deleted, and user-owned rows cascade.
 * Each step is idempotent, so a client that gets 503 simply retries.
 */
import { ApiError, jsonResponse } from "../lib/errors";
import { log } from "../lib/log";
import { TIMING } from "../group/limits";
import { rawUserPrefix } from "../r2/presign";
import { eq, inList } from "../supabase/rest";
import { listAll } from "./rawSegments";
import { rideStub, supabaseFor, type RequestContext } from "./request";

/** Bounded so one request stays within the Workers subrequest limit. */
const MAX_PURGE_PAGES = 10;
const MAX_RIDES_TO_ERASE = 20;

export async function deleteAccount(c: RequestContext): Promise<Response> {
  const userId = c.user.userId;
  if ((c.request.headers.get("X-Confirm-Delete") ?? "").toLowerCase() !== userId) {
    throw new ApiError("CONFIRMATION_REQUIRED", "send X-Confirm-Delete with your user id to confirm", { header: "X-Confirm-Delete" });
  }

  const { objects, complete } = await listAll(c.env.RAW_BUCKET, rawUserPrefix(userId), MAX_PURGE_PAGES);
  for (let i = 0; i < objects.length; i += 1000) {
    await c.env.RAW_BUCKET.delete(objects.slice(i, i + 1000).map((o) => o.key));
  }
  if (!complete) {
    throw new ApiError("UPSTREAM_UNAVAILABLE", "erasure is in progress; retry to continue", { remaining: true });
  }

  const supabase = supabaseFor(c.env);
  const memberships = await supabase.select<{ group_ride_id: string }>(
    "group_ride_members",
    `${eq("user_id", userId)}&select=group_ride_id`,
  );
  if (memberships.length > 0) {
    const sinceMs = c.nowMs - TIMING.archiveGiveUpAfterEndMs;
    const rides = await supabase.select<{ id: string; status: string; ended_at: string | null }>(
      "group_rides",
      `${inList("id", memberships.map((m) => m.group_ride_id))}&select=id,status,ended_at`,
    );
    const live = rides.filter((r) => r.status === "ACTIVE" || (r.ended_at !== null && Date.parse(r.ended_at) >= sinceMs));
    for (const ride of live.slice(0, MAX_RIDES_TO_ERASE)) {
      const result = await rideStub(c.env, ride.id).eraseUser(userId);
      if (!result.ok) throw new ApiError(result.code, result.message);
    }
    if (live.length > MAX_RIDES_TO_ERASE) {
      throw new ApiError("UPSTREAM_UNAVAILABLE", "erasure is in progress; retry to continue", { remaining: true });
    }
  }

  await supabase.deleteAuthUser(userId);
  log.info("account.deleted", { purgedObjects: objects.length });
  return jsonResponse(202, { status: "deleted" });
}
