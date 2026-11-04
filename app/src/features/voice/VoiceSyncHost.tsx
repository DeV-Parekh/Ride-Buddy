import { useQuery } from '@tanstack/react-query';

import { useSettings } from '@/data/hooks';
import { useServices } from '@/services/ServicesProvider';

import { syncVoiceSettings } from './voicePrefs';

/** Query key under `flags`: a flag change (Settings → Feature flags invalidates `['flags']`) re-pushes the settings. */
export const VOICE_SYNC_KEY = ['flags', 'voiceSync'] as const;

/**
 * Mounted once beside the engine bridge (A6): keeps the engine's break/voice settings equal to the rider's choices and
 * the `break_reminder` / `voice_prompts` flags — at start, after a flag change and after a units change. A failure is
 * harmless: the engine's defaults are the break reminder on (2 h, notification) and voice off.
 */
export function VoiceSyncHost({ enabled }: { enabled: boolean }) {
  const s = useServices();
  const units = useSettings().data?.units ?? 'metric';
  useQuery({
    queryKey: [...VOICE_SYNC_KEY, units],
    queryFn: () => syncVoiceSettings({ db: s.db, flags: s.flags, engine: s.engine, units }),
    enabled,
  });
  return null;
}
