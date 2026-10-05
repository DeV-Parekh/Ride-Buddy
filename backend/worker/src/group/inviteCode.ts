/** Invite codes: 6 characters from an alphabet without look-alikes (CONTRACTS §8). */
export const INVITE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const INVITE_LENGTH = 6;

/** Uniform random code; rejection sampling avoids the modulo bias of 256 % 31 ≠ 0. */
export function generateInviteCode(): string {
  const n = INVITE_ALPHABET.length;
  const limit = 256 - (256 % n);
  let code = "";
  const buffer = new Uint8Array(16);
  while (code.length < INVITE_LENGTH) {
    crypto.getRandomValues(buffer);
    for (const byte of buffer) {
      if (byte < limit && code.length < INVITE_LENGTH) code += INVITE_ALPHABET[byte % n];
    }
  }
  return code;
}

/** Case-insensitive input → canonical code, or null when it cannot be a valid code. */
export function normalizeInviteCode(input: string): string | null {
  const code = input.trim().toUpperCase();
  if (code.length !== INVITE_LENGTH) return null;
  for (const ch of code) if (!INVITE_ALPHABET.includes(ch)) return null;
  return code;
}
