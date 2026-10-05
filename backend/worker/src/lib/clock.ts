/**
 * Single time source for all server rules (presence, drift, TTLs, rate limits).
 *
 * Production reads `Date.now()`. Tests replace `clock.now` to drive time-based rules
 * deterministically; the Workers Vitest integration shares module instances between the
 * test file, the Worker and its Durable Objects, so one override reaches all of them.
 */
export const clock = {
  now: (): number => Date.now(),
};
