package app.ridebuddy.engine.verify

import app.ridebuddy.core.model.DeviceInfo
import app.ridebuddy.core.rbr.RbrDevice
import app.ridebuddy.core.rbr.RbrReader
import app.ridebuddy.core.rbr.ReplayRunner
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sim.RideSimulator
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.SimEventType
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimSink
import app.ridebuddy.engine.logic.CrashAlarm
import app.ridebuddy.engine.logic.FeatureFlags
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.StartRideOptions
import app.ridebuddy.engine.record.IoWriter
import app.ridebuddy.engine.record.RideStore
import app.ridebuddy.engine.session.FakeHost
import app.ridebuddy.engine.session.RideRecovery
import app.ridebuddy.engine.session.RideSession
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

/**
 * The crash alarm end to end on core's simulator (docs/research/engine.md §15): a simulated fall raises the alarm, an
 * unanswered countdown sends one SOS, the SOS is recorded (`sos_sent` → `summary.events.sosSent`) and the phone's result
 * still equals a replay of its files. A normal ride never raises it. The engine only reads core's crash state.
 */
class CrashAlarmRideTest {
    private val options = SimOptions(placement = SimPlacement.THIGH)
    private val device = DeviceInfo("Xiaomi", "22101320I", "android", "15", "0.2.0-sim", "0.2.0", app.ridebuddy.core.CORE_VERSION)

    private fun contract(json: String): String {
        val o = Json.parseToJsonElement(json) as JsonObject
        return listOf("summary", "corners", "style", "extras", "routeGeoJson").joinToString("\n") { o[it].toString() }
    }

    /** Feeds the session and runs the engine's 1 Hz crash loop against the simulated clock (ms = boot ns / 1e6). */
    private class Feed(val session: RideSession, val host: FakeHost, val alarm: CrashAlarm, val armed: Boolean) : SimSink {
        private var lastTick = Long.MIN_VALUE
        private var lastPoll = Long.MIN_VALUE
        val actions = ArrayList<Pair<Long, CrashAlarm.Action>>()
        override fun onAccel(s: AccelSample) = session.onAccel(s)
        override fun onGyro(s: GyroSample) = session.onGyro(s)
        override fun onGnss(f: GnssFix) = session.onGnss(f)
        override fun onClock(nowNs: Long) {
            host.nowNs = maxOf(host.nowNs, nowNs)
            if (lastPoll == Long.MIN_VALUE || nowNs - lastPoll >= 100_000_000L) {
                lastPoll = nowNs
                session.poll(emit = false)
            }
            if (lastTick == Long.MIN_VALUE || nowNs - lastTick >= 1_000_000_000L) {
                lastTick = nowNs
                session.tick()
                val st = if (armed) session.crashStatus() else null
                val input = st?.let { CrashAlarm.CrashInput(it.state.name == "COUNTDOWN" || it.state.name == "ALERT", it.event?.tNs, it.state.name) }
                for (a in alarm.tick(nowNs / 1_000_000L, input)) {
                    actions.add(nowNs to a)
                    if (a is CrashAlarm.Action.StartAlarm) session.event("crash_candidate", mapOf("trigger" to "sim"))
                    if (a == CrashAlarm.Action.SendSos) {
                        session.noteSosSent()
                        alarm.onSosResult(2, 0, composer = false)
                    }
                }
            }
        }
    }

    private fun run(route: app.ridebuddy.core.sim.Route, id: String, armed: Boolean, check: (Feed, String, String) -> Unit) {
        val dir = Files.createTempDirectory("rb-crash").toFile()
        val io = IoWriter { what, t -> throw AssertionError("$what: $t") }
        try {
            val store = RideStore(dir)
            val host = FakeHost(options.t0Ns - 1_000_000_000L, options.bootToUtcNs)
            val opts = StartRideOptions(null, null, true, null, false, FeatureFlags(crashDetection = armed), 5)
            val session = RideSession.start(
                id, opts, host.nowNs, host.utcMs(), 3, "Asia/Kolkata", device, RbrDevice("Xiaomi", "22101320I", "android", "15", 35),
                emptyList(), 16 * 9.80665, null, J.obj(), store, io, host,
            )
            val feed = Feed(session, host, CrashAlarm(), armed)
            RideSimulator(route, options, 5).run(feed)
            val f = RideRecovery.finish(session.stop()!!, store) { host.utcMs() }
            val replayed = ReplayRunner.restore(store.segmentFiles(id), store.readJournal(id)!!.rideConfig()).finish()
            val events = store.segmentFiles(id).flatMap { s -> RbrReader.read(s.readBytes()).events.map { e -> e.toString() } }.joinToString("\n")
            assertEquals(contract(f.json), contract(RideRecovery.envelope(replayed, false)))
            check(feed, f.json, events)
        } finally {
            io.shutdown()
            dir.deleteRecursively()
        }
    }

    @Test
    fun aSimulatedFallRaisesTheAlarmAndAnUnansweredCountdownSendsOneSos() {
        val route = RouteBuilder().stop(8.0).speedTo(50 / 3.6, 2.0, 0.6).straight(10.0).straight(20.0).event(SimEventType.CRASH_HIGHSIDE).straight(90.0).build()
        run(route, "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8f01", armed = true) { feed, json, events ->
            val starts = feed.actions.filter { it.second is CrashAlarm.Action.StartAlarm }
            val sos = feed.actions.filter { it.second == CrashAlarm.Action.SendSos }
            assertEquals(1, starts.size)
            assertEquals(1, sos.size)
            val countdownS = (sos.single().first - starts.single().first) / 1e9
            assertTrue("countdown $countdownS s", countdownS in 29.5..31.5)
            val summary = J.parseObject(json)["summary"] as JsonObject
            val ev = summary["events"] as JsonObject
            assertEquals("true", ev["sosSent"].toString())
            assertEquals("1", ev["crashCandidates"].toString())
            assertTrue(events, events.contains("sos_sent") && events.contains("crash_candidate"))
        }
    }

    @Test
    fun withTheFlagOffNothingIsReadOrRecorded() {
        val route = RouteBuilder().stop(8.0).speedTo(50 / 3.6, 2.0, 0.6).straight(10.0).straight(20.0).event(SimEventType.CRASH_HIGHSIDE).straight(60.0).build()
        run(route, "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8f02", armed = false) { feed, json, events ->
            assertTrue(feed.actions.isEmpty())
            val ev = (J.parseObject(json)["summary"] as JsonObject)["events"] as JsonObject
            assertEquals("false", ev["sosSent"].toString())
            assertFalse(events.contains("sos_sent") || events.contains("crash_candidate"))
        }
    }

    @Test
    fun potholesAndAHardStopNeverRaiseIt() {
        val route = RouteBuilder().stop(8.0).speedTo(60 / 3.6, 2.0, 0.6).straight(10.0).straight(60.0).event(SimEventType.POTHOLE, magnitude = 4.0).straight(20.0)
            .event(SimEventType.SPEED_BREAKER, magnitude = 1.5).straight(20.0).speedTo(0.0, 8.5, 0.3).stop(45.0).build()
        run(route, "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8f03", armed = true) { feed, _, _ ->
            assertTrue(feed.actions.toString(), feed.actions.isEmpty())
        }
        assertNotNull(route)
    }
}
