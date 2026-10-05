import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { supabase } from "./fakes";
import { freezeTime, realTime } from "./helpers";

const USER = "0192f3e7-0000-7000-8000-00000000c001";
const RIDE_A = "0192f3e7-0000-7000-8000-00000000d001";
const RIDE_B = "0192f3e7-0000-7000-8000-00000000d002";
const key = (ride: string, i: number) => `raw/${USER}/${ride}/${String(i).padStart(4, "0")}.rbr`;

async function runCron(utcHour: number): Promise<void> {
  const when = new Date(Date.UTC(2026, 9, 5, utcHour, 17));
  await worker.scheduled(createScheduledController({ scheduledTime: when, cron: "17 * * * *" }), env);
}

beforeEach(async () => {
  freezeTime();
  supabase.reset();
  const listed = await env.RAW_BUCKET.list({ prefix: `raw/${USER}/` });
  if (listed.objects.length > 0) await env.RAW_BUCKET.delete(listed.objects.map((o) => o.key));
});
afterEach(() => {
  realTime();
  vi.restoreAllMocks();
});

describe("scheduled housekeeping", () => {
  it("drains the R2 delete outbox: a deleted ride's prefix and a single segment, through the real R2 binding", async () => {
    for (let i = 0; i < 3; i++) await env.RAW_BUCKET.put(key(RIDE_A, i), new Uint8Array([i]));
    for (let i = 0; i < 2; i++) await env.RAW_BUCKET.put(key(RIDE_B, i), new Uint8Array([i]));
    supabase.outbox.push(
      { id: 1, kind: "PREFIX", r2_key: `raw/${USER}/${RIDE_A}/`, claimed: false, attempts: 0 },
      { id: 2, kind: "OBJECT", r2_key: key(RIDE_B, 1), claimed: false, attempts: 0 },
    );
    await runCron(10);
    expect(supabase.outbox).toEqual([]);
    const left = (await env.RAW_BUCKET.list({ prefix: `raw/${USER}/` })).objects.map((o) => o.key);
    expect(left).toEqual([key(RIDE_B, 0)]);
    // Not the daily hour: no budget check.
    expect(supabase.requests.some((r) => r.path.endsWith("/rpc/db_budget"))).toBe(false);
  });

  it("checks the database budget once a day and logs a warning at the alert level", async () => {
    const warn = vi.spyOn(console, "warn");
    supabase.databaseBytes = 360 * 1024 * 1024;
    await runCron(3);
    expect(supabase.requests.filter((r) => r.path.endsWith("/rpc/db_budget"))).toHaveLength(1);
    expect(warn.mock.calls.some(([line]) => String(line).includes('"event":"db_budget.alert"'))).toBe(true);
  });

  it("logs and survives a Supabase outage (the next hourly run retries)", async () => {
    const error = vi.spyOn(console, "error");
    supabase.failNext = 2; // the daily budget call and the outbox claim of the first run
    supabase.outbox.push({ id: 3, kind: "OBJECT", r2_key: key(RIDE_A, 0), claimed: false, attempts: 0 });
    await expect(runCron(3)).resolves.toBeUndefined();
    expect(error.mock.calls.some(([line]) => String(line).includes("r2_outbox.failed"))).toBe(true);
    expect(supabase.outbox).toHaveLength(1);
    await runCron(4);
    expect(supabase.outbox).toEqual([]);
  });
});
