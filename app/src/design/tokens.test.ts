import { contrastRatio } from './contrast';
import { palettes, type Palette } from './tokens';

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

  it('body text in the default dark scheme reaches AAA (7:1)', () => {
    expect(contrastRatio(palettes.dark.text, palettes.dark.surface2)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(palettes.dark.text2, palettes.dark.surface2)).toBeGreaterThanOrEqual(7);
  });

  it('the sunlight schemes keep hero colours at ≥ 7:1 against the background', () => {
    for (const p of [palettes.sunDark, palettes.sunLight]) {
      for (const fg of ['text', 'accent', 'leanLeft', 'leanRight'] as const) {
        expect(contrastRatio(p[fg], p.bg)).toBeGreaterThanOrEqual(7);
      }
    }
  });
});
