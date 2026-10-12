import type { Db } from '@/data/db';
import { createFeatureFlagService, type FeatureFlagService } from '@/data/flags';
import { createBikeRepository, type BikeRepository } from '@/data/repositories/bikeRepository';
import { createConsentRepository, type ConsentRepository } from '@/data/repositories/consentRepository';
import { createMetaRepository, type MetaRepository } from '@/data/repositories/metaRepository';
import { createRideRepository, type RideRepository } from '@/data/repositories/rideRepository';
import { createStyleProfileRepository, type StyleProfileRepository } from '@/data/repositories/styleProfileRepository';
import { createSettingsRepository, type SettingsRepository } from '@/data/settings';
import { createEngineBridge, type EngineBridge } from '@/engine/bridge';
import { useLiveStore } from '@/engine/liveStore';
import type { RideEngineApi } from '@/engine/types';

import { createRideService, type RideService } from './rideService';
import { LocalOnlyAuth, NoopSyncService, type AuthService, type SyncService } from './seams';

/** Everything the screens use, built once at startup. The single composition root (PHASE2_PLAN §2.5). */
export interface Services {
  db: Db;
  engine: () => RideEngineApi;
  rides: RideRepository;
  profiles: StyleProfileRepository;
  bikes: BikeRepository;
  consents: ConsentRepository;
  settings: SettingsRepository;
  meta: MetaRepository;
  flags: FeatureFlagService;
  rideService: RideService;
  bridge: EngineBridge;
  auth: AuthService;
  sync: SyncService;
  appVersion: string;
}

export function createServices(input: { db: Db; engine: () => RideEngineApi; appVersion: string }): Services {
  const { db, engine, appVersion } = input;
  const meta = createMetaRepository(db);
  const rides = createRideRepository(db);
  const profiles = createStyleProfileRepository(db);
  const settings = createSettingsRepository(db);
  const flags = createFeatureFlagService(db);
  const sync = NoopSyncService;
  const bikes = createBikeRepository(db);
  const rideService = createRideService({ engine, rides, profiles, meta, settings, flags, sync, bikes });
  const bridge = createEngineBridge({ engine, rides: rideService, store: () => useLiveStore.getState() });
  return {
    db,
    engine,
    rides,
    profiles,
    bikes,
    consents: createConsentRepository(db, { appVersion, installId: () => meta.installId() }),
    settings,
    meta,
    flags,
    rideService,
    bridge,
    auth: LocalOnlyAuth,
    sync,
    appVersion,
  };
}
