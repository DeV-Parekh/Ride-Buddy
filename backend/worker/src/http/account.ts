/**
 * DELETE /v1/me: DPDP erasure (ARCHITECTURE §6, CONTRACTS §8). Order matters:
 * 1. raw files under raw/{userId}/ are purged from R2;
 * 2. the user is erased from every ACTIVE group ride they have not left, because live data
 *    about them is still flowing there. Each erasure is recorded by setting `left_at` on their
 *    membership row, so a retry after a partial run continues where it stopped instead of
 *    repeating the same rides. Ended rides need no call: their Durable Object deletes its
 *    storage 24 h after the end, and its archive skips members whose account no longer exists;
 * 3. the user's daily-quota object is cleared, and the Supabase auth user is deleted; user-owned rows cascade and the DB's erasure trigger
 *    scrubs the already archived group history.
 * Every step is idempotent, so a client that gets 503 `details.remaining` simply retries.
 */
import { SubrequestBudget } from "../lib/budget";
import { ApiError, jsonResponse } from "../lib/errors";
import { log } from "../lib/log";
import { TIMING } from "../group/limits";
import { rawUserPrefix } from "../r2/presign";
import { eq, inList } from "../supabase/rest";
import { listAll } from "./rawSegments";
import { quotaStub, rideStub, supabaseFor, type RequestContext } from "./request";

const MAX_PURGE_PAGES = 10;
const R2_DELETE_BATCH = 1000;
/**
 * A ride can be ACTIVE in Supabase only this long after a member joined: it ends at most 48 h
 * after its first connection (6 h if nobody connects), and its archive (which writes ENDED)
 * keeps retrying for up to 7 days. Older memberships cannot point at a live ride.
 */
const LIVE_MEMBERSHIP_WINDOW_MS = TIMING.archiveGiveUpAfterEndMs + TIMING.maxDurationMs + TIMING.inactivityEndMs;

function inProgress(): ApiError {
  return new ApiError("UPSTREAM_UNAVAILABLE", "erasure is in progress; retry to continue", { remaining: true });
}

export async function deleteAccount(c: RequestContext): Promise<Response> {
  const userId = c.user.userId;
  if ((c.request.headers.get("X-Confirm-Delete") ?? "").toLowerCase() !== userId) {
    throw new ApiError("CONFIRMATION_REQUIRED", "send X-Confirm-Delete with your user id to confirm", { header: "X-Confirm-Delete" });
  }
  const budget = new SubrequestBudget();

  const { objects, complete, pages } = await listAll(c.env.RAW_BUCKET, rawUserPrefix(userId), MAX_PURGE_PAGES);
  budget.spend(pages);
  for (let i = 0; i < objects.length; i += R2_DELETE_BATCH) {
    await c.env.RAW_BUCKET.delete(objects.slice(i, i + R2_DELETE_BATCH).map((o) => o.key));
    budget.spend();
  }
  if (!complete) throw inProgress();

  const pending = await activeMembershipsToErase(c, userId, budget);
  const supabase = supabaseFor(c.env);
  const erased: string[] = [];
  // Reserve 3 subrequests: the left_at update, the quota erase and the auth-user delete.
  for (const groupRideId of pending) {
    if (!budget.allows(3)) break;
    const result = await rideStub(c.env, groupRideId).eraseUser(userId);
    budget.spend();
    if (!result.ok) throw new ApiError(result.code, result.message);
    erased.push(groupRideId);
  }
  if (erased.length > 0) {
    await supabase.update("group_ride_members", `${eq("user_id", userId)}&${inList("group_ride_id", erased)}`, {
      left_at: new Date(c.nowMs).toISOString(),
    });
    budget.spend();
  }
  if (erased.length < pending.length) throw inProgress();

  // The daily-quota object holds this user's object keys (raw/{userId}/…).
  await quotaStub(c.env, userId).erase();
  budget.spend();
  await supabase.deleteAuthUser(userId);
  log.info("account.deleted", { purgedObjects: objects.length, ridesErased: erased.length });
  return jsonResponse(202, { status: "deleted" });
}

/** Recent group rides the user has not left that are still ACTIVE, oldest join first. */
async function activeMembershipsToErase(c: RequestContext, userId: string, budget: SubrequestBudget): Promise<string[]> {
  const supabase = supabaseFor(c.env);
  const since = new Date(c.nowMs - LIVE_MEMBERSHIP_WINDOW_MS).toISOString();
  const memberships = await supabase.select<{ group_ride_id: string }>(
    "group_ride_members",
    `${eq("user_id", userId)}&left_at=is.null&joined_at=gte.${encodeURIComponent(since)}&select=group_ride_id&order=joined_at.asc&limit=200`,
  );
  budget.spend();
  if (memberships.length === 0) return [];
  const rides = await supabase.select<{ id: string }>(
    "group_rides",
    `${inList("id", memberships.map((m) => m.group_ride_id))}&${eq("status", "ACTIVE")}&select=id`,
  );
  budget.spend();
  const active = new Set(rides.map((r) => r.id));
  return memberships.map((m) => m.group_ride_id).filter((id) => active.has(id));
}
