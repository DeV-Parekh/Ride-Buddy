import { atLeast, confidenceGlyph, displayMeasured, minConfidence } from './confidence';
import { formatClock, formatDurationWords, formatMonthHeader, formatRideDateTime, formatShortDate, localParts, partOfDay } from './time';
import { formatBytes, formatDistance, formatElevation, formatG, formatLean, formatLeanMagnitude, formatNumber, formatPercent, formatSpeed, groupIndian } from './units';

describe('numbers', () => {
  it('groups digits the Indian way', () => {
    expect(groupIndian('1')).toBe('1');
    expect(groupIndian('1234')).toBe('1,234');
    expect(groupIndian('123456')).toBe('1,23,456');
    expect(groupIndian('12345678')).toBe('1,23,45,678');
    expect(formatNumber(182340.4, 1)).toBe('1,82,340.4');
    expect(formatNumber(-0.04, 1)).toBe('0.0');
    expect(formatNumber(-12.5, 1)).toBe('−12.5');
  });
});

describe('units', () => {
  it('formats speed in km/h and mph, never negative', () => {
    expect(formatSpeed(17.88, 'metric')).toEqual({ value: '64', unit: 'km/h' });
    expect(formatSpeed(26.8224, 'imperial')).toEqual({ value: '60', unit: 'mph' });
    expect(formatSpeed(-0.2, 'metric').value).toBe('0');
    expect(formatSpeed(null, 'metric')).toEqual({ value: '—', unit: 'km/h' });
    expect(formatSpeed(Number.NaN, 'metric').value).toBe('—');
  });

  it('formats distance with sensible precision', () => {
    expect(formatDistance(64234, 'metric')).toEqual({ value: '64.2', unit: 'km' });
    expect(formatDistance(182340, 'metric')).toEqual({ value: '182', unit: 'km' });
    expect(formatDistance(847, 'metric')).toEqual({ value: '850', unit: 'm' });
    expect(formatDistance(1609.344 * 12.34, 'imperial')).toEqual({ value: '12.3', unit: 'mi' });
    expect(formatDistance(30, 'imperial')).toEqual({ value: '100', unit: 'ft' });
    expect(formatDistance(undefined, 'imperial')).toEqual({ value: '—', unit: 'mi' });
  });

  it('formats elevation, g and lean', () => {
    expect(formatElevation(1240.4, 'metric')).toEqual({ value: '1,240', unit: 'm' });
    expect(formatElevation(100, 'imperial')).toEqual({ value: '328', unit: 'ft' });
    expect(formatG(-4.12)).toEqual({ value: '0.42', unit: 'g' });
    expect(formatLean(0.52)).toEqual({ value: '30°', side: 'R', deg: 30 });
    expect(formatLean(-0.4)).toEqual({ value: '23°', side: 'L', deg: 23 });
    expect(formatLean(0.004)).toEqual({ value: '0°', side: null, deg: 0 });
    expect(formatLean(null)).toEqual({ value: '—', side: null, deg: null });
    expect(formatLeanMagnitude(0.61)).toBe('35°');
    expect(formatPercent(0.385)).toBe('39 %');
    expect(formatBytes(30 * 1000 * 1000)).toBe('30.0 MB');
    expect(formatBytes(2.5e9)).toBe('2.50 GB');
  });
});

describe('time', () => {
  it('formats clocks and words', () => {
    expect(formatClock(5025)).toBe('1:23:45');
    expect(formatClock(59.9)).toBe('00:59');
    expect(formatClock(-3)).toBe('00:00');
    expect(formatDurationWords(10200)).toBe('2 h 50 min');
    expect(formatDurationWords(720)).toBe('12 min');
    expect(formatDurationWords(42)).toBe('42 s');
  });

  it('uses the ride timezone for dates', () => {
    // 2026-10-05T01:00Z is 06:30 in India.
    expect(formatRideDateTime('2026-10-05T01:00:00.000Z', 'Asia/Kolkata')).toBe('Mon 5 Oct 2026 · 06:30');
    expect(formatShortDate('2026-10-31T20:00:00.000Z', 'Asia/Kolkata')).toBe('1 Nov');
    expect(formatMonthHeader('2026-10-31T20:00:00.000Z', 'Asia/Kolkata')).toBe('November 2026');
    expect(localParts('not a date', 'Asia/Kolkata')).toBeNull();
    expect(localParts('2026-10-05T01:00:00.000Z', 'Bogus/Zone')).not.toBeNull();
    expect(partOfDay(6)).toBe('Early morning');
    expect(partOfDay(22)).toBe('Night');
  });
});

describe('confidence display (plan §3.4 rule 2)', () => {
  const kmh = (v: number) => formatSpeed(v, 'metric');
  it('shows high plainly, medium with ≈, low muted with a chip, null with a reason', () => {
    expect(displayMeasured('Speed', { value: 17.88, confidence: 'high', sd: 0.1 }, kmh)).toMatchObject({ text: '64', muted: false, chip: null });
    expect(displayMeasured('Speed', { value: 17.88, confidence: 'medium', sd: 0.6 }, kmh)).toMatchObject({ text: '≈64', muted: false });
    expect(displayMeasured('Speed', { value: 17.88, confidence: 'low', sd: 2 }, kmh)).toMatchObject({ text: '64', muted: true, chip: 'rough estimate' });
    const none = displayMeasured('Distance', { value: null, confidence: null, sd: null }, (v) => formatDistance(v, 'metric'), { nullReason: 'no GPS fix' });
    expect(none).toMatchObject({ text: '—', chip: 'no GPS fix', confidence: null });
    expect(none.a11y).toBe('Distance not available, no GPS fix');
  });

  it('builds screen-reader labels with unit words and the confidence', () => {
    expect(displayMeasured('Speed', { value: 17.88, confidence: 'high', sd: 0.1 }, kmh).a11y).toBe('Speed 64 kilometres per hour, high confidence');
    expect(displayMeasured('Distance', { value: 64234, confidence: 'high', sd: 300 }, (v) => formatDistance(v, 'metric')).sdText).toBe('± 300 m');
  });

  it('orders confidence levels', () => {
    expect(minConfidence(['high', null, 'medium'])).toBe('medium');
    expect(minConfidence([])).toBeNull();
    expect(atLeast('medium', 'medium')).toBe(true);
    expect(atLeast('low', 'medium')).toBe(false);
    expect(new Set(['high', 'medium', 'low', null].map((c) => confidenceGlyph(c as 'high'))).size).toBe(4);
  });
});

describe('unit-switch rounding (audit L1)', () => {
  it('rounds before choosing the unit and the decimals', () => {
    expect(formatDistance(994, 'metric')).toEqual({ value: '990', unit: 'm' });
    expect(formatDistance(997, 'metric')).toEqual({ value: '1.0', unit: 'km' });
    expect(formatDistance(99_970, 'metric')).toEqual({ value: '100', unit: 'km' });
    expect(formatDistance(99_940, 'metric')).toEqual({ value: '99.9', unit: 'km' });
    expect(formatDistance(160.6, 'imperial').unit).toBe('mi');
  });
});

describe('zone formatter cache (audit P5)', () => {
  it('builds one Intl.DateTimeFormat per zone and gives the same answers', () => {
    const spy = jest.spyOn(Intl, 'DateTimeFormat');
    const zone = 'America/Los_Angeles';
    const first = localParts('2026-03-08T09:30:00.000Z', zone); // the US DST switch day
    for (let i = 0; i < 300; i++) localParts('2026-03-08T11:30:00.000Z', zone);
    const after = localParts('2026-03-08T11:30:00.000Z', zone);
    expect(spy.mock.calls.filter((c) => (c[1] as { timeZone?: string } | undefined)?.timeZone === zone)).toHaveLength(1);
    expect(first).toMatchObject({ year: 2026, month: 3, day: 8, hour: 1, minute: 30 }); // PST
    expect(after).toMatchObject({ hour: 4, minute: 30 }); // PDT after the switch
    spy.mockRestore();
  });

  it('remembers a zone the runtime rejects and still falls back to the device zone', () => {
    const spy = jest.spyOn(Intl, 'DateTimeFormat');
    expect(localParts('2026-10-05T01:00:00.000Z', 'Not/AZone')).not.toBeNull();
    expect(localParts('2026-10-05T01:00:00.000Z', 'Not/AZone')).not.toBeNull();
    expect(spy.mock.calls.filter((c) => (c[1] as { timeZone?: string } | undefined)?.timeZone === 'Not/AZone')).toHaveLength(1);
    spy.mockRestore();
  });
});
