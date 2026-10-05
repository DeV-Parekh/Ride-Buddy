/**
 * Privacy rules applied to durable ride events (ARCHITECTURE §6 "purpose limitation and
 * minimisation", CONTRACTS §7.5 "Lifecycle", amendment A9).
 *
 * - Erasure (DELETE /v1/me while the ride is live): events about the erased rider keep their
 *   sseq (the log stays gapless, so clients never loop on a resync), but lose every personal
 *   field (name, positions, notes, style card) and the rider's id becomes the nil UUID, as the
 *   DB's erase_user_data() does for archived history.
 * - Archive: live location is shared only during the ride, so the copy kept in Supabase for
 *   365 days carries no rider positions. The one exception is an SOS location: it is the
 *   record of a safety incident (insurance, police follow-up) and stays with the SOS alert.
 */
import type { Alert, RideEvent, StyleCard } from "./types";

export const NIL_UUID = "00000000-0000-0000-0000-000000000000";
export const ERASED_DISPLAY_NAME = "Former rider";

const EMPTY_STYLE_CARD: StyleCard = { rideId: null, bands: {}, brakingTiming: null, leanP95Rad: null };

/** Alert detail keys that describe where a rider was or how they moved. */
const POSITION_DETAIL_KEYS = ["lastPos", "hAccM", "peakAccelMps2", "speedBeforeMps"] as const;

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

/** Replaces every occurrence of a gone member's id in a JSON-serialisable value with the nil UUID. */
export function scrubIds<T>(value: T, gone: ReadonlySet<string>): T {
  if (gone.size === 0) return value;
  let json = JSON.stringify(value);
  let changed = false;
  for (const userId of gone) {
    if (json.includes(userId)) {
      json = json.split(userId).join(NIL_UUID);
      changed = true;
    }
  }
  return changed ? (JSON.parse(json) as T) : value;
}

/** An alert without coordinates or movement details. */
export function alertWithoutPosition<A extends Alert>(alert: A): A {
  const { lat: _lat, lon: _lon, ...rest } = alert;
  const details = { ...alert.details };
  for (const key of POSITION_DETAIL_KEYS) delete details[key];
  return { ...rest, details } as A;
}

/** An alert raised by or about an erased rider: no coordinates, movement details or note. */
export function redactErasedAlert<A extends Alert>(alert: A, userId: string): A {
  const { note: _note, ...rest } = alertWithoutPosition(alert);
  return scrubIds(rest as A, new Set([userId]));
}

/**
 * The event with the erased rider's personal fields removed and their id replaced by the nil
 * UUID. Returns the same object when the event does not mention the rider.
 */
export function redactErasedUser(event: RideEvent, userId: string): RideEvent {
  const { actor, subject } = eventParties(event);
  const aboutUser = actor === userId || subject === userId;
  if (!aboutUser && !JSON.stringify(event).includes(userId)) return event;
  const gone = new Set([userId]);
  if (!aboutUser) return scrubIds(event, gone);
  switch (event.kind) {
    case "member_joined":
      return scrubIds({ ...event, displayName: ERASED_DISPLAY_NAME }, gone);
    case "member_offline":
      return scrubIds({ ...event, lastSeenMs: null, lastPos: null }, gone);
    case "signal":
      return scrubIds({ ...event, lat: null, lon: null }, gone);
    case "style_card_shared":
      return scrubIds({ ...event, card: EMPTY_STYLE_CARD }, gone);
    case "alert_raised":
      return { ...event, alert: redactErasedAlert(event.alert, userId) };
    default:
      return scrubIds(event, gone);
  }
}

/** The payload kept in Supabase's 365-day `group_ride_events`: no rider positions except SOS. */
export function minimiseForArchive(event: RideEvent): RideEvent {
  switch (event.kind) {
    case "member_offline":
      return event.lastPos === null ? event : { ...event, lastPos: null };
    case "signal":
      return event.lat === null && event.lon === null ? event : { ...event, lat: null, lon: null };
    case "alert_raised":
      return event.alert.kind === "SOS" ? event : { ...event, alert: alertWithoutPosition(event.alert) };
    default:
      return event;
  }
}
