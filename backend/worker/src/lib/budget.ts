/**
 * Counts subrequests within one Worker invocation. Workers Free allows 50 per invocation, and
 * R2 binding calls, Durable Object calls and fetches all count, so long-running jobs (account
 * erasure, the R2 delete outbox) stop early and let a retry or the next run continue.
 */
export const SUBREQUEST_BUDGET = 45;

export class SubrequestBudget {
  private used = 0;

  constructor(private readonly limit = SUBREQUEST_BUDGET) {}

  spend(count = 1): void {
    this.used += count;
  }

  /** True while at least `reserve` + 1 subrequests remain. */
  allows(reserve = 0): boolean {
    return this.used + reserve < this.limit;
  }

  get spent(): number {
    return this.used;
  }
}
