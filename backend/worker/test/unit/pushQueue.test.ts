import { describe, expect, it } from "vitest";
import { PushQueue, pushDeadlineMs, retryDelayMs } from "../../src/group/pushQueue";

describe("push retry policy", () => {
  it("retries SOS every 10 s and others with exponential backoff capped at 80 s", () => {
    expect([1, 2, 3, 4].map((a) => retryDelayMs("SOS", a, null, false))).toEqual([10_000, 10_000, 10_000, 10_000]);
    expect([1, 2, 3, 4, 5].map((a) => retryDelayMs("STOP_REQUEST", a, null, false))).toEqual([10_000, 20_000, 40_000, 80_000, 80_000]);
  });
  it("honours Retry-After and waits at least 60 s on quota errors", () => {
    expect(retryDelayMs("DRIFT", 1, 120_000, false)).toBe(120_000);
    expect(retryDelayMs("SOS", 1, null, true)).toBe(60_000);
  });
  it("bounds SOS retries to 10 min and others to the message TTL", () => {
    expect(pushDeadlineMs("SOS", 0, 3600)).toBe(600_000);
    expect(pushDeadlineMs("STOP_REQUEST", 0, 900)).toBe(900_000);
  });
});

describe("PushQueue", () => {
  const job = (alertId: string, userId: string, nextAttemptMs: number) => ({ alertId, kind: "SOS" as const, userId, attempt: 0, nextAttemptMs, deadlineMs: 1e9 });

  it("deduplicates (alert, user) and returns only due jobs", () => {
    const q = new PushQueue();
    q.enqueue(job("a", "u1", 0));
    q.enqueue(job("a", "u1", 0));
    q.enqueue(job("a", "u2", 500));
    expect(q.size).toBe(2);
    expect(q.nextDueMs()).toBe(0);
    expect(q.takeDue(100).map((j) => j.userId)).toEqual(["u1"]);
    expect(q.nextDueMs()).toBe(500);
  });
  it("drops jobs by alert and by user", () => {
    const q = new PushQueue();
    q.enqueue(job("a", "u1", 0));
    q.enqueue(job("b", "u1", 0));
    q.enqueue(job("b", "u2", 0));
    q.dropAlert("b");
    expect(q.hasJob("b", "u2")).toBe(false);
    q.dropUser("u1");
    expect(q.size).toBe(0);
  });
});
