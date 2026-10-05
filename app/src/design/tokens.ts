/**
 * Design tokens (PHASE2_PLAN §3.2). Dark is the default for every screen. The two sunlight schemes are used on the
 * live screen only: `sunDark` is the plan's pure black/white high-contrast set, `sunLight` is positive polarity
 * (dark on white), which the research note (D-C) suggests reads better in direct sun. The founder A/B tests both.
 */
export type SchemeName = 'dark' | 'sunDark' | 'sunLight';

export interface Palette {
  bg: string;
  surface1: string;
  surface2: string;
  border: string;
  text: string;
  text2: string;
  text3: string;
  accent: string;
  onAccent: string;
  leanLeft: string;
  leanRight: string;
  ok: string;
  warn: string;
  danger: string;
  onDanger: string;
  /** Background of the braking tint on the g-ball and of danger chips. */
  dangerSoft: string;
  /** Statusbar content colour. */
  statusBar: 'light' | 'dark';
  /** Border width used for cards (sunlight schemes draw stronger borders). */
  cardBorderWidth: number;
}

export const palettes: Record<SchemeName, Palette> = {
  dark: {
    bg: '#0A0C0F',
    surface1: '#14181E',
    surface2: '#1D232B',
    border: '#2A323C',
    text: '#F4F6F8',
    text2: '#AEB6C1',
    text3: '#8B95A3',
    accent: '#FFB23F',
    onAccent: '#0A0C0F',
    leanLeft: '#5CC8FF',
    leanRight: '#B59CFF',
    ok: '#3DD68C',
    warn: '#FFD84D',
    danger: '#FF6B6B',
    onDanger: '#0A0C0F',
    dangerSoft: '#3A1A1C',
    statusBar: 'light',
    cardBorderWidth: 1,
  },
  sunDark: {
    bg: '#000000',
    surface1: '#000000',
    surface2: '#111111',
    border: '#FFFFFF',
    text: '#FFFFFF',
    text2: '#FFFFFF',
    text3: '#D0D0D0',
    accent: '#FFD166',
    onAccent: '#000000',
    leanLeft: '#7FD6FF',
    leanRight: '#CDBBFF',
    ok: '#3DD68C',
    warn: '#FFD84D',
    danger: '#FF6B6B',
    onDanger: '#000000',
    dangerSoft: '#3A1A1C',
    statusBar: 'light',
    cardBorderWidth: 2,
  },
  sunLight: {
    bg: '#FFFFFF',
    surface1: '#FFFFFF',
    surface2: '#F0F0F0',
    border: '#000000',
    text: '#000000',
    text2: '#1A1A1A',
    text3: '#3D3D3D',
    accent: '#7A4100',
    onAccent: '#FFFFFF',
    leanLeft: '#00527F',
    leanRight: '#55289E',
    ok: '#00663A',
    warn: '#6B5000',
    danger: '#A3001B',
    onDanger: '#FFFFFF',
    dangerSoft: '#FFE3E6',
    statusBar: 'dark',
    cardBorderWidth: 2,
  },
};

/** Type scale in sp (PHASE2_PLAN §3.2). `caption` is the minimum and is never used on the live screen. */
export const typeScale = {
  liveHero: 112,
  liveLarge: 64,
  liveMedium: 40,
  display: 34,
  title: 24,
  headline: 20,
  body: 16,
  label: 14,
  caption: 12,
} as const;
export type TypeVariant = keyof typeof typeScale;

export const fontFamily = 'Inter';

/** 4-pt spacing grid. */
export const space = { xxs: 4, xs: 8, sm: 12, md: 16, lg: 24, xl: 32, xxl: 48, xxxl: 64 } as const;
export const radius = { sm: 8, md: 14, lg: 22, pill: 999 } as const;

/** Touch targets (dp): ≥ 48 everywhere, ≥ 64 on the live screen and for Start. */
export const touch = { min: 48, ride: 64, start: 72 } as const;

/** Hold durations for hold-to-act controls (ms). Research note §7: Start 0.6 s, Pause 0.8 s, Stop 1.5 s. */
export const holdMs = { start: 600, pause: 800, stop: 1500, destructive: 1200 } as const;
