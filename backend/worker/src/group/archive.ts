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
 * that was archived before the deletion.
 */
import { eq, inList, type SupabaseClient } from "../supabase/rest";
import type { MemberRecord, RideRecord } from "./store";
import type { RideEvent, StoredEvent } from "./types";

const EVENT_BATCH = 500;
export const NIL_UUID = "00000000-0000-0000-0000-000000000000";

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Who caused an event and whom it is about, for `group_ride_events.actor/subject_user_id`. */
export function eventParties(event: RideEvent): { actor: string | null; subject: string | null } {
  switch (event.kind) {
    case "member_joined":
    case "member_online":
    case "member_offline":
    case "signal":
    case "style_card_shared":
      return { actor: event.userId, subject: event.userId };
    case "member_left":
      return { actor: event.reason === "LEFT" ? event.userId : null, subject: event.userId };
    case "role_changed":
      return { actor: null, subject: event.userId };
    case "alert_raised":
      return { actor: event.alert.raisedBy, subject: event.alert.subjectUserId };
    case "alert_acked":
      return { actor: event.userId, subject: null };
    case "alert_cleared":
      return { actor: event.clearedBy, subject: null };
    case "regroup_set":
      return { actor: event.regroup.setBy, subject: null };
    case "ride_ended":
      return { actor: event.endedBy, subject: null };
    case "regroup_cleared":
    case "config_changed":
      return { actor: null, subject: null };
  }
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
    return [
      {
        group_ride_id: ride.id,
        sseq: stored.sseq,
        kind: stored.event.kind,
        actor_user_id: actor,
        subject_user_id: subject,
        payload: scrubIds(stored.event, gone),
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

/** Replaces every occurrence of a gone member's id in an event payload with the nil UUID. */
export function scrubIds(event: RideEvent, gone: ReadonlySet<string>): RideEvent {
  if (gone.size === 0) return event;
  let json = JSON.stringify(event);
  let changed = false;
  for (const userId of gone) {
    if (json.includes(userId)) {
      json = json.split(userId).join(NIL_UUID);
      changed = true;
    }
  }
  return changed ? (JSON.parse(json) as RideEvent) : event;
}
