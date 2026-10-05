/**
 * Push notification text (English; the app localises from the data payload when it renders
 * notifications itself). No speed values, no coordinates.
 */
import type { StopReason } from "./types";

const STOP_REASON_TEXT: Record<StopReason, string> = {
  FUEL: "fuel stop",
  BREAK: "needs a break",
  MECHANICAL: "mechanical issue",
  REGROUP: "regroup",
  EMERGENCY: "emergency",
  OTHER: "stop requested",
};

export function stopRequestText(name: string, reason: StopReason, note: string | undefined): { title: string; body: string } {
  const body = note ? `${name}: ${STOP_REASON_TEXT[reason]} — ${note}` : `${name}: ${STOP_REASON_TEXT[reason]}`;
  return { title: "Stop requested", body };
}

export function sosText(name: string, kind: string): { title: string; body: string } {
  return {
    title: `SOS: ${name} needs help`,
    body: kind === "CRASH_DETECTED" ? "A crash was detected and not cancelled. Open the map." : "Manual SOS. Open the map.",
  };
}

export function driftText(name: string, isSubject: boolean, distanceM: number, componentSize: number): { title: string; body: string } {
  const km = (distanceM / 1000).toFixed(1);
  if (isSubject) return { title: "You are separated from the group", body: `The group is about ${km} km away.` };
  if (componentSize > 1) {
    return { title: `${componentSize} riders separated`, body: `${name} and others are about ${km} km from the group.` };
  }
  return { title: `${name} is separated`, body: `About ${km} km from the group.` };
}

export function rideEndedText(rideName: string): { title: string; body: string } {
  return { title: "Group ride ended", body: rideName };
}
