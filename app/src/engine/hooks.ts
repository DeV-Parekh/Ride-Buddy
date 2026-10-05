import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { qk } from '@/data/queryClient';
import { useServices } from '@/services/ServicesProvider';

/** Engine-backed reads. Permission and power state change in system settings, so they refresh when the app returns. */
export function useRefetchEngineOnForeground(): void {
  const qc = useQueryClient();
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void qc.invalidateQueries({ queryKey: qk.engine });
    });
    return () => sub.remove();
  }, [qc]);
}

export function useCapabilities() {
  const { engine } = useServices();
  return useQuery({ queryKey: [...qk.engine, 'capabilities'], queryFn: () => engine().getCapabilities() });
}

export function usePermissions() {
  const { engine } = useServices();
  useRefetchEngineOnForeground();
  return useQuery({ queryKey: [...qk.engine, 'permissions'], queryFn: () => engine().checkPermissions(), staleTime: 0 });
}

export function usePowerStatus() {
  const { engine } = useServices();
  useRefetchEngineOnForeground();
  return useQuery({ queryKey: [...qk.engine, 'power'], queryFn: () => engine().getPowerStatus(), staleTime: 0 });
}

export function useStorageUsage() {
  const { engine } = useServices();
  return useQuery({ queryKey: [...qk.engine, 'storage'], queryFn: () => engine().getStorageUsage(), staleTime: 0 });
}

export function useInvalidateEngine(): () => void {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: qk.engine });
}
