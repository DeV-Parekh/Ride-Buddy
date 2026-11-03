import * as Sentry from '@sentry/react-native';

import { isCrashReportingStarted } from './sentry';

/** Sends a caught error to crash reporting when the rider allowed it (no-op otherwise). Never throws. */
export function reportError(e: unknown): void {
  try {
    if (isCrashReportingStarted()) Sentry.captureException(e);
  } catch {
    // reporting must never break the screen that reports
  }
}
