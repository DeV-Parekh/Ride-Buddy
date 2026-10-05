/**
 * Live WebSocket protocol v1 (CONTRACTS §7): client frame schemas and server frame builders.
 */
import { bool, int, maybe, num, object, oneOf, optional, parse, text, uuid, type Infer, type Issue, type Schema } from "../lib/schema";
import { utf8Length } from "../lib/text";
import { CONFIG_BOUNDS, LIMITS } from "./limits";
import {
  PLACEMENTS,
  SIGNAL_CODES,
  SOS_KINDS,
  STOP_REASONS,
  STYLE_BANDS,
  type Alert,
  type GroupRideView,
  type MemberState,
  type RegroupPoint,
  type RideConfig,
  type StoredEvent,
  type WirePosition,
} from "./types";

const lat = num({ min: -90, max: 90 });
const lon = num({ min: -180, max: 180 });
const cseq = int({ min: 1 });
const tsMs = int({ min: 0 });
const accuracyM = num({ min: 0, max: 100_000 });
const speedMps = num({ min: 0, max: 150 });

const band = maybe(oneOf(STYLE_BANDS));
const share = num({ min: 0, max: 1 });

export const styleCardSchema = object({
  rideId: maybe(uuid()),
  bands: object({
    brakingSmoothness: band,
    accelerationSmoothness: band,
    corneringSmoothness: band,
    cornerConsistency: band,
    overallSmoothness: band,
  }),
  brakingTiming: maybe(
    object({ noBrakingShare: share, beforeTurnInShare: share, trailBrakingShare: share, midCornerShare: share }),
  ),
  // Lean magnitudes are 0..π/2 rad everywhere (CONTRACTS §3, core leanUsage, DB style-profile checks).
  leanP95Rad: maybe(num({ min: 0, max: Math.PI / 2 })),
});

const schemas = {
  hello: object({
    cseq,
    protocol: int({ min: 0 }),
    installId: uuid(),
    displayName: text({ max: 40, truncate: true }),
    platform: oneOf(["android", "ios"] as const),
    appVersion: text({ min: 1, max: 32, pattern: /^[0-9A-Za-z.+_-]+$/ }),
    lastSseq: int({ min: 0 }),
    pushToken: maybe(text({ min: 1, max: 4096, pattern: /^[\x21-\x7e]+$/ })),
    tsMs,
  }),
  pos: object({
    tsMs,
    lat,
    lon,
    hAccM: accuracyM,
    speedMps,
    speedAccMps: maybe(num({ min: 0, max: 100 })),
    courseRad: maybe(num({ min: 0, max: 2 * Math.PI + 1e-6 })),
    altM: maybe(num({ min: -1000, max: 15_000 })),
    moving: bool(),
    batteryPct: maybe(num({ min: 0, max: 100 })),
    placement: maybe(oneOf(PLACEMENTS)),
  }),
  stop_request: object({
    cseq,
    alertId: uuid(),
    reason: oneOf(STOP_REASONS),
    note: maybe(text({ max: 140, truncate: true })),
    lat,
    lon,
    tsMs,
  }),
  sos: object({
    cseq,
    alertId: uuid(),
    kind: oneOf(SOS_KINDS),
    lat,
    lon,
    hAccM: accuracyM,
    tsMs,
    details: maybe(
      object({
        peakAccelMps2: maybe(num({ min: 0, max: 5000 })),
        speedBeforeMps: maybe(speedMps),
      }),
    ),
  }),
  alert_ack: object({ cseq, alertId: uuid() }),
  alert_cancel: object({ cseq, alertId: uuid() }),
  regroup_set: object({
    cseq,
    regroupId: uuid(),
    name: text({ min: 1, max: 60, truncate: true }),
    lat,
    lon,
    radiusM: num({ min: 50, max: 2000 }),
  }),
  regroup_clear: object({ cseq, regroupId: uuid() }),
  config_update: object({
    cseq,
    // Integers: group_rides.drift_threshold_m is an integer column (CONTRACTS §10).
    driftThresholdM: optional(int(CONFIG_BOUNDS.driftThresholdM)),
    offlineAlertAfterS: optional(int(CONFIG_BOUNDS.offlineAlertAfterS)),
  }),
  resync: object({ cseq, lastSseq: int({ min: 0 }) }),
  leave: object({ cseq }),
  end_ride: object({ cseq }),
  signal: object({
    cseq,
    signalId: uuid(),
    code: oneOf(SIGNAL_CODES),
    lat: maybe(lat),
    lon: maybe(lon),
  }),
  style_card_share: object({ cseq, card: styleCardSchema }),
} as const;

export type ClientMessageType = keyof typeof schemas;
export type ClientMessage = { [K in ClientMessageType]: { type: K } & Infer<(typeof schemas)[K]> }[ClientMessageType];
export type MessageOf<K extends ClientMessageType> = Extract<ClientMessage, { type: K }>;

export type DecodeResult =
  | { kind: "ok"; message: ClientMessage }
  | { kind: "malformed"; cseq: number | null; message: string; issues: Issue[] }
  | { kind: "unknown_type"; type: string; cseq: number | null }
  | { kind: "unsupported_protocol"; protocol: unknown };

function isClientMessageType(type: string): type is ClientMessageType {
  return Object.hasOwn(schemas, type);
}

/** Parses and validates one text frame (already size-checked by the caller). */
export function decodeClientFrame(raw: string): DecodeResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { kind: "malformed", cseq: null, message: "frame is not valid JSON", issues: [] };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { kind: "malformed", cseq: null, message: "frame must be a JSON object", issues: [] };
  }
  const record = data as Record<string, unknown>;
  const rawCseq = typeof record.cseq === "number" && Number.isInteger(record.cseq) && record.cseq >= 1 ? record.cseq : null;
  if (typeof record.type !== "string") {
    return { kind: "malformed", cseq: rawCseq, message: "frame has no type", issues: [{ path: "type", message: "required" }] };
  }
  const type = record.type;
  if (!isClientMessageType(type)) return { kind: "unknown_type", type: type.slice(0, 40), cseq: rawCseq };
  if (type === "hello" && typeof record.protocol === "number" && record.protocol !== 1) {
    return { kind: "unsupported_protocol", protocol: record.protocol };
  }
  const result = parse(schemas[type] as Schema<Record<string, unknown>>, data);
  if (!result.ok) {
    const fields = result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    return { kind: "malformed", cseq: rawCseq, message: `invalid ${type}: ${fields}`.slice(0, 300), issues: result.issues };
  }
  return { kind: "ok", message: { type, ...result.value } as ClientMessage };
}

/** Message types that carry `cseq` and get exactly one `ack` (or `welcome`). */
export function isControlType(type: ClientMessageType): boolean {
  return type !== "pos";
}

// ---- server frames -------------------------------------------------------------------------

export interface ErrorBody {
  code: string;
  message: string;
}

export function ackFrame(ackCseq: number, outcome: { ok: true; duplicate?: boolean } | { ok: false; error: ErrorBody }): string {
  if (outcome.ok) {
    return JSON.stringify(
      outcome.duplicate ? { type: "ack", ackCseq, ok: true, duplicate: true } : { type: "ack", ackCseq, ok: true },
    );
  }
  return JSON.stringify({ type: "ack", ackCseq, ok: false, error: outcome.error });
}

export function errorFrame(code: string, message: string, fatal: boolean): string {
  return JSON.stringify({ type: "error", code, message, fatal });
}

export function eventFrame(stored: StoredEvent): string {
  return JSON.stringify({ type: "event", sseq: stored.sseq, tsMs: stored.tsMs, event: stored.event });
}

export interface WelcomeInput {
  ackCseq: number;
  serverTimeMs: number;
  latestSseq: number;
  groupRide: Pick<GroupRideView, "id" | "name" | "status" | "leaderUserId"> & { config: RideConfig };
  you: { userId: string; role: string };
  members: MemberState[];
  activeAlerts: Alert[];
  regroupPoints: RegroupPoint[];
}

export function welcomeFrame(input: WelcomeInput): string {
  return JSON.stringify({ type: "welcome", protocol: 1, ...input });
}

/**
 * The welcome frame within the 64 KiB server-frame limit (CONTRACTS §7.2). Safety data
 * (active alerts, positions of current members) is never dropped. When the snapshot is too
 * big, the least essential parts go first: shared style cards (also in `style_card_shared`
 * events and in Supabase), then members who have left. `trimmed` names what was dropped.
 */
export function fitWelcome(input: WelcomeInput, maxBytes = LIMITS.maxServerFrameBytes): { frame: string; trimmed: string | null } {
  let frame = welcomeFrame(input);
  if (utf8Length(frame) <= maxBytes) return { frame, trimmed: null };
  const withoutCards = { ...input, members: input.members.map((m) => ({ ...m, styleCard: null })) };
  frame = welcomeFrame(withoutCards);
  if (utf8Length(frame) <= maxBytes) return { frame, trimmed: "styleCards" };
  frame = welcomeFrame({ ...withoutCards, members: withoutCards.members.filter((m) => m.status !== "LEFT") });
  return { frame, trimmed: utf8Length(frame) <= maxBytes ? "styleCards,leftMembers" : "styleCards,leftMembers,oversize" };
}

export interface PositionItem extends WirePosition {
  userId: string;
}

export function positionsFrame(serverTimeMs: number, items: PositionItem[]): string {
  return JSON.stringify({ type: "positions", serverTimeMs, items });
}
