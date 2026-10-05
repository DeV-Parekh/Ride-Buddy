/**
 * Archive of an ended group ride to Supabase (CONTRACTS §7.5 "Lifecycle", §10): the ride row
 * is marked ENDED, membership rows are upserted with final roles and leave times, and the
 * durable event log is inserted. Every write is idempotent, so a failed archive is retried
 * as a whole. Erased members (account deleted) are never written back.
 */
import { eq, type SupabaseClient } from "../supabase/rest";
import type { MemberRecord, RideRecord } from "./store";
import type { RideEvent, StoredEvent } from "./types";

const EVENT_BATCH = 500;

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
  const erased = new Set(members.filter((m) => m.erased).map((m) => m.userId));

  await client.update("group_rides", eq("id", ride.id), {
    status: "ENDED",
    ended_at: iso(ride.endedAtMs ?? Date.now()),
  });

  const memberRows = members
    .filter((m) => !m.erased)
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
    if ((actor && erased.has(actor)) || (subject && erased.has(subject))) return [];
    return [
      {
        group_ride_id: ride.id,
        sseq: stored.sseq,
        kind: stored.event.kind,
        actor_user_id: actor,
        subject_user_id: subject,
        payload: stored.event,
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
