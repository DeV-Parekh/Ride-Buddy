/* Tests for the ride-engine config plugin against the files the Expo SDK 57 template generates. */
interface ManifestShape {
  manifest: {
    $: Record<string, string>;
    'uses-permission': { $: Record<string, string> }[];
    application: { $: Record<string, string> }[];
  };
}
interface PluginModule {
  (config: { name: string; slug: string }): { mods: { android: Record<string, unknown> } };
  addCoreRepository(gradle: string): string;
  addProcessGuard(src: string, language: string): string;
  applyManifest(manifest: ManifestShape): ManifestShape;
  PERMISSIONS: string[];
}

const plugin = require('./index') as PluginModule;

const ROOT_BUILD_GRADLE = `// Top-level build file where you can add configuration options common to all sub-projects/modules.

buildscript {
  repositories {
    google()
    mavenCentral()
  }
  dependencies {
    classpath('com.android.tools.build:gradle')
    classpath('com.facebook.react:react-native-gradle-plugin')
    classpath('org.jetbrains.kotlin:kotlin-gradle-plugin')
  }
}

allprojects {
  repositories {
    google()
    mavenCentral()
    maven { url 'https://www.jitpack.io' }
  }
}

apply plugin: "expo-root-project"
apply plugin: "com.facebook.react.rootproject"
`;

const MAIN_APPLICATION = `package com.ridebuddy.app

import android.app.Application
import android.content.res.Configuration

import expo.modules.ApplicationLifecycleDispatcher
import expo.modules.ExpoReactHostFactory

class MainApplication : Application(), ReactApplication {

  override fun onCreate() {
    super.onCreate()
    DefaultNewArchitectureEntryPoint.releaseLevel = try {
      ReleaseLevel.valueOf(BuildConfig.REACT_NATIVE_RELEASE_LEVEL.uppercase())
    } catch (e: IllegalArgumentException) {
      ReleaseLevel.STABLE
    }
    loadReactNative(this)
    ApplicationLifecycleDispatcher.onApplicationCreate(this)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    ApplicationLifecycleDispatcher.onConfigurationChanged(this, newConfig)
  }
}
`;

describe('ride-engine config plugin', () => {
  it('adds the core repository to allprojects once, before the other repositories', () => {
    const once = plugin.addCoreRepository(ROOT_BUILD_GRADLE);
    expect(plugin.addCoreRepository(once)).toBe(once);
    const all = once.slice(once.indexOf('allprojects'));
    expect(all.indexOf('core/build/engine-repo')).toBeLessThan(all.indexOf('google()'));
    expect(once).toContain('rootProject.file("../../core/build/engine-repo")');
    expect(once).toContain("includeGroup 'app.ridebuddy'");
    expect(once.match(/engine-repo/g)).toHaveLength(1);
    // The buildscript repositories are untouched.
    expect(once.slice(0, once.indexOf('allprojects'))).not.toContain('engine-repo');
    expect(() => plugin.addCoreRepository('buildscript {}')).toThrow(/allprojects/);
  });

  it('guards MainApplication.onCreate and onConfigurationChanged in the :engine process', () => {
    const once = plugin.addProcessGuard(MAIN_APPLICATION, 'kt');
    expect(plugin.addProcessGuard(once, 'kt')).toBe(once);
    const guard = 'if (android.app.Application.getProcessName().endsWith(":engine")) return';
    expect(once.split(guard)).toHaveLength(3);
    const onCreate = once.slice(once.indexOf('override fun onCreate'), once.indexOf('override fun onConfigurationChanged'));
    expect(onCreate.indexOf('super.onCreate()')).toBeLessThan(onCreate.indexOf(guard));
    expect(onCreate.indexOf(guard)).toBeLessThan(onCreate.indexOf('loadReactNative'));
    const onConfig = once.slice(once.indexOf('override fun onConfigurationChanged'));
    expect(onConfig.indexOf(guard)).toBeLessThan(onConfig.indexOf('ApplicationLifecycleDispatcher'));
    expect(() => plugin.addProcessGuard('class MainApplication', 'kt')).toThrow(/super\.onCreate/);
    expect(() => plugin.addProcessGuard(MAIN_APPLICATION, 'java')).toThrow(/Kotlin/);
  });

  it('sets largeHeap, allowBackup and the permissions in the app manifest', () => {
    const manifest = {
      manifest: {
        $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
        'uses-permission': [{ $: { 'android:name': 'android.permission.INTERNET' } }],
        application: [{ $: { 'android:name': '.MainApplication', 'android:allowBackup': 'true' } }],
      },
    };
    const out = plugin.applyManifest(manifest);
    const app = out.manifest.application[0]!.$;
    expect(app['android:largeHeap']).toBe('true');
    expect(app['android:allowBackup']).toBe('false');
    const names = out.manifest['uses-permission'].map((p) => p.$['android:name']);
    for (const p of plugin.PERMISSIONS) expect(names).toContain(p);
    expect(names).toContain('android.permission.INTERNET');
    plugin.applyManifest(out);
    expect(out.manifest['uses-permission'].map((p) => p.$['android:name'])).toEqual(names);
  });

  it('registers its mods on an Expo config', () => {
    const config = plugin({ name: 'Ride Buddy', slug: 'ride-buddy' });
    expect(Object.keys(config.mods.android).sort()).toEqual(['manifest', 'mainApplication', 'projectBuildGradle'].sort());
  });
});
