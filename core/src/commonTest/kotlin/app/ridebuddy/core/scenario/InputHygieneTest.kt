package app.ridebuddy.core.scenario

import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.RideResult
import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.model.RideSummary
import app.ridebuddy.core.model.RidingStyleProfile
import app.ridebuddy.core.model.DataQualityNote
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.ObdSample
import app.ridebuddy.core.sensor.ObdSignal
import app.ridebuddy.core.sim.RideSimulator
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimSink
import kotlinx.serialization.builtins.ListSerializer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** Malformed sensor values must never make the outputs unserialisable or poison the rest of the ride. */
class InputHygieneTest {
    private val base = GnssFix(
        tNs = 0L, utcMs = 0L, lat = 13.0, lon = 80.0, altEllM = 880.0, altMslM = 900.0, hAccM = 3.0, vAccM = 3.0,
        speedMps = 5.0, speedAccMps = 0.3, courseRad = 0.0, courseAccRad = 0.05, satellitesUsed = 20,
    )

    /** 20 fixes at 1 Hz heading north at 5 m/s; fix 10 is replaced by [bad]. */
    private fun ride(bad: (GnssFix) -> GnssFix): Pair<RideProcessor, RideResult> {
        val p = RideProcessor(RideConfig("r", 0L))
        for (k in 0 until 20) {
            val fix = base.copy(tNs = 1_000_000_000L * (k + 1), utcMs = 1000L * (k + 1), lat = 13.0 + k * 4.5e-5)
            p.onGnss(if (k == 10) bad(fix) else fix)
            RideJson.encodeToString(LiveMetrics.serializer(), p.liveMetrics())
        }
        return Pair(p, p.finish(21_000_000_000L))
    }

    private fun encodeAll(r: RideResult) {
        RideJson.encodeToString(RideSummary.serializer(), r.summary)
        RideJson.encodeToString(ListSerializer(Corner.serializer()), r.corners)
        RideJson.encodeToString(RidingStyleProfile.serializer(), r.style)
    }

    @Test
    fun nonFiniteOrImpossibleOptionalGnssFieldsAreTreatedAsAbsent() {
        // Audit finding: a NaN altitude or vAcc made the summary JSON encoding throw at the end of the ride.
        val reference = ride { it }.second
        val bad = listOf(Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY)
        val variants = LinkedHashMap<String, (GnssFix) -> GnssFix>()
        for (x in bad) {
            variants["altMslM=$x"] = { it.copy(altMslM = x) }
            variants["altEllM=$x"] = { it.copy(altEllM = x) }
            variants["vAccM=$x"] = { it.copy(vAccM = x) }
            variants["hAccM=$x"] = { it.copy(hAccM = x) }
            variants["speedMps=$x"] = { it.copy(speedMps = x) }
            variants["speedAccMps=$x"] = { it.copy(speedAccMps = x) }
            variants["courseRad=$x"] = { it.copy(courseRad = x) }
            variants["courseAccRad=$x"] = { it.copy(courseAccRad = x) }
        }
        variants["altMslM=1e300"] = { it.copy(altMslM = 1e300) }
        variants["vAccM=-1"] = { it.copy(vAccM = -1.0) }
        variants["hAccM=-5"] = { it.copy(hAccM = -5.0) }
        variants["satellitesUsed=-3"] = { it.copy(satellitesUsed = -3) }
        for ((name, f) in variants) {
            val (_, r) = ride(f)
            encodeAll(r)
            val e = r.summary.elevation
            assertTrue(e.minAltM != null && e.maxAltM != null, "$name: altitude range kept from the other fixes")
            assertTrue(e.minAltM!!.isFinite() && e.maxAltM!!.isFinite(), "$name: finite altitude range")
            assertTrue(
                kotlin.math.abs(r.summary.distanceM.value!! - reference.summary.distanceM.value!!) < 0.05 * reference.summary.distanceM.value!!,
                "$name: distance ${r.summary.distanceM} vs ${reference.summary.distanceM}",
            )
        }
    }

    @Test
    fun aFixWithoutAUsablePositionIsDroppedAndCounted() {
        for (bad in listOf<(GnssFix) -> GnssFix>({ it.copy(lat = Double.NaN) }, { it.copy(lon = Double.POSITIVE_INFINITY) }, { it.copy(lat = 91.0) })) {
            val (p, r) = ride(bad)
            encodeAll(r)
            assertEquals(1L, p.droppedSamples())
            assertNotNull(r.summary.route, "route still built from the valid fixes")
        }
    }

    // ------------------------------------------------------------------ implausible timestamps

    private val options = SimOptions(placement = SimPlacement.THIGH)

    private val delivered: Pair<List<Any>, Long> by lazy {
        val out = ArrayList<Any>()
        val truth = RideSimulator(Scenarios.twisty(21, 12), options, 21).run(object : SimSink {
            override fun onAccel(s: AccelSample) { out.add(s) }
            override fun onGyro(s: GyroSample) { out.add(s) }
            override fun onGnss(f: GnssFix) { out.add(f) }
            override fun onBaro(s: BaroSample) { out.add(s) }
        })
        Pair(out, truth.endNs)
    }

    private fun tNs(s: Any): Long = when (s) {
        is AccelSample -> s.tNs
        is GyroSample -> s.tNs
        is GnssFix -> s.tNs
        is BaroSample -> s.tNs
        is ObdSample -> s.tNs
        else -> error("unexpected")
    }

    private fun process(samples: List<Any>, endNs: Long): Pair<RideProcessor, RideResult> {
        val p = RideProcessor(RideConfig("r", options.bootToUtcNs))
        for (s in samples) {
            when (s) {
                is AccelSample -> p.onAccel(s)
                is GyroSample -> p.onGyro(s)
                is GnssFix -> p.onGnss(s)
                is BaroSample -> p.onBaro(s)
                is ObdSample -> p.onObd(s)
            }
        }
        return Pair(p, p.finish(endNs))
    }

    @Test
    fun aSingleFutureTimestampIsDroppedWithoutHarmingTheRide() {
        // Audit finding: one OBD sample stamped an hour ahead dropped 289 GNSS fixes as "late" (−68 % distance).
        val (samples, end) = delivered
        val (_, reference) = process(samples, end)
        val start = tNs(samples.first())
        val hour = 3_600_000_000_000L
        val bad = listOf<(Long) -> Any>(
            { t -> ObdSample(t + hour, ObdSignal.ENGINE_RPM, 3000.0) },
            { t -> ObdSample(1_759_626_000_000_000_000L, ObdSignal.ENGINE_RPM, 3000.0) }, // epoch ns instead of boot ns
            { t -> BaroSample(t + hour, 90_000.0) },
            { t -> (samples.first { it is GnssFix && tNs(it) > t } as GnssFix).copy(tNs = t + hour) },
            { t -> AccelSample(t + hour, 0.0, 0.0, 9.8) },
        )
        for ((k, make) in bad.withIndex()) {
            val list = samples.toMutableList()
            val at = list.indexOfFirst { tNs(it) > start + 60_000_000_000L }
            list.add(at, make(tNs(list[at])))
            val (p, r) = process(list, end)
            val d = r.summary.distanceM.value!!
            val ref = reference.summary.distanceM.value!!
            assertTrue(kotlin.math.abs(d - ref) <= 0.002 * ref, "case $k: distance $d vs $ref")
            assertEquals(reference.corners.size, r.corners.size, "case $k: corners")
            assertEquals(1L, p.droppedSamples(), "case $k: only the bad sample is dropped")
            assertTrue(DataQualityNote.IMPLAUSIBLE_TIMESTAMPS_DROPPED in r.summary.dataQuality.notes, "case $k")
            assertTrue(DataQualityNote.LATE_SAMPLES_DROPPED !in r.summary.dataQuality.notes, "case $k")
        }
    }

    @Test
    fun aGenuineJumpOfEveryStreamIsAcceptedAfterOneSample() {
        // The service was stopped for two minutes without a pause: every stream continues 120 s later.
        val (samples, end) = delivered
        val start = tNs(samples.first())
        val cut = start + 200_000_000_000L
        val shift = 120_000_000_000L
        val list = samples.filter { tNs(it) < cut - 5_000_000_000L || tNs(it) >= cut }.map { s ->
            if (tNs(s) < cut) s else when (s) {
                is AccelSample -> s.copy(tNs = s.tNs + shift)
                is GyroSample -> s.copy(tNs = s.tNs + shift)
                is GnssFix -> s.copy(tNs = s.tNs + shift, utcMs = s.utcMs + shift / 1_000_000)
                is BaroSample -> s.copy(tNs = s.tNs + shift)
                else -> s
            }
        }
        val (p, r) = process(list, end + shift)
        assertTrue(p.droppedSamples() <= 2, "dropped ${p.droppedSamples()}")
        assertTrue(r.summary.durations.elapsedS > (end - start) / 1e9, "the jump is recording time: ${r.summary.durations}")
        val reference = process(samples, end).second
        // Only a corner overlapping the 5 s of removed data may be lost.
        assertTrue(r.corners.size >= reference.corners.size - 1, "corners after the jump: ${r.corners.size} of ${reference.corners.size}")
        assertTrue(r.corners.any { it.entry.offsetS > (cut - start + shift) / 1e9 }, "corners are found after the jump")
    }

    @Test
    fun aSingleStreamRideResumesAfterAGap() {
        // GNSS only, with a 40 s tunnel: the first fix after the tunnel is confirmed by the second one.
        val p = RideProcessor(RideConfig("r", 0L))
        for (k in 0 until 100) {
            if (k in 30 until 70) continue
            p.onGnss(base.copy(tNs = 1_000_000_000L * (k + 1), utcMs = 1000L * (k + 1), lat = 13.0 + k * 4.5e-5))
        }
        val r = p.finish(101_000_000_000L)
        assertEquals(1L, p.droppedSamples())
        assertTrue(r.summary.distanceM.value!! > 0.9 * 99 * 5.0, "distance ${r.summary.distanceM}")
    }

    @Test
    fun anAbsurdEndTimeDoesNotHang() {
        val p = RideProcessor(RideConfig("r", 0L))
        for (k in 0 until 20) p.onGnss(base.copy(tNs = 1_000_000_000L * (k + 1), utcMs = 1000L * (k + 1), lat = 13.0 + k * 4.5e-5))
        val r = p.finish(1_759_626_000_000_000_000L)
        encodeAll(r)
    }
}
