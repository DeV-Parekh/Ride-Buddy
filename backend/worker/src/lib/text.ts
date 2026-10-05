// C0/C1 control characters and Unicode bidi overrides/isolates (used for display spoofing).
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

/**
 * Normalises user-supplied free text: replaces control and bidi-override characters with a
 * space, collapses runs of whitespace, trims, and truncates to `maxCodePoints` Unicode code
 * points (never splitting a surrogate pair).
 */
export function cleanText(value: string, maxCodePoints: number): string {
  const cleaned = value.replace(UNSAFE_CHARS, " ").replace(/\s+/g, " ").trim();
  const codePoints = Array.from(cleaned);
  return codePoints.length <= maxCodePoints ? cleaned : codePoints.slice(0, maxCodePoints).join("").trimEnd();
}

const encoder = new TextEncoder();

/** UTF-8 byte length of a string. */
export function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

/** True when `value` is longer than `maxBytes` in UTF-8, computed without encoding when possible. */
export function exceedsUtf8Bytes(value: string, maxBytes: number): boolean {
  // Every UTF-16 code unit encodes to 1..3 UTF-8 bytes, which bounds the answer cheaply.
  if (value.length > maxBytes) return true;
  if (value.length * 3 <= maxBytes) return false;
  return encoder.encode(value).length > maxBytes;
}
