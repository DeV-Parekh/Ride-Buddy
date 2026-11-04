package app.ridebuddy.engine.verify

import app.ridebuddy.core.model.DeviceInfo
import app.ridebuddy.core.model.LiveBraking
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.core.model.MotionState
import app.ridebuddy.core.model.RecordingState
import app.ridebuddy.core.rbr.RbrDevice
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sim.RideSimulator
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimSink
import app.ridebuddy.engine.drill.BrakingDrillCall
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.logic.FeatureFlags
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.StartRideOptions
import app.ridebuddy.engine.logic.arr
import app.ridebuddy.engine.logic.bool
import app.ridebuddy.engine.record.IoWriter
import app.ridebuddy.engine.record.RideStore
import app.ridebuddy.engine.session.FakeHost
import app.ridebuddy.engine.session.RideRecovery
import app.ridebuddy.engine.session.RideSession
import app.ridebuddy.engine.voice.Delivery
import app.ridebuddy.engine.voice.PromptKind
import app.ridebuddy.engine.voice.VoiceMode
import app.ridebuddy.engine.voice.VoicePolicy
import app.ridebuddy.engine.voice.VoiceSettings
import app.ridebuddy.engine.voice.VoiceState
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

/** Feature A5 `analyzeBrakingDrill` through the engine's own recording and replay, and the A6 break/voice policy. */
class DrillAndVoiceTest {
    private val options = SimOptions(placement = SimPlacement.THIGH)
    private val device = DeviceInfo("Xiaomi", "22101320I", "android", "15", "0.2.0-sim", "0.2.0", app.ridebuddy.core.CORE_VERSION)
    private val opts = StartRideOptions(null, null, true, null, true, FeatureFlags(), 5)

    private class Feed(val session: RideSession, val host: FakeHost) : SimSink {
        private var lastTick = Long.MIN_VALUE
        private var lastPoll = Long.MIN_VALUE
        override fun onAccel(s: AccelSample) { session.onAccel(s) }
        override fun onGyro(s: GyroSample) { session.onGyro(s) }
        override fun onGnss(f: GnssFix) { session.onGnss(f) }
        override fun onClock(nowNs: Long) {
            host.nowNs = maxOf(host.nowNs, nowNs)
            if (lastPoll == Long.MIN_VALUE || nowNs - lastPoll >= 100_000_000L) {
                lastPoll = nowNs
                session.poll(emit = false)
            }
            if (lastTick == Long.MIN_VALUE || nowNs - lastTick >= 1_000_000_000L) {
                lastTick = nowNs
                session.tick()
            }
        }
    }

    private fun drillRoute() = RouteBuilder().stop(8.0).apply {
        repeat(3) { speedTo(7.0, 1.5, 0.6).straight(12.0).speedTo(0.0, 1.8, 0.5).stop(5.0) }
        listOf(3.0, 3.5, 4.0, 3.2).forEach { a -> speedTo(30 / 3.6, 2.0, 0.6).straight(3.0).speedTo(0.0, a, 0.5).stop(6.0) }
    }.build()

    @Test
    fun analyzeBrakingDrillReplaysAFinishedDrillRideAndRejectsBadCalls() {
        val dir = Files.createTempDirectory("rb-drill").toFile()
        val io = IoWriter { what, t -> throw AssertionError("$what: $t") }
        try {
            val store = RideStore(dir)
            val rideId = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8d01"
            val host = FakeHost(options.t0Ns - 1_000_000_000L, options.bootToUtcNs)
            val session = RideSession.start(
                rideId, opts, host.nowNs, host.utcMs(), 3, "Asia/Kolkata", device, RbrDevice("Xiaomi", "22101320I", "android", "15", 35),
                emptyList(), 16 * 9.80665, null, J.obj(), store, io, host,
            )
            RideSimulator(drillRoute(), options, 5).run(Feed(session, host))
            val optionsJson = """{"targetSpeedMps":8.333,"phonePosition":"TROUSER_POCKET"}"""
            // Still recording: refused (the journal is open).
            assertEquals(ErrorCode.INVALID_ARGUMENT, codeOf { BrakingDrillCall.analyze(store, rideId, optionsJson) })
            val f = RideRecovery.finish(session.stop()!!, store) { host.utcMs() }
            io.drain()
            assertTrue(J.parseObject(f.json).bool("selfTest") == true)

            val result = J.parseObject(BrakingDrillCall.analyze(store, rideId, optionsJson))
            val reps = result.arr("reps")!!
            assertTrue("reps ${reps.size}: $result", reps.size >= 4)
            assertEquals(false, result.bool("overSpeedCap"))
            assertNotNull(result["consistency"] as? JsonObject)
            // The committed sample the TS schema test parses (shape-checked; RB_UPDATE_FIXTURES=1 rewrites it).
            val fixture = generateSequence(java.io.File("").absoluteFile) { it.parentFile }.first { java.io.File(it, "docs/CONTRACTS.md").exists() }
                .let { java.io.File(it, "app/modules/ride-engine/src/__tests__/fixtures/braking-drill.json") }
            if (System.getenv("RB_UPDATE_FIXTURES") == "1" || !fixture.isFile) fixture.writeText(result.toString() + "\n")
            assertEquals(shape(J.parseObject(fixture.readText())), shape(result))
            // Read-only: a second call gives the same answer and the stored result is untouched.
            assertEquals(result, J.parseObject(BrakingDrillCall.analyze(store, rideId, optionsJson)))
            assertEquals(f.json, store.readResult(rideId))

            assertEquals(ErrorCode.INVALID_ARGUMENT, codeOf { BrakingDrillCall.analyze(store, rideId, "[1]") })
            assertEquals(ErrorCode.INVALID_ARGUMENT, codeOf { BrakingDrillCall.analyze(store, rideId, """{"targetSpeedMps":20}""") })
            assertEquals(ErrorCode.NOT_FOUND, codeOf { BrakingDrillCall.analyze(store, "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8d02", optionsJson) })
        } finally {
            io.shutdown()
            dir.deleteRecursively()
        }
    }

    private fun shape(e: kotlinx.serialization.json.JsonElement?): Any? = when (e) {
        is JsonObject -> e.mapValues { shape(it.value) }.toSortedMap()
        is kotlinx.serialization.json.JsonArray -> e.firstOrNull()?.let { listOf(shape(it)) } ?: emptyList<Any>()
        else -> "v"
    }

    private fun codeOf(block: () -> Unit): ErrorCode? = try {
        block()
        null
    } catch (e: EngineException) {
        e.code
    }

    // ------------------------------------------------------------------------------------------------ A6 policy

    private val base: LiveMetrics by lazy {
        val r = SimHarness.run(RouteBuilder().stop(5.0).speedTo(8.0, 1.5, 0.6).straight(20.0).build(), options, 1, livePollHz = 1.0)
        r.live.last()
    }

    private val rideId get() = base.rideId

    /** Drives the policy 1 s per tick through [plan] (moving or stopped minutes); returns (minute of moving time, prompt). */
    private class Clock(var utcMs: Long = 1_760_000_000_000L, var movingS: Double = 0.0)

    private fun live(c: Clock, moving: Boolean, braking: Boolean = false, paused: Boolean = false) = base.copy(
        motion = if (moving) MotionState.MOVING else MotionState.STOPPED,
        state = if (paused) RecordingState.PAUSED else RecordingState.RECORDING,
        movingTimeS = c.movingS,
        braking = LiveBraking(braking, false),
        corner = null,
    )

    private fun runFor(
        policy: VoicePolicy, c: Clock, seconds: Int, moving: Boolean, settings: VoiceSettings,
        braking: Boolean = false, paused: Boolean = false, out: MutableList<Pair<Double, app.ridebuddy.engine.voice.Prompt>>,
    ) {
        repeat(seconds) {
            c.utcMs += 1000
            if (moving) c.movingS += 1.0
            policy.onTick(live(c, moving, braking, paused), c.utcMs, settings)?.let { out.add(c.movingS to it) }
        }
    }

    @Test
    fun breakReminderIsATimeRuleThatOnlyALongStopResets() {
        val s = VoiceSettings()
        val persisted = ArrayList<VoiceState>()
        val policy = VoicePolicy(VoiceState(rideId)) { persisted.add(it) }
        val c = Clock()
        val out = ArrayList<Pair<Double, app.ridebuddy.engine.voice.Prompt>>()
        runFor(policy, c, 100 * 60, true, s, out = out)
        runFor(policy, c, 5 * 60, false, s, out = out) // a 5 min stop is not a break
        runFor(policy, c, 25 * 60, true, s, out = out)
        assertEquals(1, out.size)
        val (at, first) = out.single()
        assertEquals(120 * 60.0, at, 1.0)
        assertEquals(PromptKind.BREAK, first.kind)
        assertEquals(Delivery.NOTIFICATION, first.delivery) // voice off by default
        assertTrue(first.body.contains("Time rule") && first.body.contains("not a fatigue measurement"))
        assertFalse(first.speech.contains("km/h") || first.speech.contains("speed", ignoreCase = true))
        // Repeats after 20 min of further riding, then a 12 min stop resets the timer.
        runFor(policy, c, 15 * 60, true, s, out = out)
        assertEquals(2, out.size)
        assertEquals(140 * 60.0, out[1].first, 1.0)
        runFor(policy, c, 12 * 60, false, s, out = out)
        runFor(policy, c, 119 * 60, true, s, out = out)
        assertEquals(2, out.size)
        runFor(policy, c, 2 * 60, true, s, out = out)
        assertEquals(3, out.size)
        assertTrue(persisted.any { it.movingAtBreakS > 0 })
    }

    @Test
    fun aRestartedServiceKeepsTheBreakTimerAndAUserPauseCountsAsAStop() {
        val s = VoiceSettings(breakIntervalMin = 60)
        var saved: VoiceState? = null
        val c = Clock()
        val out = ArrayList<Pair<Double, app.ridebuddy.engine.voice.Prompt>>()
        val first = VoicePolicy(VoiceState(rideId)) { saved = it }
        runFor(first, c, 61 * 60, true, s, out = out)
        assertEquals(1, out.size)
        // The service dies; the replacement restores the persisted state (as VoicePrompter does from voice-state.json).
        val restored = VoiceState.fromJson(J.parseObject(saved!!.toJson().toString()))!!
        val second = VoicePolicy(restored) { saved = it }
        runFor(second, c, 10 * 60, true, s, out = out)
        assertEquals("no repeat before 20 min after the last reminder", 1, out.size)
        runFor(second, c, 11 * 60, true, s, out = out)
        assertEquals(2, out.size)
        // A 15 min user pause (state PAUSED) is a break.
        runFor(second, c, 15 * 60, false, s, paused = true, out = out)
        runFor(second, c, 59 * 60, true, s, out = out)
        assertEquals(2, out.size)
    }

    @Test
    fun promptsWaitForACalmMomentAndNeverSpeakDuringHardBraking() {
        val s = VoiceSettings(breakIntervalMin = 60, voiceEnabled = true)
        val policy = VoicePolicy(VoiceState(rideId))
        val c = Clock()
        val out = ArrayList<Pair<Double, app.ridebuddy.engine.voice.Prompt>>()
        runFor(policy, c, 59 * 60 + 50, true, s, out = out)
        runFor(policy, c, 60, true, s, braking = true, out = out)
        assertTrue("nothing while braking", out.isEmpty())
        runFor(policy, c, 1, true, s, out = out)
        assertEquals(Delivery.SPEECH, out.single().second.delivery)

        // Braking without a calm second for 2 min: posted as a silent notification instead of speaking.
        val out2 = ArrayList<Pair<Double, app.ridebuddy.engine.voice.Prompt>>()
        val p3 = VoicePolicy(VoiceState(rideId))
        val c3 = Clock()
        runFor(p3, c3, 59 * 60 + 59, true, s, out = out2)
        runFor(p3, c3, 125, true, s, braking = true, out = out2)
        assertEquals(Delivery.SILENT_NOTIFICATION, out2.single().second.delivery)
    }

    @Test
    fun summariesAreSpokenOnlyWithVoiceAndNeverMentionSpeed() {
        val c = Clock()
        val out = ArrayList<Pair<Double, app.ridebuddy.engine.voice.Prompt>>()
        val off = VoicePolicy(VoiceState(rideId))
        runFor(off, c, 40 * 60, true, VoiceSettings(summaryEveryMin = 30), out = out)
        assertTrue(out.isEmpty())
        val on = VoicePolicy(VoiceState(rideId))
        runFor(on, Clock(), 40 * 60, true, VoiceSettings(voiceEnabled = true, summaryEveryMin = 30), out = out)
        val summary = out.single().second
        assertEquals(PromptKind.SUMMARY, summary.kind)
        assertTrue(summary.speech.startsWith("Riding time"))
        assertFalse(summary.speech.contains("speed", ignoreCase = true) || summary.speech.contains("per hour"))
        val sound = VoicePolicy(VoiceState(rideId))
        out.clear()
        runFor(sound, Clock(), 40 * 60, true, VoiceSettings(voiceEnabled = true, voiceMode = VoiceMode.SOUND_ONLY, summaryEveryMin = 30), out = out)
        assertTrue("sound-only mode has no spoken summary", out.isEmpty())
    }

    @Test
    fun settingsAreValidatedAndAStaleStateFileIsIgnored() {
        val ok = VoiceSettings.fromJson(J.parseObject("""{"breakIntervalMin":90,"voiceEnabled":true,"voiceMode":"SOUND_ONLY","summaryEveryMin":15,"units":"imperial"}"""))
        assertEquals(90, ok.breakIntervalMin)
        assertEquals(VoiceMode.SOUND_ONLY, ok.voiceMode)
        assertFalse(ok.metric)
        assertEquals(ok, VoiceSettings.fromJson(J.parseObject(ok.toJson().toString())))
        for (bad in listOf("""{"breakIntervalMin":30}""", """{"summaryEveryMin":7}""", """{"voiceMode":"LOUD"}""", """{"units":"furlongs"}""")) {
            assertTrue(bad, runCatching { VoiceSettings.fromJson(J.parseObject(bad)) }.isFailure)
        }
        assertEquals(VoiceSettings(), VoiceSettings.readOrDefault("not json"))
        assertTrue(VoiceSettings().breakReminderEnabled)
        assertFalse(VoiceSettings().voiceEnabled)
        val other = VoicePolicy(VoiceState("someone-else"))
        assertNull(other.onTick(base.copy(movingTimeS = 99_999.0), 1L, VoiceSettings(breakIntervalMin = 60)))
    }
}
