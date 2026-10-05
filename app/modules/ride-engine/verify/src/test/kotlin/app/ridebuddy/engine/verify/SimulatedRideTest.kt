package app.ridebuddy.engine.verify

import app.ridebuddy.core.model.DeviceInfo
import app.ridebuddy.core.rbr.RbrDevice
import app.ridebuddy.core.rbr.RbrReader
import app.ridebuddy.core.rbr.ReplayRunner
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sim.RideSimulator
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimSink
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
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

/**
 * The engine session driven by core's deterministic ride simulator (arrival-order delivery, late GNSS, IMU gaps,
 * pocket placement): longer rides with a segment rollover and a kill + recovery, checked against a replay.
 */
class SimulatedRideTest {
    private val options = SimOptions(placement = SimPlacement.THIGH)
    private val bootToUtc = options.bootToUtcNs
    private val device = DeviceInfo("Xiaomi", "22101320I", "android", "15", "0.2.0-sim", "0.2.0", app.ridebuddy.core.CORE_VERSION)
    private val opts = StartRideOptions(null, null, true, null, false, FeatureFlags(), 5)

    private fun contract(json: String): String {
        val o = Json.parseToJsonElement(json) as JsonObject
        return listOf("summary", "corners", "style", "extras", "routeGeoJson").joinToString("\n") { o[it].toString() }
    }

    private class Feed(var session: RideSession?, val host: FakeHost, val gate: (Long) -> Boolean) : SimSink {
        private var lastTick = Long.MIN_VALUE
        private var lastPoll = Long.MIN_VALUE
        override fun onAccel(s: AccelSample) { if (gate(s.tNs)) session?.onAccel(s) }
        override fun onGyro(s: GyroSample) { if (gate(s.tNs)) session?.onGyro(s) }
        override fun onGnss(f: GnssFix) { if (gate(f.tNs)) session?.onGnss(f) }
        override fun onClock(nowNs: Long) {
            host.nowNs = maxOf(host.nowNs, nowNs)
            val s = session ?: return
            if (lastPoll == Long.MIN_VALUE || nowNs - lastPoll >= 100_000_000L) {
                lastPoll = nowNs
                s.poll(emit = false)
            }
            if (lastTick == Long.MIN_VALUE || nowNs - lastTick >= 1_000_000_000L) {
                lastTick = nowNs
                s.tick()
            }
        }
    }

    @Test
    fun aThirtyFiveMinuteRideRollsOverAndEqualsItsReplay() {
        val dir = Files.createTempDirectory("rb-sim").toFile()
        val io = IoWriter { what, t -> throw AssertionError("$what: $t") }
        try {
            val store = RideStore(dir)
            val rideId = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8e01"
            val host = FakeHost(options.t0Ns - 1_000_000_000L, bootToUtc)
            val session = RideSession.start(
                rideId, opts, host.nowNs, host.utcMs(), 3, "Asia/Kolkata", device, RbrDevice("Xiaomi", "22101320I", "android", "15", 35),
                emptyList(), 16 * 9.80665, null, J.obj(), store, io, host,
            )
            val truth = RideSimulator(Scenarios.twisty(31, 100), options, 31).run(Feed(session, host) { true })
            assertTrue((truth.endNs - options.t0Ns) / 1e9 > 31 * 60)
            val f = RideRecovery.finish(session.stop()!!, store) { host.utcMs() }
            val replayed = ReplayRunner.restore(store.segmentFiles(rideId), store.readJournal(rideId)!!.rideConfig()).finish()
            assertEquals(contract(f.json), contract(RideRecovery.envelope(replayed, false)))
            val segs = store.segmentFiles(rideId).map { RbrReader.read(it.readBytes()) }
            assertEquals(listOf("SEGMENT_ROLLOVER", "USER_STOP"), segs.map { it.end!!.endReason })
            // `RB_EXPORT_RIDE=<dir>` keeps a copy of the ride folder (segments + ride.json + result.json) to try the
            // developer's `gradle replay -Pdir=<dir>` on it.
            System.getenv("RB_EXPORT_RIDE")?.let { target -> store.rideDir(rideId).copyRecursively(java.io.File(target), overwrite = true) }
            assertEquals(2, f.result.summary.rawSegments.count)
            assertTrue(f.result.corners.size > 50)
        } finally {
            io.shutdown()
            dir.deleteRecursively()
        }
    }

    @Test
    fun aKilledSimulatedRideRecoversAndEqualsItsReplay() {
        val dir = Files.createTempDirectory("rb-sim").toFile()
        var io = IoWriter { what, t -> throw AssertionError("$what: $t") }
        try {
            val store = RideStore(dir)
            val rideId = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8e02"
            val host = FakeHost(options.t0Ns - 1_000_000_000L, bootToUtc)
            val killAt = options.t0Ns + 300_000_000_000L
            val restartAt = killAt + 45_000_000_000L
            var restartFloor = Long.MAX_VALUE
            lateinit var feed: Feed
            var killed = false
            var recovered = false
            feed = Feed(null, host) { t ->
                if (!killed && t >= killAt) {
                    killed = true
                    io.drain()
                    io.shutdown()
                    io = IoWriter { what, e -> throw AssertionError("$what: $e") }
                    feed.session = null
                }
                if (killed && !recovered && t >= restartAt) {
                    recovered = true
                    host.nowNs = maxOf(host.nowNs, t)
                    val s = RideSession.beginRecovery(
                        store.readJournal(rideId)!!, "USER_RESUME", host.nowNs, host.utcMs(),
                        RbrDevice("Xiaomi", "22101320I", "android", "15", 35), emptyList(), store, io, host,
                    )
                    restartFloor = host.nowNs
                    s.completeRecovery(RideRecovery.restore(store, s.journal, s.recoveryBeforeIndex))
                    feed.session = s
                }
                !killed || (recovered && t >= restartFloor)
            }
            feed.session = RideSession.start(
                rideId, opts, host.nowNs, host.utcMs(), 3, "Asia/Kolkata", device, RbrDevice("Xiaomi", "22101320I", "android", "15", 35),
                emptyList(), 16 * 9.80665, null, J.obj(), store, io, host,
            )
            RideSimulator(Scenarios.twisty(32, 30), options, 32).run(feed)
            assertTrue(recovered)
            val f = RideRecovery.finish(feed.session!!.stop()!!, store) { host.utcMs() }
            val replayed = ReplayRunner.restore(store.segmentFiles(rideId), store.readJournal(rideId)!!.rideConfig()).finish()
            assertEquals(contract(f.json), contract(RideRecovery.envelope(replayed, false)))
            assertEquals(1, f.result.summary.dataQuality.serviceRestarts)
        } finally {
            io.shutdown()
            dir.deleteRecursively()
        }
    }
}
