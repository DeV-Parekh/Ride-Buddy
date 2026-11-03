import { QueryClientProvider } from '@tanstack/react-query';
import { act } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { migrate } from '@/data/migrations';
import { createQueryClient } from '@/data/queryClient';
import { ThemeProvider } from '@/design/theme';
import { useLiveStore } from '@/engine/liveStore';
import { createServices, type Services } from '@/services';
import type { Notifier } from '@/services/garageService';
import type { PhotoStore } from '@/services/photoStore';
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
  const services = createServices({ db, engine: () => engine, appVersion: '0.2.0-test', notifier: fakeNotifier(), photos: fakePhotoStore() });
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
        <ThemeProvider scheme="ignition">
          <ServicesProvider services={services}>
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
          </ServicesProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    );
  }
  return { services, engine, db, Wrapper };
}

/** Records what would be scheduled; reports notifications as allowed. */
export function fakeNotifier(): Notifier & { plans: unknown[][]; shown: string[] } {
  const n = {
    plans: [] as unknown[][],
    shown: [] as string[],
    sync: (p: readonly unknown[]) => {
      n.plans.push([...p]);
      return Promise.resolve();
    },
    showNow: (title: string) => {
      n.shown.push(title);
      return Promise.resolve();
    },
    permission: () => Promise.resolve('granted' as const),
    request: () => Promise.resolve('granted' as const),
  };
  return n;
}

/** In-memory photo store (no file system, no picker). */
export function fakePhotoStore(): PhotoStore {
  return {
    pick: () => Promise.resolve({ uri: 'file:///picked.jpg', width: 400, height: 300, exif: null }),
    keep: (_r, id) => Promise.resolve(`${id}.jpg`),
    uriOf: (r, f) => `file:///journal/${r}/${f}`,
    remove: () => undefined,
    removeRide: () => undefined,
    purgeOrphans: () => 0,
  };
}

/** All text in the rendered tree (for "no rankings / no speed" assertions). */
export function collectText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (typeof node === 'object' && 'children' in node) return collectText(node.children);
  return '';
}

/** Retries an async assertion while advancing Jest's fake timers (renderRouter enables them). */
export async function eventually(assertion: () => Promise<void> | void, tries = 50): Promise<void> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      await assertion();
      return;
    } catch (e) {
      last = e;
      await act(async () => {
        jest.advanceTimersByTime(20);
        await Promise.resolve();
      });
    }
  }
  throw last;
}
