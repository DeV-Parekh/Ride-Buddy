/**
 * Trouble codes in plain language (ARCHITECTURE §2.4, docs/research/app.md §16.3).
 *
 * Code families follow SAE J2012 / ISO 15031-6: the second character says who defines the meaning. Generic codes
 * (P0xxx, P2xxx, P34xx–P3Fxx, C0, B0, U0) mean the same on every OBD-II vehicle; P1xxx, P30xx–P33xx, C1/C2, B1/B2, U1/U2
 * are manufacturer codes whose meaning only the maker's service data gives. Explanations are bundled for the generic
 * P0xxx codes only, from obdex (github.com/foerbsnavi/OBDex, CC0-1.0, commit 1cfa1e1d, data/generic/P0xxx_enriched.yaml;
 * extracted by `data/extract_dtc.py`). Those texts are written for OBD-II vehicles in general (mostly cars): a bike
 * may have no catalytic converter or a single cylinder, so the screen says so.
 */

export type DtcSystem = 'powertrain' | 'chassis' | 'body' | 'network';
export type DtcKind = 'generic' | 'manufacturer' | 'reserved';

export interface DtcExplanation {
  code: string;
  system: DtcSystem;
  kind: DtcKind;
  /** Standard title (generic P0 only). */
  title: string | null;
  /** First sentence(s) of the explanation (generic P0 only). */
  summary: string | null;
  causes: string[];
  limpModePossible: boolean;
  /** One line for the list when nothing more is known. */
  headline: string;
}

const CODE = /^[PCBU][0-3][0-9A-F]{3}$/;
const SYSTEMS: Record<string, DtcSystem> = { P: 'powertrain', C: 'chassis', B: 'body', U: 'network' };

export function isDtc(code: string): boolean {
  return CODE.test(code.trim().toUpperCase());
}

/** Who defines the meaning of [code] (SAE J2012 code structure). */
export function dtcKind(code: string): DtcKind {
  const c = code.trim().toUpperCase();
  const sys = c[0];
  const d = c[1];
  if (sys === 'P') {
    if (d === '0' || d === '2') return 'generic';
    if (d === '1') return 'manufacturer';
    // P3: P3000–P33FF manufacturer, P3400–P3FFF generic
    const third = parseInt(c[2] ?? '0', 16);
    return third <= 3 ? 'manufacturer' : 'generic';
  }
  if (d === '0') return 'generic';
  if (d === '1' || d === '2') return 'manufacturer';
  return 'reserved';
}

type Row = [code: string, title: string, summary: string, causes: string[], limp: 0 | 1, reviewed: string | null];
let table: Map<string, Row> | null = null;

function p0Table(): Map<string, Row> {
  if (table) return table;
  // Loaded on first use only (≈ 1.5 MB of text).
  const data = require('./data/dtcP0.json') as { codes: Row[] };
  table = new Map(data.codes.map((r) => [r[0], r]));
  return table;
}

/** Number of bundled generic P0 explanations (for the About text and tests). */
export function bundledDtcCount(): number {
  return p0Table().size;
}

export function explainDtc(raw: string): DtcExplanation {
  const code = raw.trim().toUpperCase();
  const system = SYSTEMS[code[0] ?? 'P'] ?? 'powertrain';
  if (!isDtc(code)) {
    return { code, system, kind: 'reserved', title: null, summary: null, causes: [], limpModePossible: false, headline: 'Not a standard trouble code' };
  }
  const kind = dtcKind(code);
  const row = code.startsWith('P0') ? p0Table().get(code) : undefined;
  if (row) {
    return { code, system, kind, title: row[1], summary: row[2] || null, causes: row[3], limpModePossible: row[4] === 1, headline: row[1] };
  }
  const headline =
    kind === 'manufacturer'
      ? 'Manufacturer code: its meaning is defined by the bike’s maker. Ask your service centre or check the service manual.'
      : kind === 'reserved'
        ? 'Reserved code range: no standard meaning.'
        : code.startsWith('P0')
          ? 'Generic code without a bundled explanation.'
          : 'Generic code: no plain-language explanation is bundled for this family yet.';
  return { code, system, kind, title: null, summary: null, causes: [], limpModePossible: false, headline };
}

export const DTC_SOURCE_NOTE =
  'Generic code texts: obdex (github.com/foerbsnavi/OBDex, CC0), written for all OBD-II vehicles, mostly cars. Your bike may not have every part named. Manufacturer codes need the maker’s service data.';
