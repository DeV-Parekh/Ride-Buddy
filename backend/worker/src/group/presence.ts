/**
 * Presence (CONTRACTS §7.5 "Presence"). A member's last-heard time is the later of the last
 * frame the Durable Object processed and the last auto-answered "ping": the runtime answers
 * "ping" without calling webSocketMessage, so only getWebSocketAutoResponseTimestamp sees it.
 */
export type LivePresence = "ONLINE" | "STALE" | "OFFLINE";

export function lastHeardMs(lastFrameMs: number, autoResponseAt: Date | null): number {
  const autoMs = autoResponseAt ? autoResponseAt.getTime() : 0;
  return Math.max(lastFrameMs, autoMs);
}

export function classifyPresence(nowMs: number, heardMs: number, staleAfterS: number, offlineAfterS: number): LivePresence {
  const silentMs = nowMs - heardMs;
  if (silentMs >= offlineAfterS * 1000) return "OFFLINE";
  if (silentMs >= staleAfterS * 1000) return "STALE";
  return "ONLINE";
}
