import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    kotlin("multiplatform") version "2.2.21"
    kotlin("plugin.serialization") version "2.2.21"
    `maven-publish`
}

group = "app.ridebuddy"
version = "0.1.0"

kotlin {
    jvmToolchain(21)
    jvm {
        // The Android app build (React Native Gradle plugin) compiles every module for Java 17 and Kotlin refuses to
        // inline bytecode of a newer target, so the jar the engine consumes must be JVM 17 bytecode (PHASE2_PLAN D5).
        compilerOptions {
            jvmTarget.set(JvmTarget.JVM_17)
            // Compile against the JDK 17 *API*, not only JDK 17 bytecode: with the JDK 21 API, Kotlin binds e.g.
            // `ArrayList.addLast` to JDK 21's SequencedCollection method, which does not exist on JDK 17 or on Android
            // before API 35 (NoSuchMethodError at runtime; found by the engine's unit tests in CI).
            freeCompilerArgs.add("-Xjdk-release=17")
        }
    }

    sourceSets {
        commonMain.dependencies {
            implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
        }
        commonTest.dependencies {
            implementation(kotlin("test"))
        }
    }
}

// Java bytecode level follows the Kotlin target (there are no Java sources today; this keeps the two consistent).
tasks.withType<JavaCompile>().configureEach {
    options.release.set(17)
}

// `./gradlew publishAllPublicationsToEngineLocalRepository` writes app.ridebuddy:ridebuddy-core-jvm:<version> to a
// file repository that the Android engine module (app/modules/ride-engine) consumes (PHASE2_PLAN D5, §4.2).
publishing {
    repositories {
        maven {
            name = "engineLocal"
            url = uri(layout.buildDirectory.dir("engine-repo"))
        }
    }
}

tasks.withType<Test>().configureEach {
    useJUnitPlatform()
    maxHeapSize = "3g"
    testLogging {
        events("failed")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}
