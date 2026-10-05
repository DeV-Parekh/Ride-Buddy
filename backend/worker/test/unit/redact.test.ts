import { describe, expect, it } from "vitest";
import { ERASED_DISPLAY_NAME, NIL_UUID, minimiseForArchive, redactErasedAlert, redactErasedUser } from "../../src/group/redact";
import type { Alert, RideEvent } from "../../src/group/types";

const pos = { tsMs: 1, lat: 12.98, lon: 77.6, hAccM: 5, speedMps: 10, courseRad: null, moving: true, batteryPct: 80 };

function alert(kind: Alert["kind"], extra: Partial<Alert> = {}): Alert {
  return { alertId: "a1", kind, subjectUserId: "u1", raisedBy: kind === "STOP_REQUEST" || kind === "SOS" ? "u1" : null, raisedAtMs: 0, lat: 12.9, lon: 77.5, details: {}, ackedBy: ["u2"], active: true, ...extra };
}

describe("redactErasedUser (live erasure in the object)", () => {
  it("removes the erased rider's name, positions, card and note, and replaces their id", () => {
    const events: RideEvent[] = [
      { kind: "member_joined", userId: "u1", displayName: "Bob", role: "MEMBER", joinOrder: 2 },
      { kind: "member_offline", userId: "u1", lastSeenMs: 5, lastPos: pos },
      { kind: "signal", signalId: "s", userId: "u1", code: "HAZARD_AHEAD", lat: 12.98, lon: 77.6 },
      { kind: "style_card_shared", userId: "u1", card: { rideId: "r", bands: { brakingSmoothness: "GOOD" }, brakingTiming: null, leanP95Rad: 0.5 } },
      { kind: "alert_raised", alert: alert("STOP_REQUEST", { note: "near my home", reason: "FUEL" }) },
      { kind: "alert_raised", alert: alert("OFFLINE", { details: { lastSeenMs: 5, lastPos: pos } }) },
    ];
    const redacted = events.map((e) => redactErasedUser(e, "u1"));
    const text = JSON.stringify(redacted);
    for (const secret of ["u1", "Bob", "12.98", "12.9", "near my home", "GOOD"]) expect(text).not.toContain(secret);
    expect(redacted[0]).toMatchObject({ userId: NIL_UUID, displayName: ERASED_DISPLAY_NAME });
    expect(redacted[1]).toMatchObject({ lastSeenMs: null, lastPos: null });
    expect(redacted[4]).toMatchObject({ alert: { reason: "FUEL", ackedBy: ["u2"] } });
  });

  it("only anonymises the rider inside events about someone else", () => {
    const other: RideEvent = { kind: "alert_raised", alert: alert("STOP_REQUEST", { subjectUserId: "u2", raisedBy: "u2", ackedBy: ["u1"] }) };
    expect(redactErasedUser(other, "u1")).toEqual({ kind: "alert_raised", alert: { ...(other as { alert: Alert }).alert, ackedBy: [NIL_UUID] } });
    const untouched: RideEvent = { kind: "member_online", userId: "u2" };
    expect(redactErasedUser(untouched, "u1")).toBe(untouched);
  });

  it("redacts alert records generically, keeping bookkeeping fields", () => {
    const record = { ...alert("SOS", { details: { kind: "MANUAL", hAccM: 5, peakAccelMps2: 90 } }), clearedAtMs: 3, push: { pending: [] } };
    const out = redactErasedAlert(record, "u1");
    expect(out).toEqual({ ...record, lat: undefined, lon: undefined, subjectUserId: NIL_UUID, raisedBy: NIL_UUID, details: { kind: "MANUAL" } } as unknown as typeof record);
    expect("lat" in out).toBe(false);
  });
});

describe("minimiseForArchive (365-day group_ride_events)", () => {
  it("drops rider positions from offline events, signals and non-SOS alerts", () => {
    expect(minimiseForArchive({ kind: "member_offline", userId: "u1", lastSeenMs: 5, lastPos: pos })).toEqual({ kind: "member_offline", userId: "u1", lastSeenMs: 5, lastPos: null });
    expect(minimiseForArchive({ kind: "signal", signalId: "s", userId: "u1", code: "OK", lat: 1, lon: 2 })).toMatchObject({ lat: null, lon: null });
    for (const kind of ["STOP_REQUEST", "DRIFT", "OFFLINE"] as const) {
      const out = minimiseForArchive({ kind: "alert_raised", alert: alert(kind, { note: "fuel", details: { lastPos: pos, distanceToGroupM: 2500 } }) });
      const kept = (out as { alert: Alert }).alert;
      expect(kept.lat).toBeUndefined();
      expect(kept.lon).toBeUndefined();
      expect(kept.details).not.toHaveProperty("lastPos");
      if (kind === "DRIFT") expect(kept.details.distanceToGroupM).toBe(2500);
      if (kind === "STOP_REQUEST") expect(kept.note).toBe("fuel");
    }
  });

  it("keeps the SOS location (incident record) and events without positions unchanged", () => {
    const sos: RideEvent = { kind: "alert_raised", alert: alert("SOS", { details: { kind: "CRASH_DETECTED", hAccM: 5 } }) };
    expect(minimiseForArchive(sos)).toBe(sos);
    const regroup: RideEvent = { kind: "regroup_set", regroup: { regroupId: "r", name: "Tea", lat: 1, lon: 2, radiusM: 100, setBy: "u1", setAtMs: 0 } };
    expect(minimiseForArchive(regroup)).toBe(regroup);
  });
});
