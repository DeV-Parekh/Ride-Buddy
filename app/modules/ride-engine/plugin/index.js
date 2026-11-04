// @ts-check
/**
 * Config plugin of the ride-engine module (PHASE2_PLAN §1.7, docs/research/engine.md §5.3). Registered by the app as
 * `./modules/ride-engine/plugin`. The service, the export provider, `<queries>` and the permissions are also declared
 * in the module's own AndroidManifest.xml (merged into every build); this plugin adds the app-level parts:
 *
 * - `android:largeHeap="true"` (research R2: core's live state grows ≈ 45 MB per riding hour) and
 *   `android:allowBackup="false"` (ride data stays on the phone; PHASE2_PLAN §1.7);
 * - the permissions, listed explicitly in the app manifest as well;
 * - the core Maven repository in the root build.gradle `allprojects.repositories` (research R3: a repository declared
 *   only in the module is not used when :app resolves the transitive core dependency);
 * - a process guard in MainApplication.onCreate/onConfigurationChanged (research R4: the `:engine` recording process
 *   must not start React Native or the Expo lifecycle listeners).
 *
 * Every change is idempotent (a second prebuild leaves the files unchanged) and fails loudly when an anchor is missing.
 */
const { AndroidConfig, withAndroidManifest, withMainApplication, withProjectBuildGradle } = require('expo/config-plugins');

const PERMISSIONS = [
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.ACCESS_COARSE_LOCATION',
  'android.permission.ACCESS_BACKGROUND_LOCATION',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_LOCATION',
  'android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.WAKE_LOCK',
  'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
  'android.permission.BLUETOOTH_CONNECT',
  // crash alarm + SOS (flag crash_detection, research engine.md §15)
  'android.permission.SEND_SMS',
  'android.permission.USE_FULL_SCREEN_INTENT',
  'android.permission.VIBRATE',
];

const REPO_BEGIN = '// @ride-engine core repository (begin)';
const REPO_END = '// @ride-engine core repository (end)';
const GUARD_MARK = '// @ride-engine process guard';
const ENGINE_PROCESS = ':engine';

/**
 * Adds the file repository that holds `app.ridebuddy:ridebuddy-core-jvm` (published by
 * `cd core && ./gradlew publishAllPublicationsToEngineLocalRepository`) to every project of the Android build.
 * The path is resolved from the root project, so it is the same for every module.
 * @param {string} gradle root build.gradle (Groovy)
 * @returns {string}
 */
function addCoreRepository(gradle) {
  if (gradle.includes(REPO_BEGIN)) return gradle;
  const block = [
    `    ${REPO_BEGIN}`,
    '    maven {',
    '      url = rootProject.file("../../core/build/engine-repo").toURI()',
    "      content { includeGroup 'app.ridebuddy' }",
    '    }',
    `    ${REPO_END}`,
  ].join('\n');
  const anchor = /allprojects\s*\{\s*repositories\s*\{/;
  const m = anchor.exec(gradle);
  if (!m) {
    throw new Error('ride-engine plugin: could not find `allprojects { repositories {` in android/build.gradle to add the core repository');
  }
  const at = m.index + m[0].length;
  return `${gradle.slice(0, at)}\n${block}${gradle.slice(at)}`;
}

/**
 * Makes MainApplication return right after `super.onCreate()` (and `super.onConfigurationChanged(…)`) in the `:engine`
 * process, so React Native and the Expo lifecycle listeners load only in the UI process.
 * @param {string} src MainApplication.kt
 * @param {string} language 'kt' | 'java'
 * @returns {string}
 */
function addProcessGuard(src, language) {
  if (src.includes(GUARD_MARK)) return src;
  if (language !== 'kt') {
    throw new Error('ride-engine plugin: MainApplication must be Kotlin (the SDK 57 template is) to add the :engine process guard');
  }
  const guard = (indent) =>
    `${indent}${GUARD_MARK}: the ${ENGINE_PROCESS} recording process runs no React Native (docs/research/engine.md R4)\n` +
    `${indent}if (android.app.Application.getProcessName().endsWith("${ENGINE_PROCESS}")) return`;
  const onCreate = /(override fun onCreate\(\)\s*\{\s*\n)([ \t]*)(super\.onCreate\(\)[^\n]*\n)/;
  const m = onCreate.exec(src);
  if (!m) throw new Error('ride-engine plugin: could not find `super.onCreate()` in MainApplication.onCreate');
  let out = src.replace(onCreate, (_all, head, indent, call) => `${head}${indent}${call}${guard(indent)}\n`);
  const onConfig = /(override fun onConfigurationChanged\(newConfig: Configuration\)\s*\{\s*\n)([ \t]*)(super\.onConfigurationChanged\(newConfig\)[^\n]*\n)/;
  out = out.replace(onConfig, (_all, head, indent, call) => `${head}${indent}${call}${guard(indent)}\n`);
  return out;
}

/**
 * @param {import('expo/config-plugins').AndroidConfig.Manifest.AndroidManifest} manifest
 * @returns {import('expo/config-plugins').AndroidConfig.Manifest.AndroidManifest}
 */
function applyManifest(manifest) {
  AndroidConfig.Permissions.ensurePermissions(manifest, PERMISSIONS);
  const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
  app.$['android:largeHeap'] = 'true';
  app.$['android:allowBackup'] = 'false';
  return manifest;
}

/** @type {import('expo/config-plugins').ConfigPlugin} */
const withRideEngine = (config) => {
  config = withAndroidManifest(config, (c) => {
    c.modResults = applyManifest(c.modResults);
    return c;
  });
  config = withProjectBuildGradle(config, (c) => {
    if (c.modResults.language !== 'groovy') {
      throw new Error('ride-engine plugin: android/build.gradle must be Groovy to add the core repository');
    }
    c.modResults.contents = addCoreRepository(c.modResults.contents);
    return c;
  });
  config = withMainApplication(config, (c) => {
    c.modResults.contents = addProcessGuard(c.modResults.contents, c.modResults.language);
    return c;
  });
  return config;
};

module.exports = withRideEngine;
module.exports.default = withRideEngine;
module.exports.addCoreRepository = addCoreRepository;
module.exports.addProcessGuard = addProcessGuard;
module.exports.applyManifest = applyManifest;
module.exports.PERMISSIONS = PERMISSIONS;
