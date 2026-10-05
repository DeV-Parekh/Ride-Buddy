/**
 * The local privacy notice (PHASE2_PLAN §2.4, DPDP-style). The exact text is hashed into `consents.notice_sha256`,
 * so any wording change MUST bump NOTICE_VERSION and asks the rider again.
 */
export const NOTICE_VERSION = '2026-10-local-1';

export const NOTICE_SECTIONS: readonly { title: string; body: string }[] = [
  {
    title: 'What Ride Buddy records',
    body:
      'Only while a ride you started is recording: GPS position, speed and altitude, and the phone’s motion sensors ' +
      '(accelerometer, gyroscope and, if present, barometer). Nothing is recorded when no ride is running.',
  },
  {
    title: 'Where it is kept',
    body:
      'On this phone only. This test version has no account and no cloud: your rides, routes and analysis are not sent ' +
      'anywhere. Uninstalling the app deletes them, so export your data first if you want to keep it.',
  },
  {
    title: 'What it is used for',
    body:
      'To show your ride summary, your Bike Riding Analysis and your progress against your own past rides. ' +
      'There are no leaderboards and nothing is compared with other riders.',
  },
  {
    title: 'Sharing debug recordings',
    body:
      'You can choose to export a debug recording of a ride and share it yourself (for example with the Ride Buddy ' +
      'developer). It contains your precise route and times. Nothing is shared unless you do it from the share sheet.',
  },
  {
    title: 'Your choices',
    body:
      'You can withdraw this consent at any time in Settings → Privacy. You can also export all your data or delete ' +
      'everything with one action. Ride Buddy is for riders aged 18 or over.',
  },
];

export const NOTICE_TEXT = NOTICE_SECTIONS.map((s) => `${s.title}\n${s.body}`).join('\n\n');

export const CRASH_REPORTING_TEXT =
  'Send anonymous crash reports when the app itself crashes (no location, no ride data). Optional, off by default.';
