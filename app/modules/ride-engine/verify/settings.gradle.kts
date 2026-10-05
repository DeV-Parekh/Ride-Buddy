// Local verification of the ride-engine Kotlin without the Android SDK (docs/research/engine.md R6, PHASE2_PLAN §5.1).
// NOT part of the app build. Run with the system Gradle (8.14): `gradle -p app/modules/ride-engine/verify check`.
pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
}

dependencyResolutionManagement {
    repositories {
        mavenCentral()
        maven {
            url = uri(file("../../../../core/build/engine-repo"))
            content { includeGroup("app.ridebuddy") }
        }
    }
}

rootProject.name = "ride-engine-verify"
