import { describe, expect, it } from "vitest";
import { ackFrame, decodeClientFrame, errorFrame, isControlType } from "../../src/group/protocol";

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
