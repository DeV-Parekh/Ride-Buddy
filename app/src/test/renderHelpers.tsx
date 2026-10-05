import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { migrate } from '@/data/migrations';
import { createQueryClient } from '@/data/queryClient';
import { ThemeProvider } from '@/design/theme';
import { useLiveStore } from '@/engine/liveStore';
import { createServices, type Services } from '@/services';
import { ServicesProvider } from '@/services/ServicesProvider';

import { createTestDb } from './betterSqliteDb';
import { FakeRideEngine } from './fakeRideEngine';

const METRICS = { frame: { x: 0, y: 0, width: 393, height: 873 }, insets: { top: 24, left: 0, right: 0, bottom: 16 } };

export interface TestApp {
  services: Services;
  engine: FakeRideEngine;
  db: ReturnType<typeof createTestDb>;
  Wrapper: (p: { children: ReactNode }) => ReactNode;
}

/** Real SQLite (better-sqlite3) + fake engine + the app's providers, for screen tests. */
export async function createTestApp(opts: { onboarded?: boolean } = {}): Promise<TestApp> {
  const db = createTestDb();
  await migrate(db);
  const engine = new FakeRideEngine();
  const services = createServices({ db, engine: () => engine, appVersion: '0.2.0-test' });
  await services.flags.load(false);
  if (opts.onboarded !== false) {
    await services.settings.set('onboardingCompletedVersion', 1);
    await services.consents.record('ride_recording', true, { version: 'test', sha256: 'x' });
  }
  useLiveStore.getState().reset();
  const queryClient = createQueryClient();
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <SafeAreaProvider initialMetrics={METRICS}>
        <ThemeProvider scheme="dark">
          <ServicesProvider services={services}>
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
          </ServicesProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    );
  }
  return { services, engine, db, Wrapper };
}
