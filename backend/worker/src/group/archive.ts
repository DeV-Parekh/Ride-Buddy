/**
 * Archive of an ended group ride to Supabase (CONTRACTS §7.5 "Lifecycle", §10): the ride row
 * is marked ENDED, membership rows are upserted with final roles and leave times, and the
 * durable event log is inserted. Every write is idempotent, so a failed archive is retried
 * as a whole.
 *
 * Members whose data must not be written back are "gone": erased through DELETE /v1/me, or
 * whose account was deleted some other way (no `profiles` row; Supabase creates one per auth
 * user and deletes it with the user). Writing them would also fail the whole archive on the
 * auth.users foreign keys. Events about a gone member are dropped, and their id is replaced by
 * the nil UUID inside the remaining payloads, as the DB's erase_user_data() does for history
 * that was archived before the deletion. Events the Durable Object already redacted for a
 * live erasure (nil UUID as actor or subject) are dropped the same way.
 *
 * Payloads are minimised first (redact.ts): the 365-day archive keeps no rider positions
 * except an SOS location. The ride's final name and drift threshold are written too, because
 * a leader may have changed them over the socket (config_update), which only the object sees.
 */
import { eq, inList, type SupabaseClient } from "../supabase/rest";
import { NIL_UUID, eventParties, minimiseForArchive, scrubIds } from "./redact";
import type { MemberRecord, RideRecord } from "./store";
import type { StoredEvent } from "./types";

export { NIL_UUID, eventParties, scrubIds } from "./redact";

const EVENT_BATCH = 500;

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export async function archiveRide(
  client: SupabaseClient,
  ride: RideRecord,
  members: readonly MemberRecord[],
  events: readonly StoredEvent[],
): Promise<void> {
  const gone = await goneMembers(client, members);

  await client.update("group_rides", eq("id", ride.id), {
    status: "ENDED",
    ended_at: iso(ride.endedAtMs ?? Date.now()),
    name: ride.name,
    drift_threshold_m: ride.config.driftThresholdM,
  });

  const memberRows = members
    .filter((m) => !gone.has(m.userId))
    .map((m) => ({
      group_ride_id: ride.id,
      user_id: m.userId,
      role: m.role,
      join_order: m.joinOrder,
      joined_at: iso(m.joinedAtMs),
      left_at: m.leftAtMs === null ? null : iso(m.leftAtMs),
    }));
  if (memberRows.length > 0) {
    await client.insert("group_ride_members", memberRows, { onConflict: "group_ride_id,user_id", resolution: "merge-duplicates" });
  }

  const eventRows = events.flatMap((stored) => {
    const { actor, subject } = eventParties(stored.event);
    if ((actor && gone.has(actor)) || (subject && gone.has(subject))) return [];
    if (actor === NIL_UUID || subject === NIL_UUID) return [];
    return [
      {
        group_ride_id: ride.id,
        sseq: stored.sseq,
        kind: stored.event.kind,
        actor_user_id: actor,
        subject_user_id: subject,
        payload: scrubIds(minimiseForArchive(stored.event), gone),
        created_at: iso(stored.tsMs),
      },
    ];
  });
  for (let i = 0; i < eventRows.length; i += EVENT_BATCH) {
    await client.insert("group_ride_events", eventRows.slice(i, i + EVENT_BATCH), {
      onConflict: "group_ride_id,sseq",
      resolution: "ignore-duplicates",
    });
  }
}

/** Members erased in the ride, plus those whose account no longer exists in Supabase. */
async function goneMembers(client: SupabaseClient, members: readonly MemberRecord[]): Promise<Set<string>> {
  const gone = new Set(members.filter((m) => m.erased).map((m) => m.userId));
  const candidates = members.filter((m) => !m.erased).map((m) => m.userId);
  if (candidates.length === 0) return gone;
  const existing = await client.select<{ id: string }>("profiles", `${inList("id", candidates)}&select=id`);
  const alive = new Set(existing.map((p) => p.id));
  for (const userId of candidates) if (!alive.has(userId)) gone.add(userId);
  return gone;
}
