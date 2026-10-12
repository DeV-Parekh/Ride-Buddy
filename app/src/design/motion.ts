import { useSyncExternalStore } from 'react';
import { AccessibilityInfo } from 'react-native';

/**
 * The phone's "Remove animations" setting, read once at start and kept current. Every decorative animation (reveal,
 * drums, draw-ins) checks it and shows the end state instead; the riding screen's live gauges are not decoration.
 */
let reduced = false;
const listeners = new Set<() => void>();
let started = false;

function start(): void {
  if (started) return;
  started = true;
  const set = (v: boolean) => {
    if (v === reduced) return;
    reduced = v;
    for (const l of listeners) l();
  };
  AccessibilityInfo.isReduceMotionEnabled().then(set, () => undefined);
  AccessibilityInfo.addEventListener('reduceMotionChanged', set);
}

function subscribe(l: () => void): () => void {
  start();
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useReduceMotion(): boolean {
  return useSyncExternalStore(subscribe, () => reduced, () => reduced);
}
