/**
 * Drains the DB's R2 delete outbox (backend/db migration 0400/0800; db research §1.6, pitfall
 * 18). Every DB path that drops a reference to raw data enqueues the R2 key: deleting a segment
 * row (OBJECT), a ride (PREFIX raw/{user}/{ride}/, which also covers uploads that were never
 * completed) or an account (PREFIX raw/{user}/). Without this drain, a ride deleted in the app
 * under RLS would leave its raw files in R2 forever.
 *
 * Protocol: `claim_r2_deletes(p_limit)` marks up to p_limit entries as claimed for 15 min and
 * returns them; `complete_r2_deletes(p_ids)` removes finished ones. An entry that is not
 * completed (error, or the subrequest budget ran out in the middle of a large prefix) is
 * reclaimed by a later run once its claim expires. Deleting an absent object is a no-op, so
 * repeats are harmless.
 */
import type { SubrequestBudget } from "../lib/budget";
import { log } from "../lib/log";
import type { SupabaseClient } from "../supabase/rest";

export interface OutboxEntry {
  id: number;
  kind: "OBJECT" | "PREFIX";
  r2_key: string;
  attempts: number;
}

export interface DrainResult {
  claimed: number;
  completed: number;
  objectsDeleted: number;
  /** Entries left claimed for a later run (errors or budget). */
  deferred: number;
}

/** Same shape as the outbox's CHECK constraint: only raw files can ever be deleted. */
const RAW_KEY_RE = /^raw\/[0-9a-f-]{36}\/([0-9a-f-]{36}\/([0-9]{4}\.rbr)?)?$/;
const CLAIM_LIMIT = 100;
const R2_PAGE = 1000;
/** Entries that keep failing are logged loudly so an operator can look at them. */
const ATTEMPTS_WARNING = 5;

export async function drainR2DeleteOutbox(supabase: SupabaseClient, bucket: R2Bucket, budget: SubrequestBudget): Promise<DrainResult> {
  const result: DrainResult = { claimed: 0, completed: 0, objectsDeleted: 0, deferred: 0 };
  // Each round needs at least a claim, one R2 call and the completion.
  while (budget.allows(2)) {
    const entries = await supabase.rpc<OutboxEntry[]>("claim_r2_deletes", { p_limit: CLAIM_LIMIT });
    budget.spend();
    if (entries.length === 0) break;
    result.claimed += entries.length;

    const done = await processEntries(entries, bucket, budget, result);
    result.deferred += entries.length - done.length;
    if (done.length > 0) {
      await supabase.rpc<number>("complete_r2_deletes", { p_ids: done });
      budget.spend();
      result.completed += done.length;
    }
    if (entries.length < CLAIM_LIMIT || done.length < entries.length) break;
  }
  return result;
}

function isValidEntry(entry: OutboxEntry): boolean {
  return RAW_KEY_RE.test(entry.r2_key) && (entry.kind === "OBJECT") === entry.r2_key.endsWith(".rbr");
}

/** Deletes what the budget allows; returns the ids of fully processed entries. */
async function processEntries(entries: OutboxEntry[], bucket: R2Bucket, budget: SubrequestBudget, result: DrainResult): Promise<number[]> {
  const valid: OutboxEntry[] = [];
  for (const entry of entries) {
    if (entry.attempts >= ATTEMPTS_WARNING) log.warn("r2_outbox.retrying", { id: entry.id, kind: entry.kind, attempts: entry.attempts });
    // Never delete anything outside raw/. The DB's CHECK constraint makes this impossible, so
    // such an entry is left claimed (and logged) for an operator rather than dropped.
    if (isValidEntry(entry)) valid.push(entry);
    else log.error("r2_outbox.invalid_key", new Error("key outside raw/ or kind mismatch"), { id: entry.id, kind: entry.kind });
  }

  const done: number[] = [];
  const objects = valid.filter((e) => e.kind === "OBJECT");
  if (objects.length > 0 && budget.allows(1)) {
    budget.spend();
    try {
      await bucket.delete(objects.map((e) => e.r2_key));
      result.objectsDeleted += objects.length;
      done.push(...objects.map((e) => e.id));
    } catch (error) {
      log.error("r2_outbox.delete_failed", error, { kind: "OBJECT", count: objects.length });
    }
  }

  for (const entry of valid.filter((e) => e.kind === "PREFIX")) {
    if (!budget.allows(1)) break;
    try {
      if (await deletePrefix(bucket, entry.r2_key, budget, result)) done.push(entry.id);
    } catch (error) {
      log.error("r2_outbox.delete_failed", error, { id: entry.id, kind: "PREFIX" });
    }
  }
  return done;
}

/** Deletes every object under a prefix, page by page; false if the budget ran out first. */
async function deletePrefix(bucket: R2Bucket, prefix: string, budget: SubrequestBudget, result: DrainResult): Promise<boolean> {
  // Re-listing from the start each time is correct because each page is deleted before the
  // next list call, so no cursor is needed.
  while (budget.allows(1)) {
    const page = await bucket.list({ prefix, limit: R2_PAGE });
    budget.spend();
    if (page.objects.length > 0) {
      if (!budget.allows(1)) return false;
      await bucket.delete(page.objects.map((o) => o.key));
      budget.spend();
      result.objectsDeleted += page.objects.length;
    }
    if (!page.truncated) return true;
  }
  return false;
}
