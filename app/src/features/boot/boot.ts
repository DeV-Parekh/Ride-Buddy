import * as Application from 'expo-application';
import Constants from 'expo-constants';

import { openExpoDb } from '@/data/expoDb';
import { migrate } from '@/data/migrations';
import { getRideEngine } from '@/engine/engine';
import { setHapticsEnabled } from '@/design/haptics';
import { createServices, type Services } from '@/services';
import { startCrashReporting } from '@/services/sentry';

export function appVersion(): string {
  return Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? '0.0.0';
}

/** Opens and migrates SQLite, builds the services and applies settings that live outside React. */
export async function boot(): Promise<Services> {
  const db = await openExpoDb();
  await migrate(db);
  const services = createServices({ db, engine: getRideEngine, appVersion: appVersion() });
  await services.meta.installId();
  const all = await services.settings.getAll();
  await services.flags.load(all.developerMode);
  setHapticsEnabled(all.haptics);
  const consents = await services.consents.current();
  startCrashReporting({ consent: consents.crash_reporting?.granted === true, flagOn: services.flags.isOn('sentry'), release: appVersion() });
  // The engine's raw-retention cap follows the setting; a missing engine (non-Android) is fine.
  services.engine().setRawRetention(all.rawRetentionMaxBytes).catch(() => undefined);
  services
    .engine()
    .setFeatureFlags({ obd_bike_health: services.flags.isOn('obd_bike_health'), crash_detection: services.flags.isOn('crash_detection') })
    .catch(() => undefined);
  return services;
}
