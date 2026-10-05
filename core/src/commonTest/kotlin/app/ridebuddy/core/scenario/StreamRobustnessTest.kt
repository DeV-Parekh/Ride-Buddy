package app.ridebuddy.core.scenario

import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.RideResult
import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.DataQualityNote
import app.ridebuddy.core.model.RecordingState
import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.model.RideSummary
import app.ridebuddy.core.model.RidingStyleProfile
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.SensorAccuracy
import app.ridebuddy.core.sensor.SensorAccuracyEvent
import app.ridebuddy.core.sensor.SensorKind
import app.ridebuddy.core.sim.RideSimulator
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimEval.Companion.deg
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimSink
import kotlinx.serialization.builtins.ListSerializer
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Cross-stream reordering, duplicates, determinism, pauses and degraded IMU delivery (CONTRACTS §2 ordering rules,
 * research §12.1).
 */
class StreamRobustnessTest {
    private val options = SimOptions(placement = SimPlacement.THIGH)
    private val route = Scenarios.twisty(21, 12)

    /** The samples of one simulated ride in the order a phone would deliver them, and the ride's end time. */
    private val delivered: Pair<List<Any>, Long> by lazy {
        val out = ArrayList<Any>()
        val truth = RideSimulator(route, options, 21).run(object : SimSink {
            override fun onAccel(s: AccelSample) { out.add(s) }
            override fun onGyro(s: GyroSample) { out.add(s) }
            override fun onGnss(f: GnssFix) { out.add(f) }
            override fun onBaro(s: BaroSample) { out.add(s) }
        })
        Pair(out, truth.endNs)
    }

    private fun process(samples: List<Any>, endNs: Long): RideResult {
        val p = RideProcessor(RideConfig("01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c9d", options.bootToUtcNs))
        for (s in samples) {
            when (s) {
                is AccelSample -> p.onAccel(s)
                is GyroSample -> p.onGyro(s)
                is GnssFix -> p.onGnss(s)
                is BaroSample -> p.onBaro(s)
            }
        }
        return p.finish(endNs)
    }

    private fun json(r: RideResult) = RideJson.encodeToString(RideSummary.serializer(), r.summary) +
        RideJson.encodeToString(ListSerializer(Corner.serializer()), r.corners) +
        RideJson.encodeToString(RidingStyleProfile.serializer(), r.style)

    private fun tNs(s: Any): Long = when (s) {
        is AccelSample -> s.tNs
        is GyroSample -> s.tNs
        is GnssFix -> s.tNs
        is BaroSample -> s.tNs
        else -> error("unexpected")
    }

    @Test
    fun replayIsDeterministic() {
        val (samples, end) = delivered
        assertEquals(json(process(samples, end)), json(process(samples, end)))
    }

    @Test
    fun lateGnssGivesExactlyTheSameResultAsInOrderDelivery() {
        // The simulator delivers GNSS 50 ms – 1.9 s late; sorting by tNs gives the ideal in-order stream.
        val (samples, end) = delivered
        val inOrder = samples.sortedWith(compareBy({ tNs(it) }, { if (it is GnssFix) 0 else 1 }))
        assertTrue(samples != inOrder, "the simulated delivery must actually be out of order")
        assertEquals(json(process(inOrder, end)), json(process(samples, end)))
    }

    @Test
    fun duplicatesAndSwappedNeighboursAreAbsorbed() {
        val (samples, end) = delivered
        val reference = json(process(samples, end))
        val duplicated = samples.flatMap { listOf(it, it) }
        assertEquals(reference, json(process(duplicated, end)), "every sample delivered twice")
        // Swap adjacent IMU samples of the same stream (out of order within a stream by one sample).
        val swapped = samples.toMutableList()
        var i = 0
        while (i + 2 < swapped.size) {
            if (swapped[i] is AccelSample && swapped[i + 2] is AccelSample) {
                val t = swapped[i]
                swapped[i] = swapped[i + 2]
                swapped[i + 2] = t
                i += 50
            } else {
                i++
            }
        }
        assertEquals(reference, json(process(swapped, end)), "neighbour swaps within the accelerometer stream")
    }

    @Test
    fun aFixMoreThanTheAllowedLatenessLateIsDroppedAndReported() {
        val (samples, end) = delivered
        val reference = process(samples, end)
        assertTrue(DataQualityNote.LATE_SAMPLES_DROPPED !in reference.summary.dataQuality.notes)
        // Deliver one fix 8 s after its time (CONTRACTS §2 allows up to 2 s).
        val list = samples.toMutableList()
        val i = list.indexOfFirst { it is GnssFix && tNs(it) > tNs(list.first()) + 100_000_000_000L }
        val fix = list.removeAt(i)
        val j = list.indexOfFirst { tNs(it) > tNs(fix) + 8_000_000_000L }
        list.add(j, fix)
        val r = process(list, end)
        assertTrue(DataQualityNote.LATE_SAMPLES_DROPPED in r.summary.dataQuality.notes)
        assertTrue(abs(r.summary.distanceM.value!! - reference.summary.distanceM.value!!) < 0.002 * reference.summary.distanceM.value!!)
    }

    @Test
    fun pauseExcludesTimeAndIgnoresSamples() {
        val (samples, end) = delivered
        val startNs = tNs(samples.first())
        val pauseAt = startNs + 100_000_000_000L
        val resumeAt = pauseAt + 60_000_000_000L
        val p = RideProcessor(RideConfig("r", options.bootToUtcNs))
        var paused = false
        var resumed = false
        for (s in samples) {
            val t = tNs(s)
            if (!paused && t >= pauseAt) {
                p.pause(pauseAt)
                paused = true
                assertEquals(RecordingState.PAUSED, p.liveMetrics().state)
            }
            if (paused && !resumed && t >= resumeAt) {
                p.resume(resumeAt)
                resumed = true
            }
            if (paused && !resumed) continue
            when (s) {
                is AccelSample -> p.onAccel(s)
                is GyroSample -> p.onGyro(s)
                is GnssFix -> p.onGnss(s)
            }
        }
        val r = p.finish(end)
        val d = r.summary.durations
        assertTrue(abs(d.userPausedS - 60.0) < 0.1, "userPausedS ${d.userPausedS}")
        assertTrue(abs(d.elapsedS - ((end - startNs) / 1e9 - 60.0)) < 1.0, "elapsed ${d.elapsedS} excludes the pause")
        assertTrue(abs(d.elapsedS - d.movingTimeS - d.stoppedTimeS) < 1e-6)
        // Audit finding: the paused minute was counted as a GNSS gap (with a false tunnel note) and diluted the
        // reported IMU rate.
        val q = r.summary.dataQuality
        val reference = process(samples, end).summary.dataQuality
        assertEquals(reference.gnssGapS, q.gnssGapS, "a pause is not a GNSS gap")
        assertEquals(reference.gnssGapCount, q.gnssGapCount)
        assertTrue(DataQualityNote.GNSS_GAP_TUNNEL !in q.notes, "no tunnel note for a pause: ${q.notes}")
        assertTrue(abs(q.accelRateHz - reference.accelRateHz) <= 0.02 * reference.accelRateHz, "accel rate ${q.accelRateHz} vs ${reference.accelRateHz}")
        assertTrue(abs(q.gyroRateHz - reference.gyroRateHz) <= 0.02 * reference.gyroRateHz, "gyro rate ${q.gyroRateHz} vs ${reference.gyroRateHz}")
    }

    @Test
    fun aRideStoppedWhilePausedCountsTheOpenPause() {
        val (samples, end) = delivered
        val startNs = tNs(samples.first())
        val pauseAt = end - 20_000_000_000L
        val stopAt = end + 600_000_000_000L // the rider pauses, then stops the recording ten minutes later
        val p = RideProcessor(RideConfig("r", options.bootToUtcNs))
        var paused = false
        for (s in samples) {
            if (tNs(s) >= pauseAt) {
                if (!paused) p.pause(pauseAt)
                paused = true
                continue
            }
            when (s) {
                is AccelSample -> p.onAccel(s)
                is GyroSample -> p.onGyro(s)
                is GnssFix -> p.onGnss(s)
                is BaroSample -> p.onBaro(s)
            }
        }
        val r = p.finish(stopAt)
        val d = r.summary.durations
        assertTrue(abs(d.userPausedS - (stopAt - pauseAt) / 1e9) < 0.1, "userPausedS ${d.userPausedS}")
        assertTrue(abs(d.elapsedS + d.userPausedS - (stopAt - startNs) / 1e9) < 0.1, "endedAt − startedAt = elapsed + paused: $d")
        val q = r.summary.dataQuality
        assertEquals(0.0, q.gnssGapS, "the paused tail is not a GNSS gap")
        assertTrue(DataQualityNote.GNSS_GAP_TUNNEL !in q.notes, "${q.notes}")
    }

    @Test
    fun anUnreliableGyroCapsImuMetricsAtLowWhileItLasts() {
        // The OS reports the gyroscope UNRELIABLE from 150 s to 210 s of the ride (wall time from the first sample).
        val (samples, end) = delivered
        val startNs = tNs(samples.first())
        val fromNs = startNs + 150_000_000_000L
        val toNs = startNs + 210_000_000_000L
        val p = RideProcessor(RideConfig("r", options.bootToUtcNs))
        var marked = false
        var cleared = false
        val live = ArrayList<app.ridebuddy.core.model.LiveMetrics>()
        var nextPoll = startNs
        for (s in samples) {
            val t = tNs(s)
            if (!marked && t >= fromNs) {
                p.onAccuracy(SensorAccuracyEvent(fromNs, SensorKind.GYRO, SensorAccuracy.UNRELIABLE))
                marked = true
            }
            if (!cleared && t >= toNs) {
                p.onAccuracy(SensorAccuracyEvent(toNs, SensorKind.GYRO, SensorAccuracy.MEDIUM))
                cleared = true
            }
            // A magnetometer accuracy change does not affect core.
            if (t == fromNs + 5_000_000_000L) p.onAccuracy(SensorAccuracyEvent(t, SensorKind.MAG, SensorAccuracy.UNRELIABLE))
            when (s) {
                is AccelSample -> p.onAccel(s)
                is GyroSample -> p.onGyro(s)
                is GnssFix -> p.onGnss(s)
                is BaroSample -> p.onBaro(s)
            }
            if (t >= nextPoll) {
                live.add(p.liveMetrics())
                nextPoll += 500_000_000L
            }
        }
        val r = p.finish(end)
        // Live: LOW throughout the stretch (allowing for the 2 s GNSS-latency watermark), not LOW everywhere else.
        val during = live.filter { it.tNs in fromNs + 2_000_000_000L..toNs && it.leanRad.value != null }
        val outside = live.filter { (it.tNs < fromNs || it.tNs > toNs + 3_000_000_000L) && it.leanRad.value != null }
        assertTrue(during.size > 50 && during.all { it.leanRad.confidence == Confidence.LOW }, "live lean LOW while the gyro is unreliable")
        assertTrue(outside.count { it.leanRad.confidence != Confidence.LOW } > outside.size / 2, "confidence is not capped outside the stretch")
        // Post-ride: corners inside the stretch are LOW; the IMU-independent distance is unaffected.
        // Corner offsets count from the ride start (the first sample); a 2 s margin covers that small difference.
        val inside = r.corners.filter { it.entry.offsetS >= 152.0 && it.exit.offsetS <= 208.0 }
        val elsewhere = r.corners.filter { it.exit.offsetS < 148.0 || it.entry.offsetS > 212.0 }
        assertTrue(inside.isNotEmpty() && inside.all { it.confidence == Confidence.LOW }, "corners in the stretch are LOW")
        assertTrue(elsewhere.any { it.confidence != Confidence.LOW })
        val reference = process(samples, end)
        assertEquals(reference.summary.distanceM, r.summary.distanceM)
    }

    @Test
    fun maximaAndStyleTraitsSetWithAnUnreliableImuStayLow() {
        // Audit finding: live maxima and style traits ignored the IMU_UNRELIABLE cap.
        val (samples, end) = delivered
        val p = RideProcessor(RideConfig("r", options.bootToUtcNs))
        p.onAccuracy(SensorAccuracyEvent(tNs(samples.first()), SensorKind.GYRO, SensorAccuracy.UNRELIABLE))
        for (s in samples) {
            when (s) {
                is AccelSample -> p.onAccel(s)
                is GyroSample -> p.onGyro(s)
                is GnssFix -> p.onGnss(s)
                is BaroSample -> p.onBaro(s)
            }
        }
        val live = p.liveMetrics()
        for ((name, mv) in listOf(
            "maxLeanLeft" to live.maxLeanLeftRad, "maxLeanRight" to live.maxLeanRightRad, "maxBraking" to live.maxBrakingMps2,
            "maxAccel" to live.maxAccelMps2, "maxLat" to live.maxLatAccelMps2,
        )) {
            assertTrue(mv.value != null, "$name exists")
            assertEquals(Confidence.LOW, mv.confidence, "live $name")
        }
        assertTrue(live.maxSpeedMps.confidence != Confidence.LOW, "GNSS speed is not IMU-derived")
        val style = p.finish(end).style
        for ((key, trait) in style.traits.byKey()) {
            if (trait.score != null) assertEquals(Confidence.LOW, trait.confidence, "trait $key")
        }
    }

    @Test
    fun imuRateDownTo50HzKeepsTheBounds() {
        // The simulated phone delivers the requested rate ±5 %: 55 Hz requested stays at or above 50 Hz.
        for (rate in listOf(100.0, 55.0)) {
            val run = SimHarness.run(Scenarios.twisty(3, 15), SimOptions(placement = SimPlacement.THIGH, imuRateHz = rate), 3)
            val ev = SimEval(run)
            val q = run.result.summary.dataQuality
            assertTrue(abs(q.accelRateHz - rate) <= 0.1 * rate, "delivered rate ${q.accelRateHz} for $rate Hz")
            assertTrue(DataQualityNote.LOW_IMU_RATE !in q.notes, "$rate Hz is not a low rate")
            assertTrue(deg(ev.steadyLeanOffline(fromS = 60.0).rms) <= 2.5, "$rate Hz lean RMS")
            assertTrue(ev.corners().let { it.missed.isEmpty() && it.extra.isEmpty() }, "$rate Hz corners")
            assertTrue(abs(ev.distanceRelError()) <= 0.01)
        }
    }

    @Test
    fun belowFiftyHertzImuMetricsAreLowConfidence() {
        val run = SimHarness.run(Scenarios.twisty(3, 10), SimOptions(placement = SimPlacement.MOUNTED, imuRateHz = 40.0), 3)
        val s = run.result.summary
        assertTrue(DataQualityNote.LOW_IMU_RATE in s.dataQuality.notes)
        assertEquals(Confidence.LOW, s.lean.maxRightRad.confidence ?: Confidence.LOW)
        assertEquals(Confidence.LOW, s.lean.maxLeftRad.confidence ?: Confidence.LOW)
        assertTrue(run.result.corners.all { it.confidence == Confidence.LOW })
    }

    @Test
    fun aThrottledStretchIsFlaggedOnlyWhileItLasts() {
        val run = SimHarness.run(
            Scenarios.twisty(4, 20),
            SimOptions(placement = SimPlacement.THIGH, rateDropHz = 25.0, rateDropFromS = 200.0, rateDropToS = 260.0), 4, livePollHz = 1.0,
        )
        assertTrue(DataQualityNote.LOW_IMU_RATE in run.result.summary.dataQuality.notes)
        val during = run.live.filter { run.truth.sAt(it.tNs) in 210.0..255.0 && it.leanRad.value != null }
        val after = run.live.filter { run.truth.sAt(it.tNs) in 280.0..400.0 && it.leanRad.value != null }
        assertTrue(during.isNotEmpty() && during.all { it.leanRad.confidence == Confidence.LOW }, "lean is LOW while throttled")
        assertTrue(after.any { it.leanRad.confidence != Confidence.LOW }, "confidence recovers after the throttling")
    }

    @Test
    fun withoutGyroTheRideIsStillMeasured() {
        val run = SimHarness.run(Scenarios.twisty(6, 12), SimOptions(placement = SimPlacement.MOUNTED), 6, transform = { s ->
            if (s is GyroSample) null else s
        })
        val s = run.result.summary
        assertTrue(DataQualityNote.NO_GYRO in s.dataQuality.notes)
        assertTrue(abs(SimEval(run).distanceRelError()) <= 0.01, "distance from GNSS Doppler")
        // Lean then comes from the 1 Hz GNSS course rate: it exists but must not claim high confidence.
        assertTrue(s.lean.maxRightRad.confidence != Confidence.HIGH && s.lean.maxLeftRad.confidence != Confidence.HIGH)
    }
}
