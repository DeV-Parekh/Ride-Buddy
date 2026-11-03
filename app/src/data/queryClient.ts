import { QueryClient } from '@tanstack/react-query';

/**
 * Local-first defaults (research §3.1, P6): SQLite is the source of truth, so queries never wait for a network
 * (`networkMode: 'always'`), never go stale on their own and are refreshed by explicit invalidation after writes.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { networkMode: 'always', staleTime: Infinity, gcTime: 10 * 60 * 1000, retry: 0, refetchOnWindowFocus: false, refetchOnReconnect: false },
      mutations: { networkMode: 'always', retry: 0 },
    },
  });
}

export const qk = {
  rides: ['rides'] as const,
  ride: (id: string) => ['ride', id] as const,
  corners: (id: string) => ['ride', id, 'corners'] as const,
  /** Under `ride/<id>`: a re-analysis of that ride invalidates its traces. */
  cornerTrace: (id: string, cornerIndex: number) => ['ride', id, 'trace', cornerIndex] as const,
  /** Under `rides`: any saved, re-analysed or deleted ride may change which earlier runs match. */
  sameRoad: (id: string) => ['rides', 'sameRoad', id] as const,
  rideProfile: (id: string) => ['profiles', 'ride', id] as const,
  rolling: (scope: string) => ['profiles', 'rolling', scope] as const,
  profiles: ['profiles'] as const,
  stats: ['stats'] as const,
  bikes: ['bikes'] as const,
  settings: ['settings'] as const,
  consents: ['consents'] as const,
  flags: ['flags'] as const,
  engine: ['engine'] as const,
  garage: ['garage'] as const,
  bikeGarage: (bikeId: string) => ['garage', 'bike', bikeId] as const,
  documents: ['garage', 'documents'] as const,
  journal: (rideId: string) => ['journal', rideId] as const,
};
