/**
 * Cron-triggered housekeeping (wrangler.jsonc `triggers.crons`, one hourly trigger so the
 * account's 5 free cron triggers are not used up):
 * - every hour: drain the R2 delete outbox;
 * - once a day (the 03:xx UTC run): check the Supabase database budget.
 * Failures are logged and retried by the next run; nothing here is on a user's request path.
 */
import type { Env } from "../env";
import { SubrequestBudget } from "../lib/budget";
import { log } from "../lib/log";
import { SupabaseClient } from "../supabase/rest";
import { checkDbBudget } from "./dbBudget";
import { drainR2DeleteOutbox } from "./r2Outbox";

/** UTC hour of the daily jobs (09:00 IST, after the 05:30 IST free-tier reset). */
export const DAILY_JOBS_UTC_HOUR = 3;

export async function runScheduled(scheduledTimeMs: number, env: Env): Promise<void> {
  let supabase: SupabaseClient;
  try {
    supabase = new SupabaseClient({ url: env.SUPABASE_URL, secretKey: env.SUPABASE_SECRET_KEY });
  } catch (error) {
    log.error("scheduled.not_configured", error);
    return;
  }
  const budget = new SubrequestBudget();
  if (new Date(scheduledTimeMs).getUTCHours() === DAILY_JOBS_UTC_HOUR) {
    try {
      await checkDbBudget(supabase);
    } catch (error) {
      log.error("db_budget.failed", error);
    }
    budget.spend();
  }
  try {
    const result = await drainR2DeleteOutbox(supabase, env.RAW_BUCKET, budget);
    if (result.claimed > 0) log.info("r2_outbox.drained", { ...result });
  } catch (error) {
    log.error("r2_outbox.failed", error);
  }
}
