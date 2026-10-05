/**
 * Group-ride HTTP API (CONTRACTS §8). The ride's Durable Object is the authority for
 * membership, roles and status; Supabase rows are written alongside it so that RLS-protected
 * reads (members, invite codes) work, and the full history is archived when the ride ends.
 */
import { ApiError, jsonResponse, unwrap } from "../lib/errors";
import { log } from "../lib/log";
import { int, object, oneOf, optional, text } from "../lib/schema";
import { isUuid, uuidv7 } from "../lib/uuid";
import type { MembershipChange } from "../group/GroupRide";
import { generateInviteCode, normalizeInviteCode } from "../group/inviteCode";
import { CONFIG_BOUNDS, DEFAULT_CONFIG } from "../group/limits";
import { ROLES } from "../group/types";
import { eq, inList, UpstreamError } from "../supabase/rest";
import { consumeQuota, readBody, rideStub, supabaseFor, wsUrlFor, type RequestContext } from "./request";

const createSchema = object({
  name: text({ min: 1, max: 60, truncate: true }),
  // Integers: group_rides.drift_threshold_m is an integer column (CONTRACTS §10).
  driftThresholdM: optional(int(CONFIG_BOUNDS.driftThresholdM)),
});
const joinSchema = object({ inviteCode: text({ min: 1, max: 16 }) });
const patchSchema = object({
  name: optional(text({ min: 1, max: 60, truncate: true })),
  driftThresholdM: optional(int(CONFIG_BOUNDS.driftThresholdM)),
  offlineAlertAfterS: optional(int(CONFIG_BOUNDS.offlineAlertAfterS)),
});
const roleSchema = object({ role: oneOf(ROLES) });

const INVITE_ATTEMPTS = 5;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function groupRideIdParam(c: RequestContext): string {
  const id = (c.params.id ?? "").toLowerCase();
  if (!isUuid(id)) throw new ApiError("NOT_FOUND", "group ride not found");
  return id;
}

/**
 * DPDP gate for live location sharing (ARCHITECTURE §6, CONTRACTS §10): a rider is added to a
 * group ride only with the 18+ self-declaration and a granted `group_location_sharing`
 * consent, read through the service-role function `group_ride_eligibility` (one subrequest).
 */
async function assertEligibleForGroupRides(c: RequestContext): Promise<void> {
  const eligibility = await supabaseFor(c.env).rpc<{ adultConfirmed?: unknown; groupLocationSharingConsent?: unknown }>(
    "group_ride_eligibility",
    { p_user_id: c.user.userId },
  );
  if (eligibility?.adultConfirmed !== true) {
    throw new ApiError("FORBIDDEN", "confirm that you are 18 or older to join group rides", { reason: "ADULT_CONFIRMATION_REQUIRED" });
  }
  if (eligibility.groupLocationSharingConsent !== true) {
    throw new ApiError("FORBIDDEN", "allow live location sharing to join group rides", { reason: "CONSENT_REQUIRED" });
  }
}

export async function createGroupRide(c: RequestContext): Promise<Response> {
  const body = await readBody(c.request, createSchema);
  const groupRideId = uuidv7(c.nowMs);
  const driftThresholdM = body.driftThresholdM ?? DEFAULT_CONFIG.driftThresholdM;
  await assertEligibleForGroupRides(c);
  await consumeQuota(c.env, c.user.userId, { kind: "group_ride", key: groupRideId, nowMs: c.nowMs });

  // The Durable Object is initialised first: if Supabase then fails, the orphan object holds
  // no invite code, cannot be joined, and ends itself after the inactivity timeout.
  const { groupRide } = unwrap(
    await rideStub(c.env, groupRideId).init({
      groupRideId,
      name: body.name,
      leaderUserId: c.user.userId,
      leaderDisplayName: c.user.displayName,
      driftThresholdM,
    }),
  );

  try {
    const inviteCode = await insertRideRows(c, groupRideId, groupRide, driftThresholdM);
    return jsonResponse(201, { groupRide, inviteCode, wsUrl: wsUrlFor(c.env, c.request, groupRideId) });
  } catch (error) {
    // Best effort: drop the half-created object so it does not linger until its timeouts.
    await rideStub(c.env, groupRideId)
      .discard(c.user.userId)
      .catch((discardError: unknown) => log.warn("group_rides.discard_failed", { groupRideId, error: String(discardError) }));
    throw error;
  }
}

async function insertRideRows(
  c: RequestContext,
  groupRideId: string,
  groupRide: { name: string; createdAt: string },
  driftThresholdM: number,
): Promise<string> {
  const supabase = supabaseFor(c.env);
  let inviteCode: string | null = null;
  for (let attempt = 0; attempt < INVITE_ATTEMPTS && inviteCode === null; attempt++) {
    const candidate = generateInviteCode();
    try {
      await supabase.insert("group_rides", {
        id: groupRideId,
        created_by: c.user.userId,
        name: groupRide.name,
        invite_code: candidate,
        status: "ACTIVE",
        drift_threshold_m: driftThresholdM,
        created_at: groupRide.createdAt,
      });
      inviteCode = candidate;
    } catch (error) {
      // Unique among active rides (partial unique index): try another code.
      if (!(error instanceof UpstreamError && error.isUniqueViolation)) throw error;
    }
  }
  if (inviteCode === null) throw new ApiError("UPSTREAM_UNAVAILABLE", "could not allocate an invite code");

  await supabase.insert("group_ride_members", {
    group_ride_id: groupRideId,
    user_id: c.user.userId,
    role: "LEADER",
    join_order: 1,
    joined_at: groupRide.createdAt,
  });
  return inviteCode;
}

export async function joinGroupRide(c: RequestContext): Promise<Response> {
  const body = await readBody(c.request, joinSchema);
  const code = normalizeInviteCode(body.inviteCode);
  if (!code) throw new ApiError("INVITE_NOT_FOUND", "invite code not found");
  const supabase = supabaseFor(c.env);
  const rows = await supabase.select<{ id: string; status: string }>(
    "group_rides",
    `${eq("invite_code", code)}&select=id,status&order=created_at.desc&limit=1`,
  );
  const row = rows[0];
  if (!row) throw new ApiError("INVITE_NOT_FOUND", "invite code not found");
  if (row.status !== "ACTIVE") throw new ApiError("RIDE_ENDED", "group ride has ended");
  await assertEligibleForGroupRides(c);

  const joined = unwrap(await rideStub(c.env, row.id).addMember({ userId: c.user.userId, displayName: c.user.displayName }));
  await supabase.insert(
    "group_ride_members",
    {
      group_ride_id: row.id,
      user_id: c.user.userId,
      role: joined.role,
      join_order: joined.joinOrder,
      joined_at: iso(joined.joinedAtMs),
      left_at: null,
    },
    { onConflict: "group_ride_id,user_id", resolution: "merge-duplicates" },
  );
  return jsonResponse(200, { groupRide: joined.groupRide, role: joined.role, wsUrl: wsUrlFor(c.env, c.request, row.id) });
}

export async function getGroupRide(c: RequestContext): Promise<Response> {
  const groupRideId = groupRideIdParam(c);
  const snapshot = await rideStub(c.env, groupRideId).getSnapshot(c.user.userId);
  if (snapshot.ok) return jsonResponse(200, snapshot.value);
  if (snapshot.code !== "NOT_FOUND") throw new ApiError(snapshot.code, snapshot.message);
  // The Durable Object deletes its storage 24 h after the ride ends; serve the archive.
  return jsonResponse(200, await archivedGroupRide(c, groupRideId));
}

async function archivedGroupRide(c: RequestContext, groupRideId: string): Promise<unknown> {
  const supabase = supabaseFor(c.env);
  const rides = await supabase.select<{
    id: string;
    name: string;
    status: "ACTIVE" | "ENDED";
    created_by: string;
    drift_threshold_m: number;
    created_at: string;
    ended_at: string | null;
  }>("group_rides", `${eq("id", groupRideId)}&select=id,name,status,created_by,drift_threshold_m,created_at,ended_at`);
  const ride = rides[0];
  if (!ride) throw new ApiError("NOT_FOUND", "group ride not found");
  const members = await supabase.select<{ user_id: string; role: string; join_order: number; joined_at: string; left_at: string | null }>(
    "group_ride_members",
    `${eq("group_ride_id", groupRideId)}&select=user_id,role,join_order,joined_at,left_at&order=join_order.asc`,
  );
  if (!members.some((m) => m.user_id === c.user.userId)) throw new ApiError("NOT_A_MEMBER", "not a member of this group ride");
  const profiles = await supabase.select<{ id: string; display_name: string | null }>(
    "profiles",
    `${inList("id", members.map((m) => m.user_id))}&select=id,display_name`,
  );
  const names = new Map(profiles.map((p) => [p.id, p.display_name]));
  const leader = members.find((m) => m.role === "LEADER")?.user_id ?? ride.created_by;
  return {
    groupRide: {
      id: ride.id,
      name: ride.name,
      status: ride.status,
      leaderUserId: leader,
      createdAt: new Date(ride.created_at).toISOString(),
      endedAt: ride.ended_at ? new Date(ride.ended_at).toISOString() : null,
      // group_rides has no offline-alert column: the archive cannot know a changed value, so
      // this is the default (README "Known limitations").
      config: { driftThresholdM: ride.drift_threshold_m, offlineAlertAfterS: DEFAULT_CONFIG.offlineAlertAfterS },
    },
    members: members.map((m) => ({
      userId: m.user_id,
      displayName: names.get(m.user_id) ?? "Rider",
      role: m.role,
      joinOrder: m.join_order,
      status: m.left_at ? "LEFT" : "OFFLINE",
      joinedAt: new Date(m.joined_at).toISOString(),
    })),
  };
}

export async function patchGroupRide(c: RequestContext): Promise<Response> {
  const groupRideId = groupRideIdParam(c);
  const body = await readBody(c.request, patchSchema);
  if (body.name === undefined && body.driftThresholdM === undefined && body.offlineAlertAfterS === undefined) {
    throw new ApiError("VALIDATION_FAILED", "nothing to update", { fields: ["name", "driftThresholdM", "offlineAlertAfterS"] });
  }
  const { groupRide } = unwrap(await rideStub(c.env, groupRideId).updateRide(c.user.userId, body));
  await supabaseFor(c.env).update("group_rides", eq("id", groupRideId), {
    name: groupRide.name,
    drift_threshold_m: groupRide.config.driftThresholdM,
  });
  return jsonResponse(200, { groupRide });
}

export async function setMemberRole(c: RequestContext): Promise<Response> {
  const groupRideId = groupRideIdParam(c);
  const targetId = (c.params.userId ?? "").toLowerCase();
  if (!isUuid(targetId)) throw new ApiError("NOT_FOUND", "member not found");
  const body = await readBody(c.request, roleSchema);
  const result = unwrap(await rideStub(c.env, groupRideId).setRole(c.user.userId, targetId, body.role));
  await syncMembership(c, groupRideId, result.changes);
  return jsonResponse(200, { userId: result.userId, role: result.role });
}

export async function removeMember(c: RequestContext): Promise<Response> {
  const groupRideId = groupRideIdParam(c);
  const targetId = (c.params.userId ?? "").toLowerCase();
  if (!isUuid(targetId)) throw new ApiError("NOT_FOUND", "member not found");
  const result = unwrap(await rideStub(c.env, groupRideId).removeMember(c.user.userId, targetId));
  await syncMembership(c, groupRideId, result.changes);
  return new Response(null, { status: 204 });
}

export async function endGroupRide(c: RequestContext): Promise<Response> {
  const groupRideId = groupRideIdParam(c);
  const { groupRide } = unwrap(await rideStub(c.env, groupRideId).endRide(c.user.userId));
  // Fast path so the invite code stops resolving at once; the Durable Object's archive
  // repeats this idempotently, so a failure here is not an error for the caller.
  try {
    await supabaseFor(c.env).update("group_rides", eq("id", groupRideId), { status: "ENDED", ended_at: groupRide.endedAt });
  } catch (error) {
    log.warn("group_rides.end_sync_failed", { groupRideId, error: error instanceof Error ? error.message : String(error) });
  }
  return jsonResponse(200, { groupRide });
}

async function syncMembership(c: RequestContext, groupRideId: string, changes: readonly MembershipChange[]): Promise<void> {
  const supabase = supabaseFor(c.env);
  for (const change of changes) {
    await supabase.update("group_ride_members", `${eq("group_ride_id", groupRideId)}&${eq("user_id", change.userId)}`, {
      role: change.role,
      left_at: change.leftAtMs === null ? null : iso(change.leftAtMs),
    });
  }
}
