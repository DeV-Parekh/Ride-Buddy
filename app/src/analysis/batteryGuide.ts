import type { PowerSettingsTarget, RomFamily } from '@/engine/types';

/**
 * ROM-specific battery guide (PHASE2_PLAN §2.7). Steps whose state the app cannot read are confirmed manually
 * ("I've done this"). OEM screens are community-sourced and unverified on current ROM builds, so every button goes
 * through `openPowerSettings`, which falls back to the app-details page.
 */
export interface GuideStep {
  id: string;
  title: string;
  body: string;
  target: PowerSettingsTarget | null;
  /** `auto` = verified from PowerStatus; `manual` = the rider ticks it. */
  check: 'auto-optimisation' | 'auto-restricted' | 'manual';
}

const IGNORE_OPT: GuideStep = {
  id: 'ignore_optimisation',
  title: 'Allow Ride Buddy to ignore battery optimisation',
  body: 'Android asks once. Choose "Allow" so long recordings are not cut off.',
  target: 'REQUEST_IGNORE_OPTIMIZATIONS',
  check: 'auto-optimisation',
};

const NOT_RESTRICTED: GuideStep = {
  id: 'not_restricted',
  title: 'Battery usage must not be "Restricted"',
  body: 'In App info → Battery, choose "Unrestricted" (or "No restrictions"). "Restricted" stops recordings.',
  target: 'APP_DETAILS',
  check: 'auto-restricted',
};

const GUIDES: Record<RomFamily, { name: string; steps: GuideStep[] }> = {
  HYPEROS: {
    name: 'Xiaomi / Redmi / POCO (HyperOS)',
    steps: [
      { id: 'autostart', title: 'Turn Autostart on', body: 'Security → Permissions → Autostart → Ride Buddy: on.', target: 'OEM_AUTOSTART', check: 'manual' },
      {
        id: 'battery_saver',
        title: 'Battery saver: "No restrictions"',
        body: 'App info → Battery saver → choose "No restrictions".',
        target: 'OEM_BATTERY',
        check: 'manual',
      },
      IGNORE_OPT,
      NOT_RESTRICTED,
      {
        id: 'lock_recents',
        title: 'Lock Ride Buddy in Recents',
        body: 'Open Recents, long-press (or swipe down on) the Ride Buddy card and tap the padlock, so "clear all" never closes it.',
        target: null,
        check: 'manual',
      },
    ],
  },
  MIUI: { name: 'Xiaomi (MIUI)', steps: [] },
  ONEUI: {
    name: 'Samsung (One UI)',
    steps: [
      { id: 'unrestricted', title: 'Battery: "Unrestricted"', body: 'App info → Battery → Unrestricted.', target: 'APP_DETAILS', check: 'manual' },
      {
        id: 'never_sleeping',
        title: 'Add to "Never sleeping apps"',
        body: 'Battery → Background usage limits → remove Ride Buddy from Sleeping / Deep sleeping apps and add it to Never sleeping apps.',
        target: 'OEM_BATTERY',
        check: 'manual',
      },
      IGNORE_OPT,
      NOT_RESTRICTED,
    ],
  },
  COLOROS: {
    name: 'Oppo / Realme / OnePlus (ColorOS)',
    steps: [
      { id: 'auto_launch', title: 'Allow Auto launch', body: 'Settings → Apps → Auto launch → Ride Buddy: on.', target: 'OEM_AUTOSTART', check: 'manual' },
      {
        id: 'background',
        title: 'Allow background activity',
        body: 'App info → Battery usage → allow background activity and choose "Don’t optimise".',
        target: 'APP_DETAILS',
        check: 'manual',
      },
      IGNORE_OPT,
      NOT_RESTRICTED,
    ],
  },
  FUNTOUCH: {
    name: 'Vivo / iQOO (Funtouch / OriginOS)',
    steps: [
      {
        id: 'high_bg_power',
        title: 'Allow high background power use',
        body: 'Battery → Background power consumption management → Ride Buddy: allow.',
        target: 'OEM_BATTERY',
        check: 'manual',
      },
      { id: 'autostart', title: 'Turn Autostart on', body: 'i Manager → App manager → Autostart → Ride Buddy: on.', target: 'OEM_AUTOSTART', check: 'manual' },
      IGNORE_OPT,
      NOT_RESTRICTED,
    ],
  },
  OTHER: {
    name: 'Android',
    steps: [IGNORE_OPT, NOT_RESTRICTED],
  },
};
GUIDES.MIUI = { name: 'Xiaomi / Redmi / POCO (MIUI)', steps: GUIDES.HYPEROS.steps };

export function guideFor(family: RomFamily | null | undefined): { name: string; steps: GuideStep[] } {
  return GUIDES[family ?? 'OTHER'];
}

export function stepDone(
  step: GuideStep,
  power: { ignoringBatteryOptimizations: boolean; backgroundRestricted: boolean } | null,
  manual: Record<string, boolean>,
): boolean {
  if (step.check === 'auto-optimisation') return power?.ignoringBatteryOptimizations === true;
  if (step.check === 'auto-restricted') return power !== null && !power.backgroundRestricted;
  return manual[step.id] === true;
}

/** Re-surface the guide after an interrupted ride, a failed self-check, or a ROM update (research §8.2). */
export function shouldResurfaceGuide(input: {
  guideCompletedAt: string | null;
  guideRomVersion: string | null;
  currentRomVersion: string | null;
  lastSelfTestPassed: boolean | null;
  lastRideServiceRestarts: number | null;
}): boolean {
  if (input.guideCompletedAt === null) return true;
  if (input.lastSelfTestPassed === false) return true;
  if ((input.lastRideServiceRestarts ?? 0) > 0) return true;
  return input.currentRomVersion !== null && input.guideRomVersion !== null && input.currentRomVersion !== input.guideRomVersion;
}
