import type { RideResult } from '@/engine/types';

export const SELF_TEST_DURATION_S = 180;

export interface SelfTestCheck {
  id: 'accel' | 'gyro' | 'imuGap' | 'restarts' | 'gnss';
  label: string;
  value: string;
  passed: boolean;
  /** GNSS is advisory: indoors there may be no fix. */
  required: boolean;
  fix: string;
}

/**
 * The 3-minute screen-off check (PHASE2_PLAN §2.7): passes at accel and gyro ≥ 190 Hz, IMU gaps < 0.5 s and no
 * service restarts. A GPS fix is reported but not required (the test may run indoors).
 */
export function evaluateSelfTest(r: Pick<RideResult, 'summary'>): { passed: boolean; checks: SelfTestCheck[] } {
  const dq = r.summary.dataQuality;
  const checks: SelfTestCheck[] = [
    {
      id: 'accel',
      label: 'Accelerometer rate',
      value: `${Math.round(dq.accelRateHz)} Hz`,
      passed: dq.accelRateHz >= 190,
      required: true,
      fix: 'The phone throttled the sensors with the screen off. Turn battery saver off and set battery usage to "No restrictions".',
    },
    {
      id: 'gyro',
      label: 'Gyroscope rate',
      value: dq.gyroRateHz > 0 ? `${Math.round(dq.gyroRateHz)} Hz` : 'No gyroscope',
      passed: dq.gyroRateHz >= 190,
      required: true,
      fix: 'Same as above. If the phone has no gyroscope, lean cannot be measured.',
    },
    {
      id: 'imuGap',
      label: 'Sensor gaps',
      value: dq.imuGapS < 0.05 ? 'None' : `${dq.imuGapS.toFixed(1)} s`,
      passed: dq.imuGapS < 0.5,
      required: true,
      fix: 'The phone paused the app in the background. Follow every step of the battery guide, including Autostart.',
    },
    {
      id: 'restarts',
      label: 'Recording interruptions',
      value: String(dq.serviceRestarts),
      passed: dq.serviceRestarts === 0,
      required: true,
      fix: 'The phone stopped the recording. Lock Ride Buddy in Recents and allow Autostart.',
    },
    {
      id: 'gnss',
      label: 'GPS fix',
      value: r.summary.distanceM.value === null && dq.notes.includes('NO_GNSS') ? 'No fix (indoors?)' : 'Seen',
      passed: !dq.notes.includes('NO_GNSS'),
      required: false,
      fix: 'Run the test near a window or outdoors to check GPS too.',
    },
  ];
  return { passed: checks.every((c) => !c.required || c.passed), checks };
}
