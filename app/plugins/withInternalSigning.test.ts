/* The internal-signing config plugin against the exact android/app/build.gradle of the Expo SDK 57 template
   (expo-template-bare-minimum@57.0.28, copied to __fixtures__). */
import fs from 'node:fs';
import path from 'node:path';

interface SigningPlugin {
  applyInternalSigning: (gradle: string) => string;
}

const { applyInternalSigning } = require('./withInternalSigning') as SigningPlugin;
const template = fs.readFileSync(path.join(__dirname, '__fixtures__', 'sdk57-app.build.gradle'), 'utf8');

function buildTypeBody(gradle: string, name: string): string {
  const start = gradle.indexOf('buildTypes {');
  const open = gradle.indexOf(`${name} {`, start);
  return gradle.slice(open, gradle.indexOf('}', open));
}

describe('withInternalSigning', () => {
  it('adds a release signing config that reads the committed properties', () => {
    const out = applyInternalSigning(template);
    expect(out).toContain('release {\n            def rbPath = System.getenv("RB_SIGNING_PROPERTIES")');
    expect(out).toContain('${rootDir}/../credentials/internal-test.properties');
    expect(out).toContain("storeFile new File(rbFile.parentFile, rbProps.getProperty('storeFile'))");
    expect(out).toContain('throw new GradleException');
  });

  it('signs only the release build type with the release key', () => {
    const out = applyInternalSigning(template);
    expect(buildTypeBody(out, 'release')).toContain('signingConfig signingConfigs.release');
    expect(buildTypeBody(out, 'release')).not.toContain('signingConfigs.debug');
    expect(buildTypeBody(out, 'debug')).toContain('signingConfig signingConfigs.debug');
    // the debug signing config itself is untouched
    expect(out).toContain("storeFile file('debug.keystore')");
  });

  it('is idempotent', () => {
    const once = applyInternalSigning(template);
    expect(applyInternalSigning(once)).toBe(once);
  });

  it('fails loudly when the template changed', () => {
    expect(() => applyInternalSigning(template.replace('signingConfigs {', 'signing {'))).toThrow(/signingConfigs/);
    const noDebugInRelease = template.replace(
      /(release \{\n[^}]*?)signingConfig signingConfigs\.debug/,
      '$1signingConfig signingConfigs.other',
    );
    expect(noDebugInRelease).not.toBe(template);
    expect(() => applyInternalSigning(noDebugInRelease)).toThrow(/release build type/);
  });
});
