import fs from 'node:fs';
import path from 'node:path';

import type { ConfigContext, ExpoConfig } from 'expo/config';

/**
 * Build-time configuration (PHASE2_PLAN §2.6, §4.2). Every input comes from the environment so CI can build without
 * secrets: GOOGLE_MAPS_API_KEY and SENTRY_DSN are optional, and an empty value counts as absent.
 */
function env(name: string): string | undefined {
  // expo's env typings widen process.env values to `any`; pin them to the Node shape
  const raw: string | undefined = (process.env as Record<string, string | undefined>)[name];
  const v = raw?.trim();
  return v === undefined || v === '' ? undefined : v;
}

function intEnv(name: string, fallback: number): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 2_100_000_000) {
    throw new Error(`${name} must be a positive integer versionCode, got "${raw}"`);
  }
  return n;
}

/** A plugin another team owns: fail the build loudly if it is missing instead of shipping an APK without it. */
function requiredLocalPlugin(relative: string): string {
  const base = path.resolve(__dirname, relative);
  const candidates = [base, `${base}.js`, path.join(base, 'index.js'), path.join(base, 'app.plugin.js')];
  if (!candidates.some((c) => fs.existsSync(c))) {
    throw new Error(`Required config plugin ${relative} was not found (expected one of: ${candidates.join(', ')})`);
  }
  return relative;
}

const mapsKey = env('GOOGLE_MAPS_API_KEY');
const sentryDsn = env('SENTRY_DSN');
const versionName = env('RB_VERSION_NAME') ?? '0.2.0-dev';
const versionCode = intEnv('RB_VERSION_CODE', 1);

export default ({ config }: ConfigContext): ExpoConfig => {
  const plugins: NonNullable<ExpoConfig['plugins']> = [
    'expo-router',
    'expo-sqlite',
    [
      'expo-font',
      {
        android: {
          fonts: [
            {
              fontFamily: 'TitilliumWeb',
              fontDefinitions: [
                { path: './assets/fonts/TitilliumWeb-Regular.ttf', weight: 400 },
                { path: './assets/fonts/TitilliumWeb-SemiBold.ttf', weight: 600 },
                { path: './assets/fonts/TitilliumWeb-Bold.ttf', weight: 700 },
              ],
            },
            {
              fontFamily: 'Michroma',
              fontDefinitions: [{ path: './assets/fonts/Michroma-Regular.ttf', weight: 400 }],
            },
          ],
        },
      },
    ],
    [
      'expo-splash-screen',
      { backgroundColor: '#0A0C0F', image: './assets/images/splash-icon.png', imageWidth: 120 },
    ],
    [
      'expo-build-properties',
      {
        android: {
          minSdkVersion: 29,
          kotlinVersion: '2.2.21',
        },
      },
    ],
    'expo-screen-orientation',
    requiredLocalPlugin('./modules/ride-engine/plugin'),
    requiredLocalPlugin('./plugins/withInternalSigning'),
  ];

  if (mapsKey !== undefined) {
    plugins.push(['react-native-maps', { androidGoogleMapsApiKey: mapsKey }]);
  }
  if (sentryDsn !== undefined) {
    plugins.push(['@sentry/react-native/expo', {}]);
  }

  return {
    ...config,
    name: 'Ride Buddy',
    slug: 'ride-buddy',
    scheme: 'ridebuddy',
    version: versionName,
    orientation: 'portrait',
    userInterfaceStyle: 'dark',
    backgroundColor: '#0A0C0F',
    icon: './assets/images/icon.png',
    platforms: ['android'],
    android: {
      package: 'com.ridebuddy.app',
      versionCode,
      allowBackup: false,
      adaptiveIcon: {
        backgroundColor: '#0A0C0F',
        foregroundImage: './assets/images/android-icon-foreground.png',
        backgroundImage: './assets/images/android-icon-background.png',
        monochromeImage: './assets/images/android-icon-monochrome.png',
      },
      predictiveBackGestureEnabled: false,
      blockedPermissions: [
        'android.permission.RECORD_AUDIO',
        'android.permission.SYSTEM_ALERT_WINDOW',
        'android.permission.READ_EXTERNAL_STORAGE',
        'android.permission.WRITE_EXTERNAL_STORAGE',
        'android.permission.WRITE_SETTINGS',
        'android.permission.ACTIVITY_RECOGNITION',
      ],
    },
    plugins,
    experiments: {
      typedRoutes: true,
      reactCompiler: true,
    },
    extra: {
      mapsEnabled: mapsKey !== undefined,
      sentryDsn: sentryDsn ?? null,
      buildSha: env('RB_BUILD_SHA') ?? 'local',
      channel: env('RB_CHANNEL') ?? 'dev',
    },
  };
};
