import { describe, expect, it } from "vitest";
import { INVITE_ALPHABET, generateInviteCode, normalizeInviteCode } from "../../src/group/inviteCode";

describe("invite codes", () => {
  it("are 6 characters from the look-alike-free alphabet", () => {
    for (let i = 0; i < 500; i++) {
      const code = generateInviteCode();
      expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    }
    expect(INVITE_ALPHABET).not.toMatch(/[01ILO]/);
  });

  it("use every symbol with roughly equal frequency (no modulo bias)", () => {
    const counts = new Map<string, number>();
    const samples = 31 * 2000;
    let total = 0;
    while (total < samples) {
      for (const ch of generateInviteCode()) {
        counts.set(ch, (counts.get(ch) ?? 0) + 1);
        total++;
      }
    }
    const expected = total / 31;
    // Chi-square with 30 degrees of freedom; 59.7 is the p = 0.001 critical value.
    let chi2 = 0;
    for (const ch of INVITE_ALPHABET) chi2 += ((counts.get(ch) ?? 0) - expected) ** 2 / expected;
    expect(chi2).toBeLessThan(59.7);
  });

  it("normalises case and whitespace and rejects impossible codes", () => {
    expect(normalizeInviteCode(" ab3xyz ")).toBe("AB3XYZ");
    expect(normalizeInviteCode("AB3XY")).toBeNull();
    expect(normalizeInviteCode("AB3XY0")).toBeNull();
    expect(normalizeInviteCode("AB3XYI")).toBeNull();
  });
});
