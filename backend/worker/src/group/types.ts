/** Domain types for a live group ride (CONTRACTS §7). Field names are wire names. */

export const ROLES = ["LEADER", "SWEEP", "MEMBER"] as const;
export type Role = (typeof ROLES)[number];

export type PresenceStatus = "ONLINE" | "STALE" | "OFFLINE" | "LEFT";
export type AlertKind = "STOP_REQUEST" | "SOS" | "DRIFT" | "OFFLINE";

export const STOP_REASONS = ["FUEL", "BREAK", "MECHANICAL", "REGROUP", "EMERGENCY", "OTHER"] as const;
export type StopReason = (typeof STOP_REASONS)[number];

export const SOS_KINDS = ["CRASH_DETECTED", "MANUAL"] as const;
export type SosKind = (typeof SOS_KINDS)[number];

export const PLACEMENTS = ["MOUNTED", "BODY", "BAG", "UNKNOWN"] as const;
export type Placement = (typeof PLACEMENTS)[number];

/** Chat-free quick signals (CONTRACTS §7.3 `signal`). */
export const SIGNAL_CODES = [
  "OK",
  "SLOW_DOWN",
  "HAZARD_AHEAD",
  "POTHOLES_AHEAD",
  "ANIMAL_ON_ROAD",
  "POOR_VISIBILITY",
  "FUEL_LOW",
] as const;
export type SignalCode = (typeof SIGNAL_CODES)[number];

export const STYLE_BANDS = ["EXCELLENT", "GOOD", "FAIR", "DEVELOPING"] as const;
export type StyleBand = (typeof STYLE_BANDS)[number];

export type ClearReason = "CANCELLED" | "RESOLVED" | "EXPIRED";
export type EndReason = "LEADER" | "INACTIVITY" | "MAX_DURATION";
export type RideStatus = "ACTIVE" | "ENDED";

/** Latest position reported by a member (`pos` frame), as held in memory. */
export interface LivePosition {
  tsMs: number;
  lat: number;
  lon: number;
  hAccM: number;
  speedMps: number;
  speedAccMps: number | null;
  courseRad: number | null;
  altM: number | null;
  moving: boolean;
  batteryPct: number | null;
  placement: Placement | null;
  /**
   * The fix time on the server's clock: min(receive time, tsMs + the connection's clock
   * offset). Freshness and uncertainty use it, so a phone clock that runs ahead or behind
   * neither keeps a frozen fix "fresh" nor makes a live rider look stale. Never sent.
   */
  serverFixMs?: number;
}

/** Position as shown to other riders (`MemberState.pos`, `positions.items`). */
export interface WirePosition {
  tsMs: number;
  lat: number;
  lon: number;
  hAccM: number;
  speedMps: number;
  courseRad: number | null;
  moving: boolean;
  batteryPct: number | null;
}

/**
 * Style card shared live with the group (CONTRACTS §5.4 content rules): bands only, never
 * raw scores, never speed. The schema is closed, so nothing else can be smuggled in.
 */
export interface StyleCard {
  rideId: string | null;
  bands: Partial<Record<StyleTrait, StyleBand | null>>;
  brakingTiming: {
    noBrakingShare: number;
    beforeTurnInShare: number;
    trailBrakingShare: number;
    midCornerShare: number;
  } | null;
  leanP95Rad: number | null;
}

export const STYLE_TRAITS = [
  "brakingSmoothness",
  "accelerationSmoothness",
  "corneringSmoothness",
  "cornerConsistency",
  "overallSmoothness",
] as const;
export type StyleTrait = (typeof STYLE_TRAITS)[number];

export interface RideConfig {
  driftThresholdM: number;
  driftClearRatio: number;
  driftConfirmS: number;
  driftClearConfirmS: number;
  driftReraiseCooldownS: number;
  staleAfterS: number;
  offlineAfterS: number;
  offlineAlertAfterS: number;
  posIntervalMovingMs: number;
  posIntervalStoppedMs: number;
  stopRequestTtlS: number;
}

export interface Alert {
  alertId: string;
  kind: AlertKind;
  subjectUserId: string;
  raisedBy: string | null;
  raisedAtMs: number;
  reason?: StopReason;
  note?: string;
  lat?: number;
  lon?: number;
  details: Record<string, unknown>;
  ackedBy: string[];
  active: boolean;
}

export interface RegroupPoint {
  regroupId: string;
  name: string;
  lat: number;
  lon: number;
  radiusM: number;
  setBy: string;
  setAtMs: number;
}

export interface MemberState {
  userId: string;
  displayName: string;
  role: Role;
  joinOrder: number;
  status: PresenceStatus;
  lastSeenMs: number | null;
  pos: WirePosition | null;
  drifted: boolean;
  distanceToGroupM: number | null;
  styleCard: StyleCard | null;
}

/** `GroupRide` shape of the HTTP API (CONTRACTS §8). */
export interface GroupRideView {
  id: string;
  name: string;
  status: RideStatus;
  leaderUserId: string;
  createdAt: string;
  endedAt: string | null;
  config: { driftThresholdM: number; offlineAlertAfterS: number };
}

export type RideEvent =
  | { kind: "member_joined"; userId: string; displayName: string; role: Role; joinOrder: number }
  | { kind: "member_left"; userId: string; reason: "LEFT" | "REMOVED" }
  | { kind: "member_online"; userId: string }
  | { kind: "member_offline"; userId: string; lastSeenMs: number | null; lastPos: WirePosition | null }
  | { kind: "role_changed"; userId: string; role: Role }
  | { kind: "alert_raised"; alert: Alert }
  | { kind: "alert_acked"; alertId: string; userId: string }
  | { kind: "alert_cleared"; alertId: string; clearedBy: string | null; reason: ClearReason }
  | { kind: "regroup_set"; regroup: RegroupPoint }
  | { kind: "regroup_cleared"; regroupId: string }
  | { kind: "config_changed"; config: RideConfig; name: string }
  | { kind: "ride_ended"; endedBy: string | null; reason: EndReason }
  | { kind: "signal"; signalId: string; userId: string; code: SignalCode; lat: number | null; lon: number | null }
  | { kind: "style_card_shared"; userId: string; card: StyleCard };

export interface StoredEvent {
  sseq: number;
  tsMs: number;
  event: RideEvent;
}
