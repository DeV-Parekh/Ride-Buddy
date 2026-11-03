/**
 * Day / civil twilight / night (A8, CONTRACTS §5.1 `light`, §3.2) as shown on the ride summary. Pure: every string the
 * card draws comes from here, so the honesty rules are unit-tested (PHASE2_PLAN §3.4 rule 2).
 */
import type { LightSummary, RideSummary, StoredRideExtras, SunState } from '@/engine/types';
import { displayMeasured, type MeasuredDisplay } from '@/format/confidence';
import { formatClock, formatDurationWords } from '@/format/time';
import { formatDistance, formatSdDistance, type Units } from '@/format/units';

export interface LightRow {
  key: 'day' | 'civilTwilight' | 'night';
  label: string;
  time: MeasuredDisplay;
  distance: MeasuredDisplay;
  /** Share of the classified moving time, 0..1, for the bar; null when unknown. */
  share: number | null;
}

export type LightView =
  | { kind: 'failed'; text: string }
  | { kind: 'unavailable'; text: string }
  | { kind: 'ok'; rows: LightRow[]; confidence: LightSummary['confidence']; notes: string[] };

const LABELS: Record<LightRow['key'], string> = { day: 'Daylight', civilTwilight: 'Civil twilight', night: 'Night' };
const STATE_WORDS: Record<SunState, string> = { DAY: 'daylight', CIVIL_TWILIGHT: 'civil twilight', NIGHT: 'night' };

export const LIGHT_FAILED_TEXT = 'The day / night analysis wasn’t available for this ride, so it is left out. The rest of the ride is unaffected.';
export const LIGHT_SCOPE_NOTE = 'From the Sun’s position only — it says nothing about street lighting, visibility or headlight use.';

const time = (v: number) => ({ value: formatDurationWords(v), unit: '' });

/** A ± only where it says something: a 0 s spread (no sunrise or sunset during the ride) is not drawn as "± 0 s". */
function withoutTinySd(d: MeasuredDisplay, sd: number | null, minSd: number): MeasuredDisplay {
  return sd != null && sd < minSd ? { ...d, sdText: null } : d;
}

export function lightView(s: RideSummary, extras: StoredRideExtras | null, units: Units): LightView {
  if (extras?.analysisNotes?.includes('LIGHT_FAILED') === true) return { kind: 'failed', text: LIGHT_FAILED_TEXT };
  const l = s.light;
  if (l === undefined) {
    return { kind: 'unavailable', text: 'This ride was analysed before day / night stats existed. Re-analyse it (Ride → Re-analyse) to add them.' };
  }
  if (l === null) {
    const reason = s.dataQuality.notes.includes('NO_GNSS') ? 'no GPS fix during the ride' : 'no GPS position or GPS time';
    return { kind: 'unavailable', text: `Not available: ${reason}.` };
  }
  const buckets: [LightRow['key'], LightSummary['day']][] = [
    ['day', l.day],
    ['civilTwilight', l.civilTwilight],
    ['night', l.night],
  ];
  let total: number | null = 0;
  for (const [, b] of buckets) total = total === null || b.movingTimeS.value === null ? null : total + b.movingTimeS.value;
  const rows = buckets.map(([key, b]): LightRow => {
    const label = LABELS[key];
    return {
      key,
      label,
      time: withoutTinySd(displayMeasured(`${label} moving time`, b.movingTimeS, time, { nullReason: 'not available' }), b.movingTimeS.sd, 1),
      distance: withoutTinySd(
        displayMeasured(`${label} distance`, b.distanceM, (v) => formatDistance(v, units), {
          nullReason: 'not available',
          formatSd: (sd) => formatSdDistance(sd, units),
        }),
        b.distanceM.sd,
        1,
      ),
      share: total != null && total > 0 && b.movingTimeS.value != null ? b.movingTimeS.value / total : null,
    };
  });
  const notes: string[] = [];
  if (l.transitions.length > 0) {
    const first = l.startState ? `Started in ${STATE_WORDS[l.startState]}` : 'Started';
    notes.push(`${first}; ${l.transitions.map((t) => `${STATE_WORDS[t.state]} from ${formatClock(t.offsetS)}`).join(', ')} into the ride (± about 1 min).`);
  }
  if (l.unknownMovingTimeS >= 1) notes.push(`${formatDurationWords(l.unknownMovingTimeS)} of moving time could not be placed (no GPS fix within 30 min).`);
  notes.push(LIGHT_SCOPE_NOTE);
  return { kind: 'ok', rows, confidence: l.confidence, notes };
}
