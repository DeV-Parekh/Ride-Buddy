import { describe, expect, it } from "vitest";
import { array, bool, int, literal, maybe, num, object, oneOf, optional, parse, text, uuid } from "../../src/lib/schema";

describe("schema validator", () => {
  const schema = object({
    name: text({ min: 1, max: 5, truncate: true }),
    code: text({ min: 2, max: 3, pattern: /^[A-Z]+$/ }),
    n: num({ min: 0, max: 10 }),
    i: optional(int({ min: 1 })),
    flag: bool(),
    kind: oneOf(["A", "B"] as const),
    v: literal("1.0"),
    id: uuid(),
    opt: maybe(num({ min: 0, max: 1 })),
    list: optional(array(int({ min: 0, max: 9 }), { max: 2 })),
  });
  const valid = { name: " Asha ", code: "AB", n: 3, flag: true, kind: "A", v: "1.0", id: "0192F3E7-7C1A-7B4E-9A2D-3F5E6A7B8C9D", extra: 1 };

  it("accepts valid input, trims, lowercases UUIDs and drops unknown keys", () => {
    const result = parse(schema, valid);
    expect(result).toEqual({
      ok: true,
      value: { name: "Asha", code: "AB", n: 3, flag: true, kind: "A", v: "1.0", id: "0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d", opt: null },
    });
  });

  it("truncates free text by code points instead of rejecting it", () => {
    const result = parse(schema, { ...valid, name: "😀😀😀😀😀😀😀" });
    expect(result.ok && result.value.name).toBe("😀😀😀😀😀");
  });

  it("reports every invalid field with its path", () => {
    const result = parse(schema, { ...valid, code: "abcd", n: 11, i: 1.5, flag: "yes", kind: "C", v: "2.0", id: "x", list: [1, 99] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((i) => i.path).sort()).toEqual(["code", "flag", "i", "id", "kind", "list.1", "n", "v"].sort());
  });

  it("rejects non-finite numbers, wrong roots and too-long arrays", () => {
    expect(parse(num({ min: 0, max: 1 }), Number.NaN).ok).toBe(false);
    expect(parse(num({ min: 0, max: 1 }), Number.POSITIVE_INFINITY).ok).toBe(false);
    expect(parse(schema, null).ok).toBe(false);
    expect(parse(schema, [valid]).ok).toBe(false);
    expect(parse(array(int(), { max: 1 }), [1, 2]).ok).toBe(false);
  });

  it("enforces the minimum length after cleaning", () => {
    expect(parse(text({ min: 1, max: 10, truncate: true }), " \u0000\t ").ok).toBe(false);
  });
});
