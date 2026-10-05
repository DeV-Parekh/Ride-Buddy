import { describe, expect, it } from "vitest";
import { drainR2DeleteOutbox, type OutboxEntry } from "../../src/housekeeping/r2Outbox";
import { SubrequestBudget } from "../../src/lib/budget";
import { SupabaseClient } from "../../src/supabase/rest";

const U = "0192f3e7-0000-7000-8000-000000000001";
const R1 = "0192f3e7-0000-7000-8000-0000000000a1";
const R2 = "0192f3e7-0000-7000-8000-0000000000a2";

/** In-memory R2 bucket: list pages of `limit` keys in lexical order, delete by key. */
class MemoryBucket {
  keys = new Set<string>();
  calls = 0;
  failDeletes = false;

  add(...keys: string[]): void {
    for (const k of keys) this.keys.add(k);
  }

  async list(options: { prefix: string; limit: number }) {
    this.calls++;
    const all = [...this.keys].filter((k) => k.startsWith(options.prefix)).sort();
    const page = all.slice(0, options.limit);
    return { objects: page.map((key) => ({ key })), truncated: all.length > page.length };
  }

  async delete(keys: string[]) {
    this.calls++;
    if (this.failDeletes) throw new Error("R2 unavailable");
    for (const k of keys) this.keys.delete(k);
  }
}

/** The DB side of the outbox: claim marks entries, complete removes them. */
function outboxClient(entries: OutboxEntry[]) {
  const claimed = new Set<number>();
  const completed: number[] = [];
  const client = new SupabaseClient({
    url: "https://p.supabase.co",
    secretKey: "sb_secret_x",
    fetchImpl: (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { p_limit?: number; p_ids?: number[] };
      if (String(url).endsWith("/rpc/claim_r2_deletes")) {
        const batch = entries.filter((e) => !claimed.has(e.id) && !completed.includes(e.id)).slice(0, body.p_limit);
        for (const e of batch) claimed.add(e.id);
        return Response.json(batch.map((e) => ({ ...e, attempts: e.attempts + 1 })));
      }
      if (String(url).endsWith("/rpc/complete_r2_deletes")) {
        completed.push(...body.p_ids!);
        return Response.json(body.p_ids!.length);
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch,
  });
  return { client, completed };
}

const key = (ride: string, i: number) => `raw/${U}/${ride}/${String(i).padStart(4, "0")}.rbr`;

describe("drainR2DeleteOutbox", () => {
  it("deletes single objects and whole ride prefixes, then completes those entries", async () => {
    const bucket = new MemoryBucket();
    bucket.add(key(R1, 0), key(R1, 1), key(R2, 0), key(R2, 1), key(R2, 2));
    const { client, completed } = outboxClient([
      { id: 1, kind: "OBJECT", r2_key: key(R1, 0), attempts: 0 },
      { id: 2, kind: "PREFIX", r2_key: `raw/${U}/${R2}/`, attempts: 0 },
    ]);
    const result = await drainR2DeleteOutbox(client, bucket as unknown as R2Bucket, new SubrequestBudget());
    expect(result).toEqual({ claimed: 2, completed: 2, objectsDeleted: 4, deferred: 0 });
    expect(completed.sort()).toEqual([1, 2]);
    expect([...bucket.keys]).toEqual([key(R1, 1)]);
  });

  it("works through a prefix larger than one list page", async () => {
    const bucket = new MemoryBucket();
    for (let i = 0; i < 2500; i++) bucket.add(`raw/${U}/${R1}/p${String(i).padStart(5, "0")}`);
    const { client } = outboxClient([{ id: 7, kind: "PREFIX", r2_key: `raw/${U}/`, attempts: 0 }]);
    const result = await drainR2DeleteOutbox(client, bucket as unknown as R2Bucket, new SubrequestBudget());
    expect(result.completed).toBe(1);
    expect(result.objectsDeleted).toBe(2500);
    expect(bucket.keys.size).toBe(0);
  });

  it("leaves a prefix claimed (not completed) when the subrequest budget runs out mid-way", async () => {
    const bucket = new MemoryBucket();
    for (let i = 0; i < 5000; i++) bucket.add(`raw/${U}/${R1}/x${String(i).padStart(5, "0")}`);
    const { client, completed } = outboxClient([{ id: 9, kind: "PREFIX", r2_key: `raw/${U}/`, attempts: 0 }]);
    const result = await drainR2DeleteOutbox(client, bucket as unknown as R2Bucket, new SubrequestBudget(6));
    expect(completed).toEqual([]);
    expect(result.deferred).toBe(1);
    expect(result.objectsDeleted).toBeGreaterThan(0);
    expect(bucket.keys.size).toBeLessThan(5000);
  });

  it("never deletes outside raw/ and keeps failed deletions for a later run", async () => {
    const bucket = new MemoryBucket();
    bucket.add("other/thing", key(R1, 0));
    const { client, completed } = outboxClient([
      { id: 1, kind: "PREFIX", r2_key: "other/", attempts: 0 },
      { id: 2, kind: "OBJECT", r2_key: `raw/${U}/${R1}/`, attempts: 0 },
    ]);
    const result = await drainR2DeleteOutbox(client, bucket as unknown as R2Bucket, new SubrequestBudget());
    expect(result).toMatchObject({ claimed: 2, completed: 0, deferred: 2 });
    expect(bucket.keys.has("other/thing")).toBe(true);

    bucket.failDeletes = true;
    const failing = outboxClient([{ id: 3, kind: "OBJECT", r2_key: key(R1, 0), attempts: 6 }]);
    const failed = await drainR2DeleteOutbox(failing.client, bucket as unknown as R2Bucket, new SubrequestBudget());
    expect(failed).toMatchObject({ claimed: 1, completed: 0, deferred: 1 });
    expect(failing.completed).toEqual([]);
    expect(completed).toEqual([]);
  });

  it("claims again while full batches keep coming, within the budget", async () => {
    const bucket = new MemoryBucket();
    const entries: OutboxEntry[] = Array.from({ length: 250 }, (_, i) => ({ id: i + 1, kind: "OBJECT", r2_key: key(R1, i % 1000), attempts: 0 }));
    const { client, completed } = outboxClient(entries);
    const result = await drainR2DeleteOutbox(client, bucket as unknown as R2Bucket, new SubrequestBudget());
    expect(result).toMatchObject({ claimed: 250, completed: 250, deferred: 0 });
    expect(completed).toHaveLength(250);
  });
});
