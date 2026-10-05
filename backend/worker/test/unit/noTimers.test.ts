import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Research pitfall P2: one pending setTimeout/setInterval makes a Durable Object
// non-hibernatable and billed by wall clock (~2,250 GB-s per ride instead of ~40).
// P14: `node:` imports pass under the test runner's nodejs_compat but fail on deploy.
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : [],
  );
}

describe("source hygiene", () => {
  const files = sources(join(__dirname, "../../src"));
  it("never uses timers anywhere in the Worker or Durable Object", () => {
    for (const file of files) expect(readFileSync(file, "utf8"), file).not.toMatch(/\bset(Timeout|Interval)\s*\(/);
  });
  it("never imports node: modules (no nodejs_compat in production)", () => {
    for (const file of files) expect(readFileSync(file, "utf8"), file).not.toMatch(/from\s+["']node:/);
  });
});
