package app.ridebuddy.engine.session

import app.ridebuddy.core.CORE_VERSION
import app.ridebuddy.core.model.DeviceInfo
import app.ridebuddy.core.rbr.RbrDevice
import app.ridebuddy.core.rbr.ReplayRunner
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.engine.logic.FeatureFlags
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.StartRideOptions
import app.ridebuddy.engine.logic.WarningCode
import app.ridebuddy.engine.record.IoWriter
import app.ridebuddy.engine.record.RideStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.Locale

/** Regression tests for docs/research/audit-engine.md (session part). */
class AuditSessionTest {
    private lateinit var dir: File
    private lateinit var io: IoWriter
    private lateinit var store: RideStore
    private val bootToUtc = 1_759_626_000_000_000_000L
    private val device = DeviceInfo("Xiaomi", "22101320I", "android", "15", "0.2.0-test", "0.2.0", CORE_VERSION)
    private val rbrDevice = RbrDevice("Xiaomi", "22101320I", "android", "15", 35)
    private val errors = ArrayList<String>()

    @Before
    fun setUp() {
        dir = Files.createTempDirectory("rb-audit").toFile()
        io = IoWriter { what, t -> errors.add("$what: $t") }
        store = RideStore(dir)
    }

    @After
    fun tearDown() {
        io.shutdown()
        dir.deleteRecursively()
        assertEquals(emptyList<String>(), errors)
    }

    private fun start(host: FakeHost, id: String) = RideSession.start(
        id, StartRideOptions(null, null, true, null, false, FeatureFlags(), 5), host.nowNs, host.utcMs(), 7, "Asia/Kolkata", device,
        rbrDevice, emptyList(), 78.5, null, J.obj(), store, io, host,
    )

    /** [seconds] of riding at 200 Hz accel (+ gyro when [withGyro]) and 1 Hz GNSS, tick 1 Hz, poll 10 Hz. */
    private fun ride(s: RideSession, host: FakeHost, seconds: Int, withGyro: Boolean = true) {
        val t0 = host.nowNs
        for (step in 0 until seconds * 200) {
            val t = t0 + step * 5_000_000L
            host.nowNs = t
            s.onAccel(AccelSample(t, 0.1, 0.2, 9.81))
            if (withGyro) s.onGyro(GyroSample(t, 0.0, 0.0, 0.01))
            if (step % 200 == 0) {
                val d = 10.0 * (t - t0) / 1e9
                s.onGnss(
                    GnssFix(
                        tNs = t, utcMs = Math.floorDiv(t + bootToUtc, 1_000_000L), lat = 18.52 + d / 111_320.0, lon = 73.85, hAccM = 4.0,
                        speedMps = 10.0, speedAccMps = 0.3, courseRad = 0.0, satellitesUsed = 12,
                    ),
                )
                s.tick()
            }
            if (step % 20 == 0) s.poll(emit = true)
        }
    }

    private fun contract(json: String): String {
        val o = J.parseObject(json)
        return listOf("summary", "corners", "style", "extras", "routeGeoJson").joinToString("\n") { o[it].toString() }
    }

    /**
     * E1: on a phone whose language uses non-ASCII digits (Marathi, Bengali, Nepali, Arabic, Persian), `"%04d".format`
     * named the segment `००००.rbr`; the segment listing (ASCII digits) then found nothing, so crash recovery, replay,
     * the debug bundle and retention all saw an empty ride.
     */
    @Test
    fun e1_segmentNamesUseAsciiDigitsWhateverThePhoneLanguage() {
        val saved = Locale.getDefault()
        try {
            for (tag in listOf("mr-IN", "bn-IN", "ar-EG")) {
                Locale.setDefault(Locale.forLanguageTag(tag))
                val host = FakeHost(5_000_000_000L, bootToUtc)
                val id = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8d0" + listOf("mr-IN", "bn-IN", "ar-EG").indexOf(tag)
                val s = start(host, id)
                ride(s, host, 15)
                val f = RideRecovery.finish(s.stop()!!, store) { host.utcMs() }
                assertEquals(tag, listOf("0000.rbr"), store.segmentFiles(id).map { it.name })
                assertTrue(tag, store.rawBytes(id) > 0)
                val replay = RideRecovery.envelope(ReplayRunner.restore(store.segmentFiles(id), store.readJournal(id)!!.rideConfig()).finish(), false)
                assertEquals(tag, contract(f.json), contract(replay))
            }
        } finally {
            Locale.setDefault(saved)
        }
    }

    /** E3: a gyroscope that never delivers a sample (refused registration, OS withholding it) is now reported. */
    @Test
    fun e3_aGyroThatNeverDeliversRaisesImuGap() {
        val host = FakeHost(5_000_000_000L, bootToUtc)
        val s = start(host, "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8d10")
        ride(s, host, 12, withGyro = false) // > one 10 s rate window
        val gap = host.warnings.firstOrNull { it.code == WarningCode.IMU_GAP }
        assertNotNull("no imu_gap for a silent gyro", gap)
        assertEquals("gyro", gap!!.details["stream"])
        val snap = s.healthSnapshot()
        assertEquals(null, snap["gyroHz"])
        assertEquals(200.0, snap["accelHz"])
        J.obj(snap)
        s.stop()
    }

    /** E3: a normal ride with both streams does not raise a false imu_gap at start. */
    @Test
    fun e3_noFalseImuGapWhenBothStreamsFlow() {
        val host = FakeHost(5_000_000_000L, bootToUtc)
        val s = start(host, "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8d11")
        ride(s, host, 20)
        assertTrue(host.warnings.none { it.code == WarningCode.IMU_GAP })
        assertEquals("START", s.startPath)
        assertNotNull(s.lastGnssFixTNs)
        s.stop()
    }
}
