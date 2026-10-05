import { describe, expect, it } from "vitest";
import { classifyPresence, lastHeardMs } from "../../src/group/presence";

describe("presence", () => {
  it("is ONLINE below 15 s, STALE from 15 s, OFFLINE from 30 s of silence", () => {
    expect(classifyPresence(14_999, 0, 15, 30)).toBe("ONLINE");
    expect(classifyPresence(15_000, 0, 15, 30)).toBe("STALE");
    expect(classifyPresence(29_999, 0, 15, 30)).toBe("STALE");
    expect(classifyPresence(30_000, 0, 15, 30)).toBe("OFFLINE");
  });

  it("counts an auto-answered ping as a frame", () => {
    expect(lastHeardMs(1000, new Date(25_000))).toBe(25_000);
    expect(lastHeardMs(30_000, new Date(25_000))).toBe(30_000);
    expect(lastHeardMs(30_000, null)).toBe(30_000);
    expect(classifyPresence(40_000, lastHeardMs(1000, new Date(30_000)), 15, 30)).toBe("ONLINE");
  });
});
