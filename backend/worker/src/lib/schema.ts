/**
 * Minimal declarative validator for HTTP bodies and WebSocket frames.
 *
 * Why not a schema library: the WebSocket path runs on every incoming frame of every rider
 * and the stateless Worker has a 10 ms CPU budget, so we keep validation allocation-light and
 * dependency-free. Semantics: unknown object keys are dropped (CONTRACTS §7.2), every issue is
 * reported with its field path (CONTRACTS §12 `details.fields`).
 */
import { cleanText } from "./text";

export interface Issue {
  path: string;
  message: string;
}

const INVALID: unique symbol = Symbol("invalid");
type Invalid = typeof INVALID;

export interface Schema<T> {
  /** @internal */
  check(value: unknown, path: string, issues: Issue[]): T | Invalid;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; issues: Issue[] };

export function parse<T>(schema: Schema<T>, value: unknown): ParseResult<T> {
  const issues: Issue[] = [];
  const result = schema.check(value, "", issues);
  if (result === INVALID || issues.length > 0) return { ok: false, issues };
  return { ok: true, value: result };
}

function fail(issues: Issue[], path: string, message: string): Invalid {
  issues.push({ path: path || "(root)", message });
  return INVALID;
}

function join(path: string, key: string | number): string {
  return path ? `${path}.${key}` : String(key);
}

interface TextOptions {
  /** Minimum length in code points after cleaning. Default 0. */
  min?: number;
  /** Maximum length in code points. */
  max: number;
  /** Free text: clean and truncate to `max` instead of rejecting (CONTRACTS §7.2). */
  truncate?: boolean;
  pattern?: RegExp;
}

/** A string. Free text is cleaned (control characters removed, trimmed). */
export function text(options: TextOptions): Schema<string> {
  return {
    check(value, path, issues) {
      if (typeof value !== "string") return fail(issues, path, "must be a string");
      let out: string;
      if (options.truncate) {
        out = cleanText(value, options.max);
      } else {
        out = value.trim();
        if (Array.from(out).length > options.max) return fail(issues, path, `must be at most ${options.max} characters`);
      }
      if (Array.from(out).length < (options.min ?? 0)) return fail(issues, path, `must be at least ${options.min} characters`);
      if (options.pattern && !options.pattern.test(out)) return fail(issues, path, "has an invalid format");
      return out;
    },
  };
}

interface NumberOptions {
  min: number;
  max: number;
  integer?: boolean;
}

/** A finite number within [min, max]. */
export function num(options: NumberOptions): Schema<number> {
  return {
    check(value, path, issues) {
      if (typeof value !== "number" || !Number.isFinite(value)) return fail(issues, path, "must be a finite number");
      if (options.integer && !Number.isInteger(value)) return fail(issues, path, "must be an integer");
      if (value < options.min || value > options.max) {
        return fail(issues, path, `must be between ${options.min} and ${options.max}`);
      }
      return value;
    },
  };
}

/** An integer within [min, max] (defaults to the safe-integer range). */
export function int(options: Partial<NumberOptions> = {}): Schema<number> {
  return num({ min: options.min ?? Number.MIN_SAFE_INTEGER, max: options.max ?? Number.MAX_SAFE_INTEGER, integer: true });
}

export function bool(): Schema<boolean> {
  return {
    check(value, path, issues) {
      return typeof value === "boolean" ? value : fail(issues, path, "must be a boolean");
    },
  };
}

export function literal<const T extends string | number>(expected: T): Schema<T> {
  return {
    check(value, path, issues) {
      return value === expected ? expected : fail(issues, path, `must be ${JSON.stringify(expected)}`);
    },
  };
}

export function oneOf<const T extends readonly string[]>(values: T): Schema<T[number]> {
  const allowed = new Set<string>(values);
  return {
    check(value, path, issues) {
      if (typeof value === "string" && allowed.has(value)) return value as T[number];
      return fail(issues, path, `must be one of ${values.join(", ")}`);
    },
  };
}

const UUID_ANY_CASE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID string, normalised to lowercase canonical form (CONTRACTS §1.3). */
export function uuid(): Schema<string> {
  return {
    check(value, path, issues) {
      if (typeof value !== "string" || !UUID_ANY_CASE.test(value)) return fail(issues, path, "must be a UUID");
      return value.toLowerCase();
    },
  };
}

/** Absent or `undefined` → `undefined`. */
export function optional<T>(inner: Schema<T>): Schema<T | undefined> {
  return {
    check(value, path, issues) {
      return value === undefined ? undefined : inner.check(value, path, issues);
    },
  };
}

/** `null` → `null`. */
export function nullable<T>(inner: Schema<T>): Schema<T | null> {
  return {
    check(value, path, issues) {
      return value === null ? null : inner.check(value, path, issues);
    },
  };
}

/** Absent, `undefined` or `null` → `null`. */
export function maybe<T>(inner: Schema<T>): Schema<T | null> {
  return {
    check(value, path, issues) {
      return value === undefined || value === null ? null : inner.check(value, path, issues);
    },
  };
}

type Shape = Record<string, Schema<unknown>>;
type ObjectOf<S extends Shape> = { [K in keyof S]: Infer<S[K]> };

/** A plain object. Only keys in `shape` are kept; every field is validated. */
export function object<S extends Shape>(shape: S): Schema<ObjectOf<S>> {
  const entries = Object.entries(shape);
  return {
    check(value, path, issues) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(issues, path, "must be an object");
      const source = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      let valid = true;
      for (const [key, schema] of entries) {
        const result = schema.check(source[key], join(path, key), issues);
        if (result === INVALID) valid = false;
        else if (result !== undefined) out[key] = result;
      }
      return valid ? (out as ObjectOf<S>) : INVALID;
    },
  };
}

export function array<T>(item: Schema<T>, options: { min?: number; max: number }): Schema<T[]> {
  return {
    check(value, path, issues) {
      if (!Array.isArray(value)) return fail(issues, path, "must be an array");
      if (value.length < (options.min ?? 0) || value.length > options.max) {
        return fail(issues, path, `must contain between ${options.min ?? 0} and ${options.max} items`);
      }
      const out: T[] = [];
      let valid = true;
      value.forEach((element, index) => {
        const result = item.check(element, join(path, index), issues);
        if (result === INVALID) valid = false;
        else out.push(result);
      });
      return valid ? out : INVALID;
    },
  };
}
