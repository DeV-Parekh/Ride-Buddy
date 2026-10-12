// @ts-check
/**
 * Release signing with the committed internal-test key (PHASE2_PLAN §4.4, docs/research/ci.md §2.8).
 *
 * In android/app/build.gradle this plugin
 * - adds a `release` signing config that, at Gradle time, loads `RB_SIGNING_PROPERTIES` (a future Play upload key from a
 *   secret) or else `app/credentials/internal-test.properties`; `storeFile` is relative to the properties file;
 * - makes the `release` build type use it (the SDK 57 template signs release builds with the shared debug key);
 * - fails any release task when the properties file is missing — a release APK is never signed with the debug key.
 *
 * Idempotent (a second prebuild leaves the file unchanged) and loud: if the template text it anchors on changes, the
 * prebuild throws instead of quietly producing a debug-signed APK. CI also checks the APK certificate (android.yml).
 */
const { withAppBuildGradle } = require('expo/config-plugins');

const BEGIN = '// @ride-buddy internal signing (begin)';
const END = '// @ride-buddy internal signing (end)';
const BUILD_TYPE_MARK = '// @ride-buddy release uses signingConfigs.release';

/**
 * @param {string} gradle android/app/build.gradle (Groovy)
 * @returns {string}
 */
function applyInternalSigning(gradle) {
  if (gradle.includes(BEGIN)) return gradle;

  const configs = /signingConfigs\s*\{\s*\n/.exec(gradle);
  if (!configs) throw new Error('withInternalSigning: `signingConfigs {` not found in android/app/build.gradle');
  const block = [
    `        ${BEGIN}`,
    '        release {',
    '            def rbPath = System.getenv("RB_SIGNING_PROPERTIES") ?: "${rootDir}/../credentials/internal-test.properties"',
    '            def rbFile = file(rbPath)',
    '            if (rbFile.isFile()) {',
    '                def rbProps = new Properties()',
    '                rbFile.withInputStream { rbProps.load(it) }',
    "                storeFile new File(rbFile.parentFile, rbProps.getProperty('storeFile'))",
    "                storePassword rbProps.getProperty('storePassword')",
    "                keyAlias rbProps.getProperty('keyAlias')",
    "                keyPassword rbProps.getProperty('keyPassword')",
    '            }',
    '            gradle.taskGraph.whenReady { graph ->',
    "                if (!rbFile.isFile() && graph.allTasks.any { it.name.toLowerCase().contains('release') }) {",
    '                    throw new GradleException("Release signing properties not found at ${rbPath} (set RB_SIGNING_PROPERTIES or restore app/credentials)")',
    '                }',
    '            }',
    '        }',
    `        ${END}`,
    '',
  ].join('\n');
  const at = configs.index + configs[0].length;
  let out = `${gradle.slice(0, at)}${block}${gradle.slice(at)}`;

  // The release *build type*: the first `signingConfig signingConfigs.debug` inside `buildTypes { … release {`.
  const buildTypes = out.indexOf('buildTypes {');
  if (buildTypes < 0) throw new Error('withInternalSigning: `buildTypes {` not found in android/app/build.gradle');
  const releaseRe = /\n(\s*)release\s*\{/g;
  releaseRe.lastIndex = buildTypes;
  const release = releaseRe.exec(out);
  if (!release) throw new Error('withInternalSigning: `release {` build type not found in android/app/build.gradle');
  const bodyStart = release.index + release[0].length;
  const target = 'signingConfig signingConfigs.debug';
  const t = out.indexOf(target, bodyStart);
  if (t < 0 || out.slice(bodyStart, t).includes('}')) {
    throw new Error('withInternalSigning: the release build type no longer uses `signingConfig signingConfigs.debug`; check the template');
  }
  out = `${out.slice(0, t)}signingConfig signingConfigs.release ${BUILD_TYPE_MARK}${out.slice(t + target.length)}`;
  return out;
}

/** @type {import('expo/config-plugins').ConfigPlugin} */
const withInternalSigning = (config) =>
  withAppBuildGradle(config, (c) => {
    if (c.modResults.language !== 'groovy') {
      throw new Error('withInternalSigning: android/app/build.gradle must be Groovy');
    }
    c.modResults.contents = applyInternalSigning(c.modResults.contents);
    return c;
  });

module.exports = withInternalSigning;
module.exports.default = withInternalSigning;
module.exports.applyInternalSigning = applyInternalSigning;
