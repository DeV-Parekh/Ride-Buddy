/**
 * Daily Supabase free-tier guard (db research §1.7): `db_budget()` reports the database size
 * against the 500 MB free limit and an alert level of 350 MB (limit minus project baseline,
 * PostGIS and 20 % headroom). The result goes to Workers Logs; an alert-level line is a warning
 * an operator can filter on. The call also counts as database activity, which keeps a quiet
 * free project from being paused after 7 idle days.
 */
import { log } from "../lib/log";
import type { SupabaseClient } from "../supabase/rest";

export interface DbBudget {
  databaseBytes: number;
  alertAtBytes: number;
  limitBytes: number;
  largestRelations?: Array<{ relation: string; bytes: number }>;
}

export async function checkDbBudget(supabase: SupabaseClient): Promise<DbBudget> {
  const budget = await supabase.rpc<DbBudget>("db_budget");
  const fields = {
    databaseBytes: budget.databaseBytes,
    alertAtBytes: budget.alertAtBytes,
    limitBytes: budget.limitBytes,
    largestRelation: budget.largestRelations?.[0]?.relation ?? null,
    largestRelationBytes: budget.largestRelations?.[0]?.bytes ?? null,
  };
  if (budget.databaseBytes >= budget.alertAtBytes) log.warn("db_budget.alert", fields);
  else log.info("db_budget.ok", fields);
  return budget;
}
