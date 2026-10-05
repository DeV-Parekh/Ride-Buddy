/**
 * Phase 3 seams (PHASE2_PLAN §2.5). Phase 2 is local-first: no account, no sync. Screens never import a backend
 * directly; Phase 3 swaps these implementations in `createServices` for Supabase Auth and an HTTP sync that reads
 * `sync_state = 'PENDING'` rows and calls `submit_ride` with the stored engine JSON.
 */
export interface Session {
  userId: string;
  displayName: string | null;
}

export interface AuthService {
  readonly enabled: boolean;
  getSession(): Promise<Session | null>;
}

export interface SyncService {
  readonly enabled: boolean;
  /** Marks a saved ride for upload (no-op while sync is disabled). */
  enqueueRide(rideId: string): Promise<void>;
}

export const LocalOnlyAuth: AuthService = {
  enabled: false,
  getSession: () => Promise.resolve(null),
};

export const NoopSyncService: SyncService = {
  enabled: false,
  enqueueRide: () => Promise.resolve(),
};
