import { describe, expect, it } from "vitest";
import { isUuid, uuidv7 } from "../../src/lib/uuid";

describe("uuidv7", () => {
  it("produces RFC 9562 version-7 UUIDs carrying the millisecond timestamp", () => {
    const now = 1_759_650_000_123;
    const id = uuidv7(now);
    expect(isUuid(id)).toBe(true);
    expect(id[14]).toBe("7");
    expect(["8", "9", "a", "b"]).toContain(id[19]);
    expect(parseInt(id.replace(/-/g, "").slice(0, 12), 16)).toBe(now);
  });
  it("is unique across many calls in the same millisecond", () => {
    const ids = new Set(Array.from({ length: 2000 }, () => uuidv7(1)));
    expect(ids.size).toBe(2000);
  });
  it("accepts only lowercase canonical UUIDs", () => {
    expect(isUuid("0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d")).toBe(true);
    expect(isUuid("0192F3E7-7C1A-7B4E-9A2D-3F5E6A7B8C9D")).toBe(false);
    expect(isUuid("../../etc/passwd")).toBe(false);
  });
});
