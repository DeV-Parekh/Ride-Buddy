import { describe, expect, it } from "vitest";
import { TokenBucket } from "../../src/lib/tokenBucket";
import { KeyedRateLimiter } from "../../src/http/rateLimit";

describe("TokenBucket", () => {
  it("allows a burst up to capacity, then refills at the configured rate", () => {
    const bucket = new TokenBucket(5, 2, 0);
    for (let i = 0; i < 5; i++) expect(bucket.tryTake(0)).toBe(true);
    expect(bucket.tryTake(0)).toBe(false);
    expect(bucket.msUntilAvailable(0)).toBe(500);
    expect(bucket.tryTake(499)).toBe(false);
    expect(bucket.tryTake(500)).toBe(true);
  });
  it("never exceeds capacity after a long idle period", () => {
    const bucket = new TokenBucket(3, 1, 0);
    let taken = 0;
    while (bucket.tryTake(1_000_000)) taken++;
    expect(taken).toBe(3);
  });
  it("ignores clocks that go backwards", () => {
    const bucket = new TokenBucket(1, 1, 10_000);
    expect(bucket.tryTake(10_000)).toBe(true);
    expect(bucket.tryTake(0)).toBe(false);
  });
});

describe("KeyedRateLimiter (60/min per user)", () => {
  it("returns a Retry-After once a key is exhausted, independently per key", () => {
    const limiter = new KeyedRateLimiter(60, 60);
    for (let i = 0; i < 60; i++) expect(limiter.check("u1", 0)).toBe(0);
    expect(limiter.check("u1", 0)).toBe(1);
    expect(limiter.check("u2", 0)).toBe(0);
    expect(limiter.check("u1", 1000)).toBe(0);
  });
  it("bounds memory by evicting the oldest keys", () => {
    const limiter = new KeyedRateLimiter(1, 1, 3);
    for (const key of ["a", "b", "c", "d"]) limiter.check(key, 0);
    // "a" was evicted, so it starts with a fresh bucket.
    expect(limiter.check("a", 0)).toBe(0);
  });
});
