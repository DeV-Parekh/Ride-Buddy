import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GroupRide } from "../../src/group/GroupRide";
import type { RideStore } from "../../src/group/store";
import { google, supabase } from "./fakes";
import { advance, eventually, freezeTime, liveRide, now, realTime, stub } from "./helpers";

beforeEach(() => {
  freezeTime();
  supabase.reset();
  google.reset();
});
afterEach(() => realTime());

describe("free-tier budget meter (research §1.2, §5)", () => {
  it("15 riders at 1 Hz: extrapolated reference ride stays within DO request and row-write budgets", async () => {
    const riders = 15;
    const seconds = 600;
    const { sockets, ride } = await liveRide(Array.from({ length: riders }, (_, i) => `R${i}`));
    const start = await stub(ride.id).getMetrics();

    for (let t = 1; t <= seconds; t++) {
      advance(1000);
      sockets.forEach((s, i) => s.pos(t * 15 - i * 80, { speedMps: 15 }));
      const expected = start.messagesIn + t * riders;
      await eventually(async () => {
        if ((await stub(ride.id).getMetrics()).messagesIn < expected) throw new Error("pending");
      }, 10_000);
      if (t % 10 === 0) await runDurableObjectAlarm(stub(ride.id));
    }
    const end = await stub(ride.id).getMetrics();
    const messages = end.messagesIn - start.messagesIn;
    const alarms = end.alarms - start.alarms;
    const alarmWrites = end.setAlarmCalls - start.setAlarmCalls;
    const rows = end.rowsWritten - start.rowsWritten;
    expect(messages).toBe(riders * seconds);
    expect(alarms).toBe(seconds / 10);
    expect(alarmWrites).toBeLessThanOrEqual(seconds / 10 + 2);
    // No per-position writes: only the 120 s snapshots (15 riders × 5) and a few events.
    expect(rows).toBeLessThanOrEqual(riders * (seconds / 120) + 10);

    // Reference ride (ARCHITECTURE §5): 15 riders, 4 h moving at 1 Hz + 1 h stopped at 0.2 Hz.
    const hours = 5;
    const incoming = riders * (4 * 3600 + 3600 / 5);
    const alarmsPerRide = (alarms / seconds) * hours * 3600;
    const requestsPerRide = incoming / 20 + alarmsPerRide + 200;
    const rowsPerRide = ((rows + alarmWrites) / seconds) * hours * 3600 + 300;
    console.log(JSON.stringify({ messages, alarms, alarmWrites, rows, requestsPerRide: Math.round(requestsPerRide), rowsPerRide: Math.round(rowsPerRide) }));
    expect(requestsPerRide).toBeLessThanOrEqual(14_000);
    expect(rowsPerRide).toBeLessThanOrEqual(6_000);

    // Every rider received coalesced position frames, about one per second.
    const frames = sockets[0]!.ofType("positions").length;
    expect(frames).toBeGreaterThan(seconds * 0.9);
    expect(frames).toBeLessThanOrEqual(seconds + 2);
    void now;
  }, 120_000);

  it("writes exactly one row per insert into WITHOUT ROWID tables (no hidden autoindex)", async () => {
    const { ride } = await liveRide(["Asha"]);
    const deltas = await runInDurableObject(stub(ride.id), (instance: GroupRide) => {
      const store = (instance as unknown as { store: RideStore }).store;
      const measure = (fn: () => void) => {
        const before = store.rowsWritten;
        fn();
        return store.rowsWritten - before;
      };
      const member = { userId: "0192f3e7-0000-7000-8000-00000000beef", displayName: "x", role: "MEMBER" as const, joinOrder: 99, joinedAtMs: 0, leftAtMs: null, removed: false, erased: false, pushToken: null, installId: null, platform: null, appVersion: null, lastPos: null, lastSeenMs: null, offlineSinceMs: null, offlineAlertId: null, drifted: false, styleCard: null };
      const alert = { alertId: "0192f3e7-0000-7000-8000-00000000a1e7", kind: "SOS" as const, subjectUserId: member.userId, raisedBy: member.userId, raisedAtMs: 0, details: {}, ackedBy: [], active: true, clearedAtMs: null, clearedBy: null, clearReason: null, push: { pending: [] } };
      return {
        memberInsert: measure(() => store.saveMember(member)),
        memberUpdate: measure(() => store.saveMember({ ...member, displayName: "y" })),
        alertInsert: measure(() => store.saveAlert(alert)),
        eventInsert: measure(() => store.insertEvent({ sseq: 1_000_000, tsMs: 0, event: { kind: "regroup_cleared", regroupId: "r" } })),
      };
    });
    expect(deltas).toEqual({ memberInsert: 1, memberUpdate: 1, alertInsert: 1, eventInsert: 1 });
  });
});
