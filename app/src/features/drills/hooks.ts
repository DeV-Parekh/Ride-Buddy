import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { useServices } from '@/services/ServicesProvider';

import { createDrillService, type DrillService } from './drillService';
import { createDrillStore, type DrillStore } from './drillStore';

export const drillKeys = {
  all: ['drills'] as const,
  sessions: ['drills', 'sessions'] as const,
  session: (id: string) => ['drills', 'session', id] as const,
  pending: ['drills', 'pending'] as const,
};

export function useDrill(): { store: DrillStore; service: DrillService; invalidate: () => void; invalidateSessions: () => void } {
  const s = useServices();
  const qc = useQueryClient();
  return useMemo(() => {
    const store = createDrillStore(s.db);
    return {
      store,
      service: createDrillService({ engine: s.engine, rides: s.rideService, store }),
      invalidate: () => void qc.invalidateQueries({ queryKey: drillKeys.all }),
      invalidateSessions: () => void qc.invalidateQueries({ queryKey: drillKeys.sessions }),
    };
  }, [s, qc]);
}

export function useDrillSessions() {
  const { store } = useDrill();
  return useQuery({ queryKey: drillKeys.sessions, queryFn: () => store.list() });
}

export function useDrillSession(id: string | undefined) {
  const { store } = useDrill();
  return useQuery({ queryKey: drillKeys.session(id ?? ''), queryFn: () => store.get(id ?? ''), enabled: id !== undefined });
}
