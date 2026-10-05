import * as Crypto from 'expo-crypto';

/** Lowercase UUIDv4 (CONTRACTS §1.3) for locally created rows (bikes, consents, profiles, installId). */
export function newId(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  const id = typeof g.crypto?.randomUUID === 'function' ? g.crypto.randomUUID() : Crypto.randomUUID();
  return id.toLowerCase();
}
