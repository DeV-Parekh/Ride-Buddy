import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { loadBikeGarage } from '@/services/garageService';
import { useServices } from '@/services/ServicesProvider';

import { qk } from './queryClient';
import type { Settings, SettingKey } from './settings';

/** Invalidates ride-derived queries whenever the ride service saves, re-analyses or deletes a ride. */
export function useRideChangeInvalidation(): void {
  const { rideService } = useServices();
  const qc = useQueryClient();
  useEffect(
    () =>
      rideService.onChanged((rideId) => {
        void qc.invalidateQueries({ queryKey: qk.rides });
        void qc.invalidateQueries({ queryKey: qk.stats });
        void qc.invalidateQueries({ queryKey: qk.profiles });
        void qc.invalidateQueries({ queryKey: qk.garage });
        if (rideId) void qc.invalidateQueries({ queryKey: qk.ride(rideId) });
      }),
    [rideService, qc],
  );
}

export function useSettings() {
  const { settings } = useServices();
  return useQuery({ queryKey: qk.settings, queryFn: () => settings.getAll() });
}

export type SettingUpdate = { [K in SettingKey]: { key: K; value: Settings[K] } }[SettingKey];

export function useSetSetting() {
  const { settings } = useServices();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SettingUpdate) => settings.set(input.key, input.value as never),
    onMutate: (input) => {
      qc.setQueryData<Settings>(qk.settings, (old) => (old ? { ...old, [input.key]: input.value } : old));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.settings }),
  });
}

export function useRidesInfinite(filter: { bikeId?: string | undefined; includeSelfTests?: boolean | undefined }) {
  const { rides } = useServices();
  return useInfiniteQuery({
    queryKey: [...qk.rides, 'list', filter],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => rides.listRides({ limit: 30, before: pageParam, bikeId: filter.bikeId, includeSelfTests: filter.includeSelfTests }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Every ride's thumbnail route (newest first, at most 1,000 rides) for the Atlas. Self-checks are excluded. */
export function useAtlasRoutes() {
  const { rides } = useServices();
  return useQuery({
    queryKey: [...qk.rides, 'atlas'],
    queryFn: async () => {
      const out: { id: string; polyline: string }[] = [];
      let before: string | undefined;
      for (let i = 0; i < 10; i++) {
        const page = await rides.listRides({ limit: 100, before });
        for (const r of page.items) if (r.polyline) out.push({ id: r.id, polyline: r.polyline });
        if (!page.nextCursor) break;
        before = page.nextCursor;
      }
      return out;
    },
  });
}

export function useLastRide() {
  const { rides } = useServices();
  return useQuery({ queryKey: [...qk.rides, 'last'], queryFn: async () => (await rides.listRides({ limit: 1 })).items[0] ?? null });
}

export function useRide(id: string | undefined) {
  const { rides } = useServices();
  return useQuery({ queryKey: qk.ride(id ?? ''), queryFn: () => rides.getRide(id ?? ''), enabled: id !== undefined });
}

export function useCorners(id: string | undefined) {
  const { rides } = useServices();
  return useQuery({ queryKey: qk.corners(id ?? ''), queryFn: () => rides.getCorners(id ?? ''), enabled: id !== undefined });
}

/** One corner's trace for the replay view (the only reader of `ride_corner_traces`). */
export function useCornerTrace(rideId: string | undefined, cornerIndex: number | undefined, enabled: boolean) {
  const { rides } = useServices();
  return useQuery({
    queryKey: qk.cornerTrace(rideId ?? '', cornerIndex ?? -1),
    queryFn: () => rides.getCornerTrace(rideId ?? '', cornerIndex ?? -1),
    enabled: enabled && rideId !== undefined && cornerIndex !== undefined,
  });
}

/**
 * v1.9 same road (CONTRACTS §5.6). Lazy: only when the caller enables it (flag on, the summary has rendered), never
 * on the stop path; the engine runs it on a background thread. Cached until a ride changes.
 */
export function useSameRoad(rideId: string | undefined, enabled: boolean) {
  const { rideService } = useServices();
  return useQuery({
    queryKey: qk.sameRoad(rideId ?? ''),
    queryFn: () => rideService.compareSameRoad(rideId ?? ''),
    enabled: enabled && rideId !== undefined,
  });
}

export function useRideProfile(id: string | undefined) {
  const { profiles } = useServices();
  return useQuery({ queryKey: qk.rideProfile(id ?? ''), queryFn: () => profiles.getRideProfile(id ?? ''), enabled: id !== undefined });
}

export function useRolling(scope: 'ROLLING_30D' | 'ALL_TIME') {
  const { profiles } = useServices();
  return useQuery({ queryKey: qk.rolling(scope), queryFn: () => profiles.getRolling(scope) });
}

export function useStats(range: { from?: string | undefined; to?: string | undefined; bikeId?: string | undefined }) {
  const { rides } = useServices();
  return useQuery({ queryKey: [...qk.stats, 'totals', range], queryFn: () => rides.getPersonalStats(range) });
}

export function useTrends(range: { from: string; to: string }, bucket: 'week' | 'month') {
  const { rides } = useServices();
  return useQuery({ queryKey: [...qk.stats, 'trends', range, bucket], queryFn: () => rides.getTrends(range, bucket) });
}

export function useTraitHistory(range: { from?: string | undefined; to?: string | undefined }) {
  const { profiles } = useServices();
  return useQuery({ queryKey: [...qk.profiles, 'history', range], queryFn: () => profiles.listRideProfilesDetailed(range) });
}

export function useBikes() {
  const { bikes } = useServices();
  return useQuery({ queryKey: qk.bikes, queryFn: () => bikes.list() });
}

export function useBike(id: string | null | undefined) {
  const { bikes } = useServices();
  return useQuery({ queryKey: [...qk.bikes, id ?? 'none'], queryFn: () => (id ? bikes.get(id) : Promise.resolve(null)) });
}

export function useConsents() {
  const { consents } = useServices();
  return useQuery({ queryKey: qk.consents, queryFn: () => consents.current() });
}

/** A1/A2: one bike's fuel report, calibration, odometer lower bound and due list. */
export function useBikeGarage(bikeId: string | null | undefined) {
  const { garage } = useServices();
  return useQuery({ queryKey: qk.bikeGarage(bikeId ?? 'none'), queryFn: () => loadBikeGarage(garage, bikeId ?? '', new Date()), enabled: bikeId != null });
}

export function useDocuments() {
  const { garage } = useServices();
  return useQuery({ queryKey: qk.documents, queryFn: () => garage.listDocuments() });
}

/** A9: a ride's notes, tags and photos. */
export function useJournal(rideId: string | undefined) {
  const { journal } = useServices();
  return useQuery({
    queryKey: qk.journal(rideId ?? ''),
    queryFn: async () => ({ entry: await journal.get(rideId ?? ''), photos: await journal.listPhotos(rideId ?? '') }),
    enabled: rideId !== undefined,
  });
}

export function useFlag(key: Parameters<ReturnType<typeof useServices>['flags']['isOn']>[0]): boolean {
  return useServices().flags.isOn(key);
}
