import { describe, expect, it } from "vitest";
import { cleanText, exceedsUtf8Bytes, utf8Length } from "../../src/lib/text";

describe("cleanText", () => {
  it("removes control and bidi-override characters and collapses whitespace", () => {
    expect(cleanText("  Fuel\u0000 stop\n\n‮evil  ", 100)).toBe("Fuel stop evil");
  });
  it("truncates by code points without splitting surrogate pairs", () => {
    expect(cleanText("ab😀cd", 3)).toBe("ab😀");
    expect(Array.from(cleanText("नमस्ते दुनिया", 5)).length).toBeLessThanOrEqual(5);
  });
});

describe("UTF-8 size helpers", () => {
  it("measures multi-byte text", () => {
    expect(utf8Length("é")).toBe(2);
    expect(utf8Length("😀")).toBe(4);
  });
  it("detects frames over the limit, including multi-byte ones", () => {
    expect(exceedsUtf8Bytes("a".repeat(8192), 8192)).toBe(false);
    expect(exceedsUtf8Bytes("a".repeat(8193), 8192)).toBe(true);
    expect(exceedsUtf8Bytes("é".repeat(4097), 8192)).toBe(true);
    expect(exceedsUtf8Bytes("é".repeat(4096), 8192)).toBe(false);
  });
});
