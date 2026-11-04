package app.ridebuddy.engine.session

import app.ridebuddy.core.CORE_VERSION
import app.ridebuddy.core.model.BikeGeometry
import app.ridebuddy.core.model.DeviceInfo
import app.ridebuddy.core.model.LeanClass
import app.ridebuddy.core.model.Placement
import app.ridebuddy.core.rbr.RbrDevice
import app.ridebuddy.core.rbr.RbrReader
import app.ridebuddy.core.rbr.ReplayRunner
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.SensorAccuracy
import app.ridebuddy.core.sensor.SensorAccuracyEvent
import app.ridebuddy.core.sensor.SensorKind
import app.ridebuddy.engine.logic.BikeOverride
import app.ridebuddy.engine.logic.EngineState
import app.ridebuddy.engine.logic.FeatureFlags
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.SegmentPolicy
import app.ridebuddy.engine.logic.StartRideOptions
import app.ridebuddy.engine.logic.WarningCode
import app.ridebuddy.engine.logic.bool
import app.ridebuddy.engine.logic.double
import app.ridebuddy.engine.logic.obj
import app.ridebuddy.engine.logic.str
import app.ridebuddy.engine.record.IoWriter
import app.ridebuddy.engine.record.JournalState
import app.ridebuddy.engine.record.RideJournal
import app.ridebuddy.engine.record.RideStore
import kotlinx.serialization.json.JsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import kotlin.math.cos
import kotlin.math.sin

/** Session behaviour on a synthetic ride (straight line at 12 m/s with a gentle weave): parity, pause, storage, journal. */
class RideSessionTest {
    private lateinit var dir: File
    private lateinit var io: IoWriter
    private lateinit var store: RideStore
    private val bootToUtc = 1_759_626_000_000_000_000L
    private val device = DeviceInfo("Xiaomi", "22101320I", "android", "15", "0.2.0-test", "0.2.0", CORE_VERSION)
    private val rbrDevice = RbrDevice("Xiaomi", "22101320I", "android", "15", 35)
    private val errors = ArrayList<String>()

    @Before
    fun setUp() {
        dir = Files.createTempDirectory("rb-session").toFile()
        io = IoWriter { what, t -> errors.add("$what: $t") }
        store = RideStore(dir)
    }

    @After
    fun tearDown() {
        io.shutdown()
        dir.deleteRecursively()
        assertEquals(emptyList<String>(), errors)
    }

    private fun options(selfTest: Boolean = false, placement: Placement? = null) =
        StartRideOptions(null, placement, true, null, selfTest, FeatureFlags(), 5)

    private fun start(host: FakeHost, id: String, opts: StartRideOptions = options(), policy: SegmentPolicy = SegmentPolicy()) =
        RideSession.start(id, opts, host.nowNs, host.utcMs(), 7, "Asia/Kolkata", device, rbrDevice, emptyList(), 78.5, null, J.obj(), store, io, host, policy)

    /** Drives [seconds] of synthetic riding from the host's current time: 200 Hz IMU, 1 Hz GNSS, tick 1 Hz, poll 10 Hz. */
    private fun ride(session: RideSession, host: FakeHost, seconds: Int, t0: Long = host.nowNs, onSecond: (Int) -> Unit = {}) {
        val lat0 = 13.0827
        val lon0 = 80.2707
        for (step in 0 until seconds * 200) {
            val t = t0 + step * 5_000_000L
            host.nowNs = t
            val s = (t - t0) / 1e9
            val yaw = 0.15 * sin(s / 3.0)
            session.onAccel(AccelSample(t, 0.4 * sin(s), 0.2 * cos(s), 9.81))
            session.onGyro(GyroSample(t, 0.0, 0.0, 0.05 * cos(s / 3.0)))
            if (step % 200 == 0) {
                val dist = 12.0 * s
                session.onGnss(
                    GnssFix(
                        tNs = t, utcMs = Math.floorDiv(t + bootToUtc, 1_000_000L), lat = lat0 + dist / 111_320.0 * cos(yaw),
                        lon = lon0 + dist / 108_000.0 * sin(yaw), altMslM = 12.0, hAccM = 3.0, speedMps = 12.0, speedAccMps = 0.3,
                        courseRad = yaw, satellitesUsed = 14,
                    ),
                )
                session.tick()
                onSecond(step / 200)
            }
            if (step % 20 == 0) session.poll(emit = true)
        }
    }

    private fun contract(json: String): String {
        val o = J.parseObject(json)
        return listOf("summary", "corners", "style", "extras", "routeGeoJson").joinToString("\n") { o[it].toString() }
    }

    private fun replayed(id: String) = RideRecovery.envelope(ReplayRunner.restore(store.segmentFiles(id), store.readJournal(id)!!.rideConfig()).finish(), false)

    @Test
    fun pauseResumeAccuracyAndRolloverEqualTheReplay() {
        val host = FakeHost(5_000_000_000L, bootToUtc)
        val id = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c01"
        val s = start(host, id, policy = SegmentPolicy(maxDurationNs = 40_000_000_000L))
        ride(s, host, 120) { sec ->
            when (sec) {
                30 -> assertTrue(s.pause())
                31 -> assertFalse(s.pause())
                45 -> assertTrue(s.resume())
                50 -> s.onAccuracy(SensorAccuracyEvent(host.nowNs, SensorKind.GYRO, SensorAccuracy.LOW))
                52 -> s.onAccuracy(SensorAccuracyEvent(host.nowNs, SensorKind.GYRO, SensorAccuracy.HIGH))
            }
        }
        assertTrue(host.live.isNotEmpty())
        assertTrue(host.live.size <= 120 * 5 + 1)
        val stopped = s.stop()!!
        assertNull(s.stop())
        val f = RideRecovery.finish(stopped, store) { host.utcMs() }
        assertEquals(contract(f.json), contract(replayed(id)))
        assertTrue(f.result.summary.durations.userPausedS in 14.0..16.0)
        assertEquals(3, f.result.summary.rawSegments.count)
        assertEquals(JournalState.FINALIZED, store.readJournal(id)!!.state)
        assertEquals(listOf(id), store.pendingResults())
        store.acknowledge(id)
        assertTrue(store.pendingResults().isEmpty())
        assertTrue(store.readJournal(id)!!.resultAcked)
        val states = host.states.map { it.state }
        assertEquals(listOf(EngineState.RECORDING, EngineState.PAUSED, EngineState.RECORDING, EngineState.STOPPING, EngineState.FINALIZING), states)
        assertEquals(false, J.parseObject(f.json).bool("selfTest"))
    }

    @Test
    fun nonMonotonicSamplesAreDroppedBeforeWriting() {
        val host = FakeHost(5_000_000_000L, bootToUtc)
        val id = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c02"
        val s = start(host, id)
        ride(s, host, 20)
        val back = host.nowNs - 1_000_000_000L
        s.onAccel(AccelSample(back, 0.0, 0.0, 9.81))
        s.onAccel(AccelSample(host.nowNs, 0.0, 0.0, 9.81)) // equal to the last one
        assertEquals(2L, s.droppedNonMonotonic)
        val f = RideRecovery.finish(s.stop()!!, store) { host.utcMs() }
        assertEquals(contract(f.json), contract(replayed(id)))
    }

    @Test
    fun lowStorageClosesTheSegmentAndKeepsAnalysing() {
        val host = FakeHost(5_000_000_000L, bootToUtc)
        val id = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c03"
        val s = start(host, id)
        ride(s, host, 60) { sec -> if (sec == 25) host.free = 50L * 1024 * 1024 }
        assertTrue(s.rawDisabled)
        assertTrue(host.warnings.any { it.code == WarningCode.LOW_STORAGE && it.severity.wire == "critical" })
        val f = RideRecovery.finish(s.stop()!!, store) { host.utcMs() }
        val seg = RbrReader.read(store.segmentFiles(id).single().readBytes())
        assertEquals("LOW_STORAGE", seg.end!!.endReason)
        // the analysis covers the whole ride, the raw file only the part before storage ran out
        assertTrue(f.result.summary.durations.elapsedS > 55)
        assertTrue((seg.end!!.lastTNs - seg.header.t0BootNs) / 1e9 < 40)
    }

    @Test
    fun unfinishedRideIsDescribedAndFinalizedFromDisk() {
        val host = FakeHost(5_000_000_000L, bootToUtc)
        val id = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c04"
        val s = start(host, id, options(selfTest = true))
        ride(s, host, 40)
        io.drain() // the process dies here: no stop, the last segment has no END
        val j = store.readJournal(id)!!
        assertTrue(j.isOpen)
        val now = host.utcMs() + 60_000
        val u = RideRecovery.unfinished(j, store, 7, now)
        assertEquals(true, u.bool("canResume"))
        assertEquals("PROCESS_DIED", u.str("reason"))
        val rebooted = RideRecovery.unfinished(j, store, 8, now)
        assertEquals(false, rebooted.bool("canResume"))
        assertEquals("REBOOTED", rebooted.str("reason"))
        assertEquals(false, RideRecovery.unfinished(j, store, 7, host.utcMs() + RideRecovery.RESUME_WINDOW_MS + 1).bool("canResume"))
        assertTrue(store.lastSegmentOpen(id))
        val f = RideRecovery.finalizeFromDisk(store, j) { now }
        assertTrue(f.result.summary.durations.elapsedS in 30.0..41.0)
        assertEquals(true, J.parseObject(f.json).bool("selfTest"))
        assertEquals(JournalState.FINALIZED, store.readJournal(id)!!.state)
        // re-analysis replays the raw data and leaves result.json alone
        val before = store.readResult(id)
        val again = RideRecovery.reanalyze(store, store.readJournal(id)!!, null)
        assertEquals(contract(before!!), contract(again))
        assertEquals(before, store.readResult(id))
        assertNotNull(store.reanalysisFile(id).takeIf { it.isFile })
    }

    private fun tyreK(json: String): Double? = J.parseObject(json).obj("summary")?.obj("lean")?.obj("bike")?.double("tyreK")

    private fun summaryBikeId(json: String): String? = J.parseObject(json).obj("summary")?.str("bikeId")

    @Test
    fun reanalysisWithAChangedBikeUsesAndKeepsItsGeometry() {
        val host = FakeHost(5_000_000_000L, bootToUtc)
        val id = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c0a"
        // Recorded with the wrong bike (wide tyres), then corrected to a commuter with narrow ones (engine.md §14).
        val wrong = BikeGeometry(120.0, 160.0, LeanClass.RETRO)
        val right = BikeGeometry(80.0, 100.0, LeanClass.COMMUTER)
        val s = start(host, id, options().copy(bikeId = "bike-wrong", bike = wrong, baselineProfileJson = null))
        ride(s, host, 40)
        RideRecovery.finish(s.stop()!!, store) { host.utcMs() }
        val original = store.readResult(id)!!
        val kWrong = tyreK(original)
        assertNotNull("the synthetic ride has a bike lean", kWrong)
        assertEquals("bike-wrong", summaryBikeId(original))

        val changed = RideRecovery.reanalyze(store, store.readJournal(id)!!, null, BikeOverride("bike-right", right))
        val kRight = tyreK(changed)!!
        assertTrue("narrower tyres, smaller k: $kRight vs $kWrong", kRight < kWrong!! - 0.005)
        assertEquals("bike-right", summaryBikeId(changed))
        assertEquals(original, store.readResult(id)) // result.json is never rewritten by a re-analysis
        val j = store.readJournal(id)!!
        assertEquals("bike-right", j.options.bikeId)
        assertEquals(right, j.options.bike)
        assertEquals(right, j.rideConfig().bike)
        assertNull(j.options.baselineProfileJson)
        assertEquals(JournalState.FINALIZED, j.state)

        // A later plain re-analysis keeps the corrected bike.
        assertEquals(contract(changed), contract(RideRecovery.reanalyze(store, store.readJournal(id)!!, null)))

        // "No bike": no geometry, core's default k; distinct from keeping the journal's bike.
        val none = RideRecovery.reanalyze(store, store.readJournal(id)!!, null, BikeOverride(null, null))
        assertEquals(0.10, tyreK(none)!!, 1e-9)
        assertNull(summaryBikeId(none))
        assertNull(store.readJournal(id)!!.options.bike)
        assertNull(store.readJournal(id)!!.options.bikeId)

        // A failed replay (no raw data left) leaves the journal as it was.
        store.segmentFiles(id).forEach { it.delete() }
        val before = store.readJournal(id)
        try {
            RideRecovery.reanalyze(store, before!!, null, BikeOverride("bike-wrong", wrong))
            org.junit.Assert.fail("re-analysed without raw data")
        } catch (e: NoSuchElementException) {
            assertEquals(before, store.readJournal(id))
        }
    }

    @Test
    fun journalRoundTripsAndRetentionKeepsActiveAndUnacknowledgedRides() {
        val host = FakeHost(5_000_000_000L, bootToUtc)
        val ids = listOf("01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c05", "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c06", "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c07")
        for (id in ids) {
            val s = start(host, id, options(placement = Placement.MOUNTED))
            ride(s, host, 10)
            RideRecovery.finish(s.stop()!!, store) { host.utcMs() }
            host.nowNs += 1_000_000_000L
        }
        val j = store.readJournal(ids[0])!!
        assertEquals(j, RideJournal.decode(j.encode()))
        assertEquals(Placement.MOUNTED, j.rideConfig().declaredPlacement)
        store.acknowledge(ids[0])
        store.acknowledge(ids[1])
        val infos = store.rawRideInfos()
        assertEquals(3, infos.size)
        assertTrue(infos.all { it.bool("finalized") == true })
        val deleted = store.applyRetention(0, activeRideId = ids[1])
        assertEquals(listOf(ids[0]), deleted) // ids[1] is active, ids[2] not acknowledged
        assertTrue(store.segmentFiles(ids[0]).isEmpty())
        assertTrue(store.segmentFiles(ids[2]).isNotEmpty())
        assertTrue(store.deleteRide(ids[2]))
        assertFalse(store.rideDir(ids[2]).exists())
    }

    @Test
    fun recoveryWhilePausedStaysPausedAndEqualsTheReplay() {
        val host = FakeHost(5_000_000_000L, bootToUtc)
        val id = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c08"
        val s = start(host, id)
        ride(s, host, 30) { sec -> if (sec == 20) s.pause() }
        io.drain()
        host.nowNs += 20_000_000_000L
        val r = RideSession.beginRecovery(store.readJournal(id)!!, "STICKY", host.nowNs, host.utcMs(), rbrDevice, emptyList(), store, io, host)
        assertEquals(EngineState.RECOVERING, r.state)
        r.completeRecovery(RideRecovery.restore(store, r.journal, r.recoveryBeforeIndex))
        assertEquals(EngineState.PAUSED, r.state)
        assertTrue(host.warnings.any { it.code == WarningCode.KILLED_AND_RECOVERED && it.details["restartPath"] == "STICKY" })
        ride(r, host, 10)
        assertTrue(r.resume())
        ride(r, host, 20)
        val f = RideRecovery.finish(r.stop()!!, store) { host.utcMs() }
        assertEquals(contract(f.json), contract(replayed(id)))
        assertEquals(1, f.result.summary.dataQuality.serviceRestarts)
        val active: JsonObject = r.activeRideJson()
        assertEquals(id, active.str("rideId"))
    }
}
