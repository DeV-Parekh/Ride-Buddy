/**
 * Best-effort HTTP rate limiting (CONTRACTS §8: 60 requests/min per user). Each isolate keeps
 * its own buckets, so the effective global limit is per-isolate; the optional Workers Rate
 * Limiting binding is used instead when configured.
 */
import { TokenBucket } from "../lib/tokenBucket";

export class KeyedRateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(
    private readonly capacity: number,
    private readonly perMinute: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** Seconds until one more request would be allowed for `key` (0 = allowed), without consuming. */
  peek(key: string, nowMs: number): number {
    const bucket = this.buckets.get(key);
    if (!bucket) return 0;
    return Math.ceil(bucket.msUntilAvailable(nowMs) / 1000);
  }

  /** Returns 0 when allowed, otherwise the seconds to wait (for Retry-After). */
  check(key: string, nowMs: number): number {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new TokenBucket(this.capacity, this.perMinute / 60, nowMs);
      this.buckets.set(key, bucket);
      if (this.buckets.size > this.maxKeys) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
    }
    if (bucket.tryTake(nowMs)) return 0;
    return Math.max(1, Math.ceil(bucket.msUntilAvailable(nowMs) / 1000));
  }
}

/** Per user, after authentication. */
export const userLimiter = new KeyedRateLimiter(60, 60);
/**
 * Failed authentications per client IP (bounds JWT-verification work from one source).
 * Only failures count: Indian mobile carriers put many riders behind one CGNAT address, so a
 * plain per-IP request limit would throttle legitimate users.
 */
export const authFailureLimiter = new KeyedRateLimiter(30, 30);

export async function checkUserRate(binding: RateLimit | undefined, userId: string, nowMs: number): Promise<number> {
  if (binding) {
    const { success } = await binding.limit({ key: userId });
    return success ? 0 : 60;
  }
  return userLimiter.check(userId, nowMs);
}
