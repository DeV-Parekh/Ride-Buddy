import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// Source sets (all compiled from ../android/src, nothing is copied):
//  main        engine code without Android types (logic/, record/, session/, obd/ except obd/ble) — compiled and unit-tested
//  sim         core's deterministic ride simulator (core/src/commonTest/.../sim), for end-to-end engine tests
//  test        ../android/src/test (the same JUnit tests CI runs as :ride-engine:testReleaseUnitTest) + src/test/kotlin
//  android     the Android-dependent engine code, typechecked against Robolectric's android-all (API 35) — not run
//  expo        RideEngineModule.kt, typechecked against hand-written stubs of the Expo Modules API it uses (src/expoStubs)
//  replay      `gradle replay -Pdir=<folder of .rbr files>`: replays a recorded ride with the current core, prints the result
plugins {
    kotlin("jvm") version "2.2.21"
}

val coreVersion = "0.1.0"
val engineSrc = file("../android/src/main/java")
val engineTestSrc = file("../android/src/test/java")
val coreSimSrc = file("../../../../core/src/commonTest/kotlin/app/ridebuddy/core/sim")
val androidAll = "org.robolectric:android-all:15-robolectric-13954326"

val purePackages = listOf(
    "app/ridebuddy/engine/logic/**",
    "app/ridebuddy/engine/record/**",
    "app/ridebuddy/engine/session/**",
    "app/ridebuddy/engine/obd/*.kt",
    "app/ridebuddy/engine/drill/**",
    "app/ridebuddy/engine/voice/VoicePolicy.kt",
)
val expoFiles = listOf("app/ridebuddy/engine/RideEngineModule.kt")

kotlin {
    jvmToolchain(21)
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
        allWarningsAsErrors.set(false)
    }
}

sourceSets {
    main {
        kotlin.setSrcDirs(listOf(engineSrc))
        kotlin.include(purePackages)
        java.setSrcDirs(emptyList<File>())
        resources.setSrcDirs(emptyList<File>())
    }
    create("sim") {
        kotlin.setSrcDirs(listOf(coreSimSrc))
        kotlin.exclude("SimEval.kt") // uses core internals (accuracy evaluation); not needed here
        java.setSrcDirs(emptyList<File>())
    }
    test {
        kotlin.setSrcDirs(listOf(engineTestSrc, file("src/test/kotlin")))
        java.setSrcDirs(emptyList<File>())
        compileClasspath += sourceSets["sim"].output
        runtimeClasspath += sourceSets["sim"].output
    }
    create("android") {
        kotlin.setSrcDirs(listOf(engineSrc))
        kotlin.exclude(purePackages + expoFiles)
        java.setSrcDirs(emptyList<File>())
        compileClasspath += sourceSets.main.get().output
    }
    create("expo") {
        kotlin.setSrcDirs(listOf(engineSrc, file("src/expoStubs/kotlin")))
        kotlin.include(expoFiles + listOf("expo/**"))
        java.setSrcDirs(emptyList<File>())
        compileClasspath += sourceSets.main.get().output + sourceSets["android"].output
    }
    // minSdk floor check: the same Android sources against API 29 (Android 10). Errors here must all be behind
    // `Build.VERSION.SDK_INT` guards; `gradle apiFloorReport` lists them (it does not fail the build).
    create("api29") {
        kotlin.setSrcDirs(listOf(engineSrc))
        kotlin.exclude(purePackages + expoFiles)
        java.setSrcDirs(emptyList<File>())
        compileClasspath += sourceSets.main.get().output
    }
    create("replay") {
        kotlin.setSrcDirs(listOf(file("src/replay/kotlin")))
        java.setSrcDirs(emptyList<File>())
        compileClasspath += sourceSets.main.get().output
        runtimeClasspath += sourceSets.main.get().output
    }
}

dependencies {
    implementation("app.ridebuddy:ridebuddy-core-jvm:$coreVersion")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")

    "simImplementation"("app.ridebuddy:ridebuddy-core-jvm:$coreVersion")

    testImplementation("junit:junit:4.13.2")

    "androidCompileOnly"(androidAll)
    "androidImplementation"("app.ridebuddy:ridebuddy-core-jvm:$coreVersion")
    "androidImplementation"("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
    "androidImplementation"("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")

    "api29CompileOnly"("org.robolectric:android-all:10-robolectric-5803371")
    "api29Implementation"("app.ridebuddy:ridebuddy-core-jvm:$coreVersion")
    "api29Implementation"("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
    "api29Implementation"("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")

    "expoCompileOnly"(androidAll)
    "expoImplementation"("app.ridebuddy:ridebuddy-core-jvm:$coreVersion")
    "expoImplementation"("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
    "expoImplementation"("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")

    "replayImplementation"("app.ridebuddy:ridebuddy-core-jvm:$coreVersion")
    "replayImplementation"("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
}

// The Android-free engine code and its tests compile against the JDK 17 API (not just 17 bytecode), like core: JDK 21-only
// methods (e.g. List.addLast) would throw NoSuchMethodError on JDK 17 and on Android before API 35.
tasks.named<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>("compileKotlin") { compilerOptions.freeCompilerArgs.add("-Xjdk-release=17") }
tasks.named<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>("compileTestKotlin") { compilerOptions.freeCompilerArgs.add("-Xjdk-release=17") }

// Java bytecode level matches the Kotlin target (17, what the Android build uses).
tasks.withType<JavaCompile>().configureEach { options.release.set(17) }

tasks.test {
    useJUnit()
    maxHeapSize = "2g"
    testLogging {
        events("failed")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}

val typecheckAndroid by tasks.registering {
    group = "verification"
    description = "Compiles the Android-dependent engine code against android-all (API 35) and the Expo module against stubs."
    dependsOn("compileAndroidKotlin", "compileExpoKotlin")
}

tasks.check { dependsOn(typecheckAndroid) }

tasks.register("apiFloorReport") {
    group = "verification"
    description = "Compiles the Android code against API 29 and lists what is missing there (review: each must be version-guarded)."
    doLast {
        val result = project.providers.exec {
            commandLine(File(gradle.gradleHomeDir, "bin/gradle").path, "-p", projectDir.path, "compileApi29Kotlin", "--console=plain", "--continue")
            isIgnoreExitValue = true
        }
        // Kotlin compile errors are printed on stderr by Gradle.
        val text = result.standardOutput.asText.get() + "\n" + result.standardError.asText.get()
        val errors = text.lines().filter { it.startsWith("e: ") }.distinct()
        println(errors.joinToString("\n").ifEmpty { "no API-29 compile errors" })
    }
}

tasks.register<JavaExec>("replay") {
    group = "verification"
    description = "Replays the .rbr segments in -Pdir=<folder> with the current core and prints the RideResult envelope."
    classpath = sourceSets["replay"].runtimeClasspath
    mainClass.set("app.ridebuddy.engine.verify.ReplayMainKt")
    maxHeapSize = "512m"
    args(providers.gradleProperty("dir").orElse("").get())
}
