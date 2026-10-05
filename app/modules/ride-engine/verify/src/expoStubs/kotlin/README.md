Hand-written stubs of the Expo Modules API surface that `RideEngineModule.kt` uses, copied in shape from
`expo-modules-core@57.0.20` (`android/src/main/java/expo/modules/...`). They exist only so `verify/` can typecheck the
module without the Android SDK / React Native; the real classes are used in the app build (CI). Keep the signatures in
sync if the module starts using more of the API.
