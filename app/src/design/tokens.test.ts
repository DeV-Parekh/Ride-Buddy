import { contrastRatio } from './contrast';
import { isThemeId, palettes, THEME_IDS, THEME_INFO, type Palette } from './tokens';

const FOREGROUNDS: (keyof Palette)[] = ['text', 'text2', 'text3', 'accent', 'leanLeft', 'leanRight', 'ok', 'warn', 'danger'];
const BACKGROUNDS: (keyof Palette)[] = ['bg', 'surface1', 'surface2'];

describe('design tokens', () => {
  it.each(Object.keys(palettes))('every text colour of %s meets WCAG AA (4.5:1) on every surface', (name) => {
    const p = palettes[name as keyof typeof palettes];
    for (const fg of FOREGROUNDS) {
      for (const bg of BACKGROUNDS) {
        const ratio = contrastRatio(p[fg] as string, p[bg] as string);
        if (ratio < 4.5) throw new Error(`${name}: ${fg} on ${bg} = ${ratio.toFixed(2)}`);
      }
    }
    expect(contrastRatio(p.onAccent, p.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(p.onDanger, p.danger)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(THEME_IDS)('body text in the %s theme reaches AAA (7:1)', (id) => {
    const p = palettes[id];
    expect(contrastRatio(p.text, p.surface2)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(p.text2, p.surface2)).toBeGreaterThanOrEqual(7);
  });

  it.each(THEME_IDS)('in the %s theme danger stays distinguishable from the accent', (id) => {
    const p = palettes[id];
    expect(p.danger.toLowerCase()).not.toBe(p.accent.toLowerCase());
    expect(contrastRatio(p.onAccent, p.accent2)).toBeGreaterThanOrEqual(3);
  });

  it('theme ids are validated', () => {
    expect(isThemeId('nitro')).toBe(true);
    expect(isThemeId('dark')).toBe(false);
    expect(isThemeId(3)).toBe(false);
    for (const id of THEME_IDS) expect(THEME_INFO[id].name.length).toBeGreaterThan(0);
  });

  it('the sunlight schemes keep hero colours at ≥ 7:1 against the background', () => {
    for (const p of [palettes.sunDark, palettes.sunLight]) {
      for (const fg of ['text', 'accent', 'leanLeft', 'leanRight'] as const) {
        expect(contrastRatio(p[fg], p.bg)).toBeGreaterThanOrEqual(7);
      }
    }
  });
});
