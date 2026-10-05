import { describe, expect, it } from "vitest";
import { NIL_UUID, archiveRide, eventParties, scrubIds } from "../../src/group/archive";
import type { MemberRecord, RideRecord } from "../../src/group/store";
import { DEFAULT_CONFIG } from "../../src/group/limits";
import type { StoredEvent } from "../../src/group/types";
import { SupabaseClient } from "../../src/supabase/rest";

const ride: RideRecord = {
  id: "g1", name: "Nandi", status: "ENDED", leaderUserId: "u1", createdBy: "u1", config: DEFAULT_CONFIG,
  createdAtMs: 0, firstConnectAtMs: 1, allDisconnectedAtMs: null, endedAtMs: 10_000, endReason: "LEADER", endedBy: "u1",
  archivedAtMs: null, archiveAttempts: 0, nextArchiveAtMs: 0,
};

function member(userId: string, joinOrder: number, extra: Partial<MemberRecord> = {}): MemberRecord {
  return {
    userId, displayName: userId, role: joinOrder === 1 ? "LEADER" : "MEMBER", joinOrder, joinedAtMs: joinOrder * 1000, leftAtMs: null,
    removed: false, erased: false, pushToken: null, installId: null, platform: null, appVersion: null, lastPos: null,
    lastSeenMs: null, offlineSinceMs: null, offlineAlertId: null, drifted: false, styleCard: null, ...extra,
  };
}

type Call = { method: string; url: string; body: unknown; prefer: string | undefined };

/** A PostgREST stand-in that records writes and answers the profiles lookup. */
function recordingClient(profiles: string[]): { client: SupabaseClient; calls: Call[] } {
  const calls: Call[] = [];
  const client = new SupabaseClient({
    url: "https://p.supabase.co",
    secretKey: "sb_secret_x",
    fetchImpl: (async (url: string, init: RequestInit) => {
      if (init.method === "GET") {
        const wanted = /id=in\.\(([^)]*)\)/.exec(decodeURIComponent(String(url)))![1]!.split(",");
        return Response.json(profiles.filter((id) => wanted.includes(id)).map((id) => ({ id })));
      }
      calls.push({ method: String(init.method), url: String(url), body: init.body ? JSON.parse(String(init.body)) : null, prefer: (init.headers as Record<string, string>).Prefer });
      return init.method === "PATCH" ? Response.json([]) : new Response(null, { status: 201 });
    }) as unknown as typeof fetch,
  });
  return { client, calls };
}

describe("archiveRide", () => {
  it("marks the ride ENDED, upserts members and inserts events idempotently, never writing erased users", async () => {
    const { client, calls } = recordingClient(["u1", "u2"]);
    const events: StoredEvent[] = [
      { sseq: 1, tsMs: 0, event: { kind: "member_joined", userId: "u1", displayName: "A", role: "LEADER", joinOrder: 1 } },
      { sseq: 2, tsMs: 1, event: { kind: "member_joined", userId: "u2", displayName: "B", role: "MEMBER", joinOrder: 2 } },
      { sseq: 3, tsMs: 2, event: { kind: "ride_ended", endedBy: "u1", reason: "LEADER" } },
      ...Array.from({ length: 600 }, (_, i): StoredEvent => ({ sseq: 4 + i, tsMs: 3, event: { kind: "regroup_cleared", regroupId: "r" } })),
    ];
    await archiveRide(client, ride, [member("u1", 1), member("u2", 2, { erased: true, leftAtMs: 5 })], events);

    expect(calls[0]).toMatchObject({ method: "PATCH", url: "https://p.supabase.co/rest/v1/group_rides?id=eq.g1", body: { status: "ENDED", ended_at: "1970-01-01T00:00:10.000Z" } });
    expect(calls[1]).toMatchObject({ method: "POST", prefer: "return=minimal,resolution=merge-duplicates" });
    expect((calls[1]!.body as Array<{ user_id: string }>).map((m) => m.user_id)).toEqual(["u1"]);
    const eventBatches = calls.slice(2);
    expect(eventBatches).toHaveLength(2);
    expect(eventBatches.every((c) => c.prefer === "return=minimal,resolution=ignore-duplicates")).toBe(true);
    const sseqs = eventBatches.flatMap((c) => (c.body as Array<{ sseq: number }>).map((e) => e.sseq));
    expect(sseqs).not.toContain(2);
    expect(sseqs).toHaveLength(602);
    expect((eventBatches[0]!.body as Array<Record<string, unknown>>)[0]).toEqual({
      group_ride_id: "g1", sseq: 1, kind: "member_joined", actor_user_id: "u1", subject_user_id: "u1",
      payload: events[0]!.event, created_at: "1970-01-01T00:00:00.000Z",
    });
  });

  it("treats a member whose account was deleted (no profile) like an erased one and scrubs their id", async () => {
    const { client, calls } = recordingClient(["u1"]);
    const drift = { alertId: "a1", kind: "DRIFT" as const, subjectUserId: "u1", raisedBy: null, raisedAtMs: 0, details: { componentId: "u3", componentSize: 2 }, ackedBy: ["u3"], active: true };
    const events: StoredEvent[] = [
      { sseq: 1, tsMs: 0, event: { kind: "member_joined", userId: "u1", displayName: "A", role: "LEADER", joinOrder: 1 } },
      { sseq: 2, tsMs: 0, event: { kind: "member_joined", userId: "u3", displayName: "Gone", role: "MEMBER", joinOrder: 2 } },
      { sseq: 3, tsMs: 1, event: { kind: "alert_raised", alert: drift } },
      { sseq: 4, tsMs: 2, event: { kind: "alert_acked", alertId: "a1", userId: "u3" } },
    ];
    await archiveRide(client, ride, [member("u1", 1), member("u3", 2)], events);
    const memberRows = calls.find((c) => c.url.includes("group_ride_members"))!.body as Array<{ user_id: string }>;
    expect(memberRows.map((m) => m.user_id)).toEqual(["u1"]);
    const eventRows = calls.filter((c) => c.url.includes("group_ride_events")).flatMap((c) => c.body as Array<{ sseq: number; payload: unknown }>);
    expect(eventRows.map((e) => e.sseq)).toEqual([1, 3]);
    expect(JSON.stringify(eventRows)).not.toContain("u3");
    expect((eventRows[1]!.payload as { alert: { details: { componentId: string }; ackedBy: string[] } }).alert).toMatchObject({
      details: { componentId: NIL_UUID },
      ackedBy: [NIL_UUID],
    });
  });
});

describe("archiveRide privacy and config (amendment A9)", () => {
  it("writes the final name and drift threshold, drops live-erased (nil UUID) events and strips positions", async () => {
    const { client, calls } = recordingClient(["u1", "u2"]);
    const pos = { tsMs: 1, lat: 12.98, lon: 77.6, hAccM: 5, speedMps: 10, courseRad: null, moving: true, batteryPct: 80 };
    const events: StoredEvent[] = [
      { sseq: 1, tsMs: 0, event: { kind: "member_joined", userId: NIL_UUID, displayName: "Former rider", role: "MEMBER", joinOrder: 2 } },
      { sseq: 2, tsMs: 1, event: { kind: "member_offline", userId: "u2", lastSeenMs: 1, lastPos: pos } },
      { sseq: 3, tsMs: 2, event: { kind: "signal", signalId: "s", userId: "u2", code: "OK", lat: 12.98, lon: 77.6 } },
    ];
    await archiveRide(client, { ...ride, name: "Renamed", config: { ...DEFAULT_CONFIG, driftThresholdM: 3500 } }, [member("u1", 1), member("u2", 2)], events);
    expect(calls[0]!.body).toMatchObject({ status: "ENDED", name: "Renamed", drift_threshold_m: 3500 });
    const rows = calls.filter((c) => c.url.includes("group_ride_events")).flatMap((c) => c.body as Array<{ sseq: number; payload: unknown }>);
    expect(rows.map((r) => r.sseq)).toEqual([2, 3]);
    expect(JSON.stringify(rows)).not.toContain("12.98");
  });
});

describe("scrubIds", () => {
  it("returns the same object when nothing matches", () => {
    const event = { kind: "member_online" as const, userId: "u1" };
    expect(scrubIds(event, new Set(["u9"]))).toBe(event);
  });
});

describe("eventParties", () => {
  it("attributes actor and subject per event kind", () => {
    const alert = { alertId: "a", kind: "SOS" as const, subjectUserId: "s", raisedBy: "r", raisedAtMs: 0, details: {}, ackedBy: [], active: true };
    expect(eventParties({ kind: "alert_raised", alert })).toEqual({ actor: "r", subject: "s" });
    expect(eventParties({ kind: "member_left", userId: "u", reason: "REMOVED" })).toEqual({ actor: null, subject: "u" });
    expect(eventParties({ kind: "alert_cleared", alertId: "a", clearedBy: "l", reason: "CANCELLED" })).toEqual({ actor: "l", subject: null });
    expect(eventParties({ kind: "config_changed", config: DEFAULT_CONFIG, name: "x" })).toEqual({ actor: null, subject: null });
  });
});
