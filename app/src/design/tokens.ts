/**
 * Design tokens (PHASE2_PLAN §3.2, redesigned in docs/design rounds 2–5).
 *
 * App themes the rider picks in Settings → Theme (design round 5, docs/design/prototype-round5.html). Every theme is a
 * full token set, so every screen recolours. Meaning stays fixed across themes: `accent` = you / now, `danger` =
 * safety only (it moves to yellow in Redline, whose accent is red), `ok` = good state.
 */
export const THEME_IDS = ['ignition', 'redline', 'nitro', 'monsoon', 'ladakh'] as const;
export type ThemeId = (typeof THEME_IDS)[number];
export const DEFAULT_THEME: ThemeId = 'ignition';

export function isThemeId(v: unknown): v is ThemeId {
  return typeof v === 'string' && (THEME_IDS as readonly string[]).includes(v);
}

export const THEME_INFO: Record<ThemeId, { name: string; tagline: string }> = {
  ignition: { name: 'Ignition', tagline: 'Graphite and burnt orange. Warm and punchy.' },
  redline: { name: 'Redline', tagline: 'Black and racing red. Pure track mode.' },
  nitro: { name: 'Nitro', tagline: 'Midnight and electric blue. Made for night rides.' },
  monsoon: { name: 'Monsoon', tagline: 'Deep green and jade. Ghats in the rain.' },
  ladakh: { name: 'Ladakh Day', tagline: 'Light and high contrast. Readable in midday sun.' },
};

/**
 * Colour schemes. The five app themes plus two sunlight schemes used on the live screen only: `sunDark` is pure
 * black/white high contrast, `sunLight` is positive polarity (dark on white), which research note D-C suggests reads
 * better in direct sun. The founder A/B tests both.
 */
export type SchemeName = ThemeId | 'sunDark' | 'sunLight';

export interface Palette {
  bg: string;
  surface1: string;
  surface2: string;
  border: string;
  text: string;
  text2: string;
  text3: string;
  accent: string;
  /** Second accent for fills and gradients (hold-to-start fill, highlights). Never used for text. */
  accent2: string;
  onAccent: string;
  /** Soft accent glow (rgba) behind hero elements. Decoration only. */
  glow: string;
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

const darkCommon = { leanLeft: '#5CC8FF', leanRight: '#B59CFF', warn: '#FFD84D', statusBar: 'light', cardBorderWidth: 1 } as const;

export const palettes: Record<SchemeName, Palette> = {
  ignition: {
    ...darkCommon,
    bg: '#0F0F11',
    surface1: '#17171A',
    surface2: '#202024',
    border: '#2E2E34',
    text: '#F4F3F0',
    text2: '#BDBBB6',
    text3: '#9A9893',
    accent: '#FF7A1A',
    accent2: '#FFC04D',
    onAccent: '#160A00',
    glow: 'rgba(255,122,26,0.35)',
    ok: '#4FD18B',
    danger: '#FF5C66',
    onDanger: '#160A00',
    dangerSoft: '#3A1A1C',
  },
  redline: {
    ...darkCommon,
    bg: '#0C0B0C',
    surface1: '#161415',
    surface2: '#1F1C1D',
    border: '#2F2A2C',
    text: '#F6F3F2',
    text2: '#C0B9B7',
    text3: '#9C9492',
    accent: '#FF3B50',
    accent2: '#FF8A5C',
    onAccent: '#170204',
    glow: 'rgba(255,46,68,0.38)',
    ok: '#4FD18B',
    // Accent is red here, so safety moves to yellow to stay unmistakable.
    danger: '#FFD23F',
    onDanger: '#170204',
    dangerSoft: '#3A3010',
    warn: '#FFB15C',
  },
  nitro: {
    ...darkCommon,
    bg: '#070B16',
    surface1: '#0D1426',
    surface2: '#141D33',
    border: '#24304F',
    text: '#EEF3FF',
    text2: '#B0BFE0',
    text3: '#8C9CC2',
    accent: '#3D93FF',
    accent2: '#22E3FF',
    onAccent: '#020A1A',
    glow: 'rgba(47,139,255,0.42)',
    leanLeft: '#22E3FF',
    leanRight: '#C3A6FF',
    ok: '#3FE0A0',
    danger: '#FF5C6A',
    onDanger: '#020A1A',
    dangerSoft: '#3A1520',
  },
  monsoon: {
    ...darkCommon,
    bg: '#0A100F',
    surface1: '#111A18',
    surface2: '#172321',
    border: '#263633',
    text: '#EEF5F2',
    text2: '#AFC4BE',
    text3: '#8AA39C',
    accent: '#19D3A2',
    accent2: '#C8F169',
    onAccent: '#01140E',
    glow: 'rgba(25,211,162,0.36)',
    ok: '#C8F169',
    danger: '#FF5C68',
    onDanger: '#01140E',
    dangerSoft: '#3A1A1C',
  },
  ladakh: {
    bg: '#F1EFE9',
    surface1: '#F9F8F4',
    surface2: '#E6E3DB',
    border: '#C4BFB2',
    text: '#121316',
    text2: '#3A3B40',
    text3: '#58564F',
    accent: '#1D57C4',
    accent2: '#0F9BD8',
    onAccent: '#FFFFFF',
    glow: 'rgba(31,95,214,0.25)',
    leanLeft: '#00527F',
    leanRight: '#55289E',
    ok: '#1A6E43',
    warn: '#6B5000',
    danger: '#B81D28',
    onDanger: '#FFFFFF',
    dangerSoft: '#FBE3E4',
    statusBar: 'dark',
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
    accent2: '#FFFFFF',
    onAccent: '#000000',
    glow: 'rgba(0,0,0,0)',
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
    accent2: '#000000',
    onAccent: '#FFFFFF',
    glow: 'rgba(0,0,0,0)',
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
  /** Michroma uppercase label. Its caps are as tall as 12 sp lowercase, so 11 sp reads like the caption size. */
  tag: 11,
} as const;
export type TypeVariant = keyof typeof typeScale;

/**
 * Mechanical type pairing (design round 2): Titillium Web for numbers and text, Michroma for small uppercase labels.
 * Both are embedded at build time by the expo-font plugin (app.config.ts), SIL OFL (assets/fonts/OFL.txt).
 * Titillium Web's digits all share one advance width (tabular by default), so changing values never move the layout;
 * Michroma's digits do not, so Michroma is for words only, never numbers.
 */
export const fonts = { body: 'TitilliumWeb', label: 'Michroma' } as const;
export const fontFamily = fonts.body;

/** 4-pt spacing grid. */
export const space = { xxs: 4, xs: 8, sm: 12, md: 16, lg: 24, xl: 32, xxl: 48, xxxl: 64 } as const;
/** Tight, machined corners (design round 5); `pill` stays for round markers only. */
export const radius = { sm: 4, md: 6, lg: 10, pill: 999 } as const;

/** Racing-livery slant for primary actions, chips and indicators (deg). Content is counter-skewed so text stays upright. */
export const slant = -10;

/** Touch targets (dp): ≥ 48 everywhere, ≥ 64 on the live screen and for Start. */
export const touch = { min: 48, ride: 64, start: 72 } as const;

/** Hold durations for hold-to-act controls (ms). Research note §7: Start 0.6 s, Pause 0.8 s, Stop 1.5 s. */
export const holdMs = { start: 600, pause: 800, stop: 1500, destructive: 1200 } as const;
