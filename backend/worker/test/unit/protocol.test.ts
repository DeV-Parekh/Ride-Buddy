import { describe, expect, it } from "vitest";
import { ackFrame, decodeClientFrame, errorFrame, fitWelcome, isControlType, type WelcomeInput } from "../../src/group/protocol";
import { DEFAULT_CONFIG } from "../../src/group/limits";
import type { MemberState } from "../../src/group/types";

const ID = "0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d";
const valid: Record<string, Record<string, unknown>> = {
  hello: {
    type: "hello", cseq: 1, protocol: 1, installId: ID, displayName: "Asha", platform: "android",
    appVersion: "0.2.0", lastSseq: 0, pushToken: "fcm-token:abc", tsMs: 1_759_650_000_000,
  },
  pos: { type: "pos", tsMs: 1_759_650_000_000, lat: 12.97, lon: 77.59, hAccM: 4.5, speedMps: 12.3, moving: true },
  stop_request: { type: "stop_request", cseq: 2, alertId: ID, reason: "FUEL", lat: 12.97, lon: 77.59, tsMs: 1 },
  sos: { type: "sos", cseq: 3, alertId: ID, kind: "CRASH_DETECTED", lat: 12.97, lon: 77.59, hAccM: 5, tsMs: 1, details: { peakAccelMps2: 120 } },
  alert_ack: { type: "alert_ack", cseq: 4, alertId: ID },
  alert_cancel: { type: "alert_cancel", cseq: 5, alertId: ID },
  regroup_set: { type: "regroup_set", cseq: 6, regroupId: ID, name: "Tea stall", lat: 12.9, lon: 77.5, radiusM: 200 },
  regroup_clear: { type: "regroup_clear", cseq: 7, regroupId: ID },
  config_update: { type: "config_update", cseq: 8, driftThresholdM: 3000 },
  resync: { type: "resync", cseq: 9, lastSseq: 12 },
  leave: { type: "leave", cseq: 10 },
  end_ride: { type: "end_ride", cseq: 11 },
  signal: { type: "signal", cseq: 12, signalId: ID, code: "ANIMAL_ON_ROAD" },
  style_card_share: {
    type: "style_card_share", cseq: 13,
    card: { rideId: ID, bands: { brakingSmoothness: "EXCELLENT", cornerConsistency: null }, brakingTiming: null, leanP95Rad: 0.44 },
  },
};

describe("decodeClientFrame", () => {
  for (const [type, frame] of Object.entries(valid)) {
    it(`accepts a valid ${type}`, () => {
      const result = decodeClientFrame(JSON.stringify(frame));
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") expect(result.message.type).toBe(type);
    });
  }

  it("fills optional pos fields with null and drops unknown fields", () => {
    const result = decodeClientFrame(JSON.stringify({ ...valid.pos, evil: "x" }));
    expect(result).toEqual({
      kind: "ok",
      message: {
        type: "pos", tsMs: 1_759_650_000_000, lat: 12.97, lon: 77.59, hAccM: 4.5, speedMps: 12.3, moving: true,
        speedAccMps: null, courseRad: null, altM: null, batteryPct: null, placement: null,
      },
    });
  });

  it("accepts a style card's lean p95 up to π/2, the bound core and the database use", () => {
    const share = (leanP95Rad: number) =>
      decodeClientFrame(JSON.stringify({ ...valid.style_card_share, card: { bands: {}, brakingTiming: null, leanP95Rad } })).kind;
    expect(share(1.55)).toBe("ok");
    expect(share(Math.PI / 2)).toBe("ok");
    expect(share(1.58)).toBe("malformed");
  });

  it("rejects invalid JSON, non-objects and frames without a type", () => {
    expect(decodeClientFrame("{nope").kind).toBe("malformed");
    expect(decodeClientFrame("[1]").kind).toBe("malformed");
    expect(decodeClientFrame('{"cseq":3}')).toMatchObject({ kind: "malformed", cseq: 3 });
  });

  it("reports unknown types without treating them as malformed", () => {
    expect(decodeClientFrame('{"type":"chat","cseq":4,"text":"hi"}')).toEqual({ kind: "unknown_type", type: "chat", cseq: 4 });
  });

  it("detects an unsupported protocol version in hello", () => {
    expect(decodeClientFrame(JSON.stringify({ ...valid.hello, protocol: 2 })).kind).toBe("unsupported_protocol");
  });

  it.each([
    ["pos latitude out of range", { ...valid.pos, lat: 91 }],
    ["pos negative speed", { ...valid.pos, speedMps: -1 }],
    ["pos missing moving", { ...valid.pos, moving: undefined }],
    ["stop_request bad reason", { ...valid.stop_request, reason: "PARTY" }],
    ["stop_request non-UUID alertId", { ...valid.stop_request, alertId: "abc" }],
    ["sos bad kind", { ...valid.sos, kind: "OOPS" }],
    ["regroup radius too small", { ...valid.regroup_set, radiusM: 10 }],
    ["config threshold too large", { ...valid.config_update, driftThresholdM: 50_000 }],
    ["control frame without cseq", { type: "leave" }],
    ["cseq zero", { type: "leave", cseq: 0 }],
    ["signal unknown code", { ...valid.signal, code: "POLICE_AHEAD" }],
    ["style card band invalid", { ...valid.style_card_share, card: { ...((valid.style_card_share as { card: object }).card), bands: { brakingSmoothness: "FAST" } } }],
    ["hello bad platform", { ...valid.hello, platform: "windows" }],
  ])("rejects %s", (_name, frame) => {
    expect(decodeClientFrame(JSON.stringify(frame)).kind).toBe("malformed");
  });

  it("never lets speed fields into a shared style card", () => {
    const frame = { ...valid.style_card_share, card: { ...((valid.style_card_share as { card: object }).card), maxSpeedMps: 33, bands: { brakingSmoothness: "GOOD", topSpeed: "x" } } };
    const result = decodeClientFrame(JSON.stringify(frame));
    expect(result.kind).toBe("ok");
    expect(JSON.stringify(result)).not.toMatch(/speed/i);
  });

  it("truncates long free text instead of rejecting it", () => {
    const result = decodeClientFrame(JSON.stringify({ ...valid.stop_request, note: "x".repeat(500) }));
    expect(result.kind === "ok" && result.message.type === "stop_request" && result.message.note?.length).toBe(140);
    const hello = decodeClientFrame(JSON.stringify({ ...valid.hello, displayName: "‮y".repeat(60) }));
    expect(hello.kind === "ok" && hello.message.type === "hello" && Array.from(hello.message.displayName).length).toBeLessThanOrEqual(40);
  });

  it("classifies pos as the only frame without cseq", () => {
    expect(isControlType("pos")).toBe(false);
    expect(isControlType("hello")).toBe(true);
  });
});

describe("server frames", () => {
  it("builds ack and error frames per CONTRACTS §7.4", () => {
    expect(JSON.parse(ackFrame(5, { ok: true }))).toEqual({ type: "ack", ackCseq: 5, ok: true });
    expect(JSON.parse(ackFrame(5, { ok: true, duplicate: true }))).toEqual({ type: "ack", ackCseq: 5, ok: true, duplicate: true });
    expect(JSON.parse(ackFrame(6, { ok: false, error: { code: "NOT_LEADER", message: "m" } }))).toEqual({
      type: "ack", ackCseq: 6, ok: false, error: { code: "NOT_LEADER", message: "m" },
    });
    expect(JSON.parse(errorFrame("BAD_MESSAGE", "x", true))).toEqual({ type: "error", code: "BAD_MESSAGE", message: "x", fatal: true });
  });
});

describe("fitWelcome (64 KiB server frames)", () => {
  const card = { rideId: null, bands: { brakingSmoothness: "GOOD" as const, overallSmoothness: "FAIR" as const }, brakingTiming: null, leanP95Rad: 0.4 };
  function input(members: number, left: number, alerts: number): WelcomeInput {
    const memberStates: MemberState[] = Array.from({ length: members + left }, (_, i) => ({
      userId: `${ID.slice(0, -4)}${String(i).padStart(4, "0")}`, displayName: "R".repeat(40), role: "MEMBER", joinOrder: i + 1,
      status: i < members ? "ONLINE" : "LEFT", lastSeenMs: 1, pos: null, drifted: false, distanceToGroupM: null, styleCard: card,
    }));
    return {
      ackCseq: 1, serverTimeMs: 1, latestSseq: 1,
      groupRide: { id: ID, name: "x", status: "ACTIVE", leaderUserId: ID, config: DEFAULT_CONFIG },
      you: { userId: ID, role: "MEMBER" }, members: memberStates,
      activeAlerts: Array.from({ length: alerts }, () => ({ alertId: ID, kind: "SOS" as const, subjectUserId: ID, raisedBy: ID, raisedAtMs: 1, lat: 1, lon: 1, details: { kind: "MANUAL" }, ackedBy: Array(30).fill(ID), active: true })),
      regroupPoints: [],
    };
  }

  it("sends the full snapshot when it fits", () => {
    expect(fitWelcome(input(3, 0, 1)).trimmed).toBeNull();
  });

  it("drops style cards, then members who left, but never an alert", () => {
    const small = 10_000; // measured: 30 members 12.6 kB with cards, 9.2 kB without
    const cardsOnly = fitWelcome(input(30, 0, 1), small);
    expect(cardsOnly.trimmed).toBe("styleCards");
    expect(JSON.parse(cardsOnly.frame).members.every((m: MemberState) => m.styleCard === null)).toBe(true);
    const leftToo = fitWelcome(input(20, 60, 2), small);
    expect(leftToo.trimmed).toBe("styleCards,leftMembers");
    const frame = JSON.parse(leftToo.frame);
    expect(frame.members).toHaveLength(20);
    expect(frame.activeAlerts).toHaveLength(2);
    expect(fitWelcome(input(30, 0, 100), small).trimmed).toBe("styleCards,leftMembers,oversize");
  });
});
