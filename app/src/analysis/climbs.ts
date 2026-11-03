/**
 * Climbs and descents (A7, CONTRACTS §5.1 `climbs`, §3.2 grade rules) as shown on the ride summary. Pure, so the
 * honesty rules (±, confidence, "no barometer", null → "—" with a reason) are unit-tested.
 */
import type { ClimbSummary, Confidence, GradeSegment, RideSummary, StoredRideExtras } from '@/engine/types';
import { displayMeasured, type MeasuredDisplay } from '@/format/confidence';
import { formatClock } from '@/format/time';
import { formatDistance, formatElevation, formatNumber, formatSdDistance, type Formatted, type Units } from '@/format/units';

export interface ClimbItem {
  key: string;
  title: string;
  kind: GradeSegment['kind'];
  confidence: Confidence;
  /** "from 36:50 to 46:30 into the ride" */
  when: string;
  length: MeasuredDisplay;
  height: MeasuredDisplay;
  meanGrade: MeasuredDisplay;
  maxGrade: MeasuredDisplay;
  maxGradeLabel: string;
}

export type ClimbsView =
  | { kind: 'failed'; text: string }
  | { kind: 'unavailable'; text: string }
  | { kind: 'ok'; items: ClimbItem[]; sourceNote: string; emptyText: string | null; truncatedNote: string | null };

export const CLIMBS_FAILED_TEXT = 'The climbs analysis wasn’t available for this ride, so it is left out. The rest of the ride is unaffected.';

/** A grade ratio as a signed percentage with one decimal (0.0669 → "6.7 %", −0.08 → "−8.0 %"). */
export function formatGrade(ratio: number): Formatted {
  return { value: formatNumber(ratio * 100, 1), unit: '%' };
}

/** A grade uncertainty in percentage points (never negative). */
function formatGradeSd(sd: number): Formatted {
  return { value: formatNumber(Math.abs(sd) * 100, 1), unit: '%-pts' };
}

function signedElevation(m: number, units: Units): Formatted {
  const f = formatElevation(m, units);
  return { value: m > 0 && f.value !== '0' ? `+${f.value}` : f.value, unit: f.unit };
}

export function sourceNote(c: ClimbSummary, units: Units): string {
  const h = formatElevation(c.minHeightChangeM, units);
  const len = formatDistance(c.minLengthM, units);
  const rule = `Counted from ${h.value} ${h.unit} of height over at least ${len.value} ${len.unit}.`;
  if (c.source === 'GNSS') return `GPS altitude only — this phone has no barometer, so heights and grades are rough (never high confidence). ${rule}`;
  if (c.source === 'BARO') return `Heights from the barometer. ${rule}`;
  return `Heights from the barometer and GPS. ${rule}`;
}

export function climbsView(s: RideSummary, extras: StoredRideExtras | null, units: Units): ClimbsView {
  if (extras?.analysisNotes?.includes('CLIMBS_FAILED') === true) return { kind: 'failed', text: CLIMBS_FAILED_TEXT };
  const c = s.climbs;
  if (c === undefined) {
    return { kind: 'unavailable', text: 'This ride was analysed before climbs existed. Re-analyse it (Ride → Re-analyse) to add them.' };
  }
  if (c === null) {
    const reason = s.dataQuality.notes.includes('NO_GNSS') && !s.dataQuality.baroAvailable ? 'no GPS fix and no barometer' : 'no usable elevation profile';
    return { kind: 'unavailable', text: `Not available: ${reason}.` };
  }
  let climbN = 0;
  let descentN = 0;
  const items = c.segments.map((g, i): ClimbItem => {
    const n = g.kind === 'CLIMB' ? ++climbN : ++descentN;
    const title = `${g.kind === 'CLIMB' ? 'Climb' : 'Descent'} ${n}`;
    const win = formatDistance(g.maxGradeWindowM, units);
    return {
      key: `${g.kind}-${i}`,
      title,
      kind: g.kind,
      confidence: g.confidence,
      when: `from ${formatClock(g.start.offsetS)} to ${formatClock(g.end.offsetS)} into the ride`,
      length: displayMeasured(`${title} length`, g.lengthM, (v) => formatDistance(v, units), { formatSd: (sd) => formatSdDistance(sd, units) }),
      height: displayMeasured(`${title} height change`, g.heightChangeM, (v) => signedElevation(v, units), {
        formatSd: (sd) => formatElevation(Math.abs(sd), units),
      }),
      meanGrade: displayMeasured(`${title} average grade`, g.meanGradeRatio, formatGrade, { formatSd: formatGradeSd }),
      maxGrade: displayMeasured(`${title} steepest grade`, g.maxGradeRatio, formatGrade, { formatSd: formatGradeSd, nullReason: 'too short to tell' }),
      maxGradeLabel: `Steepest ${win.value} ${win.unit}`,
    };
  });
  return {
    kind: 'ok',
    items,
    sourceNote: sourceNote(c, units),
    emptyText: items.length === 0 ? 'No sustained climbs or descents on this ride.' : null,
    truncatedNote: c.truncated ? `Showing the ${items.length} largest by height change; smaller ones are left out.` : null,
  };
}
