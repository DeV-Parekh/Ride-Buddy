/**
 * Honest display of measured values (PHASE2_PLAN §3.4 rule 2, CONTRACTS §3):
 * high → plain value; medium → "≈" prefix; low → muted value + "rough estimate" chip; null → "—" plus the reason.
 * Colour is never the only cue: every level also has a glyph and a word.
 */
import { NO_VALUE, type Formatted } from './units';

export type ConfidenceLevel = 'high' | 'medium' | 'low';

export interface MeasuredLike {
  value: number | null;
  confidence: ConfidenceLevel | null;
  sd: number | null;
}

export const CONFIDENCE_ORDER: Record<ConfidenceLevel, number> = { low: 0, medium: 1, high: 2 };

export function minConfidence(levels: (ConfidenceLevel | null | undefined)[]): ConfidenceLevel | null {
  let best: ConfidenceLevel | null = null;
  for (const l of levels) {
    if (l == null) continue;
    if (best === null || CONFIDENCE_ORDER[l] < CONFIDENCE_ORDER[best]) best = l;
  }
  return best;
}

export function atLeast(c: ConfidenceLevel | null | undefined, min: ConfidenceLevel): boolean {
  return c != null && CONFIDENCE_ORDER[c] >= CONFIDENCE_ORDER[min];
}

export function confidenceWord(c: ConfidenceLevel | null | undefined): string {
  switch (c) {
    case 'high':
      return 'High confidence';
    case 'medium':
      return 'Medium confidence';
    case 'low':
      return 'Low confidence';
    default:
      return 'Not available';
  }
}

/** Short chip word shown next to a value. */
export function confidenceShort(c: ConfidenceLevel | null | undefined): string {
  switch (c) {
    case 'high':
      return 'high';
    case 'medium':
      return 'medium';
    case 'low':
      return 'rough estimate';
    default:
      return 'n/a';
  }
}

/** Filled, half and hollow circles: readable without colour. */
export function confidenceGlyph(c: ConfidenceLevel | null | undefined): string {
  switch (c) {
    case 'high':
      return '●';
    case 'medium':
      return '◐';
    case 'low':
      return '○';
    default:
      return '–';
  }
}

export interface MeasuredDisplay {
  /** The number, already formatted, with the "≈" prefix for medium confidence. */
  text: string;
  unit: string;
  /** Low confidence: render in the muted colour. */
  muted: boolean;
  /** Chip text for low confidence ("rough estimate"), or the null reason. */
  chip: string | null;
  confidence: ConfidenceLevel | null;
  /** "± 0.3 km/h" for detail sheets, when sd is known. */
  sdText: string | null;
  /** Screen-reader label: "Distance 64.2 kilometres, high confidence". */
  a11y: string;
}

const UNIT_WORDS: Record<string, string> = {
  'km/h': 'kilometres per hour',
  mph: 'miles per hour',
  km: 'kilometres',
  mi: 'miles',
  m: 'metres',
  ft: 'feet',
  g: 'g',
  '°': 'degrees',
};

export function displayMeasured(
  label: string,
  m: MeasuredLike | null | undefined,
  format: (v: number) => Formatted,
  opts: { nullReason?: string | undefined; formatSd?: ((sd: number) => Formatted) | undefined } = {},
): MeasuredDisplay {
  if (m?.value == null || m.confidence == null) {
    const unit = format(0).unit;
    const reason = opts.nullReason ?? 'not available';
    return {
      text: NO_VALUE,
      unit,
      muted: true,
      chip: reason,
      confidence: null,
      sdText: null,
      a11y: `${label} not available, ${reason}`,
    };
  }
  const f = format(m.value);
  const prefix = m.confidence === 'medium' ? '≈' : '';
  let sdText: string | null = null;
  if (m.sd != null && Number.isFinite(m.sd)) {
    const sd = (opts.formatSd ?? format)(m.sd);
    sdText = `± ${sd.value} ${sd.unit}`.trim();
  }
  return {
    text: `${prefix}${f.value}`,
    unit: f.unit,
    muted: m.confidence === 'low',
    chip: m.confidence === 'low' ? 'rough estimate' : null,
    confidence: m.confidence,
    sdText,
    a11y: `${label} ${f.value} ${UNIT_WORDS[f.unit] ?? f.unit}, ${confidenceWord(m.confidence).toLowerCase()}`,
  };
}
