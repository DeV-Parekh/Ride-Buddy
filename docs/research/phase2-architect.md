# Phase 2 architect research note (2026-10-05)

Purpose: this note records the version and platform facts behind `docs/PHASE2_PLAN.md`, how each was checked, and what is still unverified.

## Method

`npm view`/`npm pack` against the npm registry were run directly from this machine (registry reachable). The tarballs were unpacked in the scratchpad and the files read. Web search was used for platform rules. developer.android.com pages came back only as search snippets, marked "snippet".

## Findings

| Fact | Evidence |
|---|---|
| Latest stable Expo SDK is **57** (`expo@57.0.26`, dist-tag `latest`, published 2026-06-30). SDK 55 was published 2026-02-25 and SDK 56 on 2026-05-20. SDK 58 exists only as `canary` (`58.0.0-canary-…`) and as the `next` tag of `expo-template-bare-minimum` | `npm view expo dist-tags`, `npm view expo time` |
| SDK 57 pins `react-native 0.86.3`, `react 19.2.3`, `react-native-maps 1.27.2`, `@shopify/react-native-skia 2.6.2`, `react-native-reanimated 4.5.1`, `react-native-worklets 0.10.1`, `react-native-gesture-handler ~2.32.0`, `@sentry/react-native ~7.11.0`, `expo-sqlite ~57.0.3`, `expo-router ~57.0.24`, `jest-expo ~57.0.5` | `expo@57.0.26/bundledNativeModules.json` |
| The SDK 57 bare template uses the Gradle wrapper **9.3.1**, `newArchEnabled=true` and `hermesEnabled=true` | `expo-template-bare-minimum@57.0.28/android/*` |
| The RN 0.86 version catalog lists AGP 8.12.0, Kotlin 2.1.20, compileSdk/targetSdk 36, minSdk 24, NDK 27.1.12297006, build-tools 36.0.0 | `react-native@0.86.3/gradle/libs.versions.toml`, `@react-native/gradle-plugin@0.86.3` |
| The Expo root-project plugin takes `kotlinVersion` from the version catalog or the gradle properties (which `expo-build-properties` `android.kotlinVersion` sets). Its KSP lookup supports 2.1.20 … 2.2.21, plus any version ≥ 2.3.0 (KSP 2.3.7) | `expo-modules-autolinking@57.0.13` `ExpoRootProjectPlugin.kt`, `KSPLookup.kt` |
| The SDK 55 release dropped the legacy architecture (New Architecture only) | Search snippets: [Expo SDK 55 release summary](https://releases.sh/release/rel_7qiiZugG5onxf_8XJ3aXq), [databear.com](https://databear.com/expo-sdk-55-features/) |
| react-native-maps supports Fabric in **1.26.1+** (RN ≥ 0.81.1). It ships an Expo config plugin (`app.plugin.js`) that writes `com.google.android.geo.API_KEY` from `androidGoogleMapsApiKey`, and removes it when the key is absent | Search snippet ([yarn package page](https://classic.yarnpkg.com/en/package/react-native-maps)); `react-native-maps@1.27.2/plugin/build/android.js` |
| victory-native 42.0.1 (modified 2026-08-31) has peer deps Skia `>=2.6.0 <3`, Reanimated `>=3.19.1` and Gesture Handler `>=2`, so it is compatible with the SDK 57 pins | `npm view victory-native@42.0.1 peerDependencies` |
| Android 12+ cannot start an FGS from the background except in listed cases. A FGS that needs while-in-use permissions (location) cannot be created from the background even with an exemption, unless the app holds `ACCESS_BACKGROUND_LOCATION`. An FGS started from the background on Android 11+ gets no location without it | Snippets: [Android 12 FGS restrictions](https://developer.android.com/about/versions/12/foreground-services), [Android 14 FGS types](https://developer.android.google.cn/about/versions/14/changes/fgs-types-required) |
| The MIUI/HyperOS autostart screen is `com.miui.securitycenter/com.miui.permcenter.autostart.AutoStartManagementActivity` | Forum snippets: [b4x.com thread](https://www.b4x.com/android/forum/threads/open-auto-start-page.129180/) |

## Unverified (handled defensively in the plan)

- **START_STICKY restart behaviour.** Whether a sticky restart of a location FGS from the background is allowed on HyperOS / Android 14–15 is not documented in the snippets found. The plan handles both outcomes and measures it in field tests F3 and F4.
- **OEM battery-settings components.** The components other than MIUI autostart (MIUI powerkeeper, Samsung lool, ColorOS safecenter, Vivo permission manager) come from community sources and may have changed. Each launch is attempted with a fallback.
- **D8 and core's bytecode.** Whether D8 in AGP 8.12 accepts Java 21 class files was not verified. The plan avoids the question by compiling core's jvm target to JVM 17 bytecode.
- **Kotlin 2.2.21 with RN 0.86 / Expo 57 module builds.** This combination is not verified locally, because there is no Android SDK on this machine. The fallback is in PHASE2_PLAN §6.3.
