package app.ridebuddy.core.scenario

import app.ridebuddy.core.WireJson
import app.ridebuddy.core.analysis.BrakingDrill
import app.ridebuddy.core.analysis.BrakingDrillOptions
import app.ridebuddy.core.analysis.BrakingDrillResult
import app.ridebuddy.core.analysis.DrillExclusion
import app.ridebuddy.core.analysis.DrillPhonePosition
import app.ridebuddy.core.analysis.DrillTimingHidden
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Placement
import app.ridebuddy.core.sim.Route
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimRun
import app.ridebuddy.core.sim.SimTruth
import kotlin.math.abs
import kotlin.math.max
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Feature A5 braking drills (docs/research/core.md §17): simulated drill sessions in an empty lot — a warm-up, then
 * straight-line stops from a chosen speed with known peak deceleration and ramp — against the simulator's truth, per
 * phone position (the audit's THIGH / JACKET / MOUNTED probe setups).
 */
class BrakingDrillTest {
    data class Stop(val fromMps: Double, val decel: Double, val rampS: Double)

    /** Warm-up (90 s of pull-aways and stops so the forward axis is learnt), then one straight stop per [stops]. */
    private fun session(stops: List<Stop>, overCapRunUp: Double? = null): Route {
        val b = RouteBuilder().stop(8.0)
        repeat(3) { b.speedTo(7.0, 1.5, 0.6).straight(12.0).speedTo(0.0, 1.8, 0.5).stop(5.0) }
        b.speedTo(8.0, 1.5, 0.6).straight(20.0).speedTo(0.0, 1.5, 0.5).stop(6.0)
        for (s in stops) {
            b.speedTo(s.fromMps, 2.0, 0.6).straight(3.0).speedTo(0.0, s.decel, s.rampS).stop(6.0)
        }
        if (overCapRunUp != null) b.speedTo(overCapRunUp, 2.0, 0.6).straight(2.0).speedTo(0.0, 3.0, 0.4).stop(6.0)
        return b.build()
    }

    private val standardStops = listOf(
        Stop(30 / 3.6, 3.0, 0.5), Stop(30 / 3.6, 3.5, 0.4), Stop(30 / 3.6, 4.0, 0.6), Stop(25 / 3.6, 2.5, 0.5),
        Stop(35 / 3.6, 4.5, 0.4), Stop(30 / 3.6, 3.2, 0.3),
    )

    private fun run(placement: SimPlacement, seed: Long, stops: List<Stop> = standardStops, overCap: Double? = null): SimRun =
        SimHarness.run(
            session(stops, overCap), SimOptions(placement = placement), seed,
            declaredPlacement = if (placement == SimPlacement.MOUNTED) Placement.MOUNTED else Placement.BODY,
        )

    private fun position(p: SimPlacement) = when (p) {
        SimPlacement.MOUNTED -> DrillPhonePosition.MOUNTED
        SimPlacement.THIGH -> DrillPhonePosition.TROUSER_POCKET
        SimPlacement.JACKET -> DrillPhonePosition.JACKET_POCKET
        SimPlacement.BAG -> DrillPhonePosition.BAG
    }

    /** The same definitions on the simulator's exact 20 Hz truth (along-path deceleration and distance). */
    private class TruthRep(val v0: Double, val peak: Double, val distance: Double, val mfdd: Double, val buildUp: Double)

    private fun truthFor(truth: SimTruth, stopS: Double): TruthRep {
        val stop = truth.indexAt(stopS)
        var j0 = stop
        while (j0 > 0 && truth.speed[j0 - 1] >= truth.speed[j0] - 1e-6 && truth.tS[stop] - truth.tS[j0 - 1] < 15) j0--
        val x = truth.longAccel.map { -it }
        var peak = 0.0
        var peakIdx = j0
        for (k in j0..stop) if (x[k] > peak) { peak = x[k]; peakIdx = k }
        // The truth is a trapezoid: its plateau is its peak.
        val level = max(0.2 * peak, 0.5)
        var on = j0
        for (k in peakIdx downTo j0 + 1) if (x[k - 1] < level && x[k] >= level) { on = k; break }
        val onsetT = truth.tS[on - 1] + (level - x[on - 1]) / (x[on] - x[on - 1]) * (truth.tS[on] - truth.tS[on - 1])
        var t90 = onsetT
        for (k in on until peakIdx + 1) if (x[k] >= 0.9 * peak) { t90 = truth.tS[k - 1] + (0.9 * peak - x[k - 1]) / (x[k] - x[k - 1]) * (truth.tS[k] - truth.tS[k - 1]); break }
        val v0 = truth.at(truth.speed, onsetT)
        var stopIdx = on
        while (stopIdx < truth.speed.size - 1 && truth.speed[stopIdx] > 0.01) stopIdx++
        val distance = truth.distance[stopIdx] - truth.at(truth.distance, onsetT)
        fun distAtSpeed(level: Double): Double {
            var k = on
            while (k < truth.speed.size - 1 && truth.speed[k] > level) k++
            // Interpolate between the two samples around the crossing (a whole tick is 0.4 m at 8 m/s).
            val f = (truth.speed[k - 1] - level) / (truth.speed[k - 1] - truth.speed[k])
            return truth.distance[k - 1] + f * (truth.distance[k] - truth.distance[k - 1])
        }
        val vb = 0.8 * v0
        val ve = 0.1 * v0
        val mfdd = (vb * vb - ve * ve) / (2 * (distAtSpeed(ve) - distAtSpeed(vb)))
        return TruthRep(v0, peak, distance, mfdd, t90 - onsetT)
    }

    private fun drill(run: SimRun, placement: SimPlacement, target: Double? = 30 / 3.6): BrakingDrillResult =
        BrakingDrill.analyze(run.processor, BrakingDrillOptions(targetSpeedMps = target, phonePosition = position(placement)))

    private fun z(measured: Double?, sd: Double?, truth: Double): Double = if (measured == null || sd == null || sd <= 0) Double.NaN else (measured - truth) / sd

    @Test
    fun measuresEveryStopWithinItsStatedUncertainty() {
        val rows = ArrayList<String>()
        var worst = 0.0
        var count = 0
        for (placement in listOf(SimPlacement.THIGH, SimPlacement.MOUNTED, SimPlacement.JACKET)) {
            for (seed in 1L..3L) {
                val r = run(placement, seed)
                val d = drill(r, placement)
                // The warm-up stops are reps too (they are real stops ≥ 3.5 m/s); the drill stops are the last six.
                rows.add("$placement s$seed excluded ${d.excluded.map { "${it.reason}@${it.stopOffsetS}" }}")
                assertTrue(d.reps.size >= standardStops.size, "$placement seed $seed: ${d.reps.size} reps, excluded ${d.excluded}")
                assertFalse(d.overSpeedCap)
                val drillReps = d.reps.takeLast(standardStops.size)
                for ((k, rep) in drillReps.withIndex()) {
                    val t = truthFor(r.truth, rep.stopOffsetS + (r.processor.pipelineForTest.startNs!! - r.truth.t0Ns) / 1e9)
                    val zPeak = z(rep.peakDecelMps2.value, rep.peakDecelMps2.sd, t.peak)
                    val zDist = z(rep.stoppingDistanceM.value, rep.stoppingDistanceM.sd, t.distance)
                    val zMfdd = z(rep.meanDecelMps2.value, rep.meanDecelMps2.sd, t.mfdd)
                    val zV0 = z(rep.startSpeedMps.value, rep.startSpeedMps.sd, t.v0)
                    rows.add(
                        "$placement s$seed #$k v0 ${f(rep.startSpeedMps.value)}/${f(t.v0)} peak ${f(rep.peakDecelMps2.value)}±${f(rep.peakDecelMps2.sd)}/${f(t.peak)} " +
                            "${rep.peakDecelMps2.confidence} dist ${f(rep.stoppingDistanceM.value)}±${f(rep.stoppingDistanceM.sd)}/${f(t.distance)} ${rep.stoppingDistanceM.confidence} " +
                            "mfdd ${f(rep.meanDecelMps2.value)}±${f(rep.meanDecelMps2.sd)}/${f(t.mfdd)} build ${f(rep.buildUpS.value)}/${f(t.buildUp)} ${rep.timingHidden ?: ""} imu ${rep.imuShare}",
                    )
                    for (zz in listOf(zPeak, zDist, zMfdd, zV0)) if (!zz.isNaN()) worst = max(worst, abs(zz))
                    assertTrue(abs(zPeak) <= 2.5, "peak z $zPeak: ${rows.last()}")
                    assertTrue(abs(zDist) <= 2.5, "distance z $zDist: ${rows.last()}")
                    assertTrue(zMfdd.isNaN() || abs(zMfdd) <= 2.5, "mfdd z $zMfdd: ${rows.last()}")
                    if (rep.timingHidden == null && !rep.buildUpBelowResolution) {
                        val zb = z(rep.buildUpS.value, rep.buildUpS.sd, t.buildUp)
                        assertTrue(abs(zb) <= 3.0, "build-up z $zb: ${rows.last()}")
                    }
                    count++
                }
                if (placement == SimPlacement.JACKET) {
                    assertTrue(d.reps.all { it.timingHidden == DrillTimingHidden.PHONE_POSITION && it.buildUpS.value == null && it.onsetJerkMps3.value == null })
                }
                assertNotNull(d.consistency)
            }
        }
        println("BrakingDrill survey ($count reps, worst |z| ${f(worst)}):\n" + rows.joinToString("\n"))
    }

    @Test
    fun aRunUpAboveTheCapExcludesTheStopAndFlagsTheSession() {
        val r = run(SimPlacement.THIGH, 7, standardStops.take(2), overCap = 46 / 3.6)
        val d = drill(r, SimPlacement.THIGH)
        assertTrue(d.overSpeedCap)
        assertEquals(DrillExclusion.EXCEEDED_SPEED_CAP, d.excluded.last().reason)
        assertTrue(d.reps.none { it.runUpMaxSpeedMps > BrakingDrill.MAX_CAP_MPS + BrakingDrill.CAP_TOLERANCE_MPS })
    }

    @Test
    fun rollingToAStopIsNotARepAndSlowStopsAreTooSlow() {
        val stops = listOf(Stop(25 / 3.6, 0.9, 0.5), Stop(3.0, 2.0, 0.3), Stop(30 / 3.6, 3.0, 0.5))
        val r = run(SimPlacement.THIGH, 11, stops)
        val d = drill(r, SimPlacement.THIGH)
        val reasons = d.excluded.map { it.reason }
        assertTrue(DrillExclusion.NO_FIRM_BRAKING in reasons, "$reasons")
        assertTrue(DrillExclusion.TOO_SLOW in reasons || DrillExclusion.NO_FIRM_BRAKING in reasons.drop(1), "$reasons")
        assertTrue(abs(d.reps.last().peakDecelMps2.value!! - 3.0) < 1.0)
    }

    @Test
    fun aBrakingDrillNeverReportsAReactionTimeAndRoundTripsAsJson() {
        val r = run(SimPlacement.MOUNTED, 3, standardStops.take(3))
        val json = WireJson.analyzeBrakingDrill(r.processor, """{"targetSpeedMps":8.333,"phonePosition":"MOUNTED","extra":1}""")
        assertFalse(json.contains("reaction", ignoreCase = true))
        val back = app.ridebuddy.core.model.RideJson.decodeFromString(BrakingDrillResult.serializer(), json)
        assertEquals(1, back.schemaVersion)
        assertEquals(DrillPhonePosition.MOUNTED, back.options.phonePosition)
        assertTrue(back.reps.isNotEmpty())
        assertFailsWith<IllegalArgumentException> { WireJson.analyzeBrakingDrill(r.processor, """{"targetSpeedMps":15}""") }
    }

    // ---------------------------------------------------------------- synthetic edge cases on the Input API

    /** A 20 Hz series: accelerate to [v0], brake at [decel] (linear 0.4 s ramp), stop; [yaw] rad/s while braking. */
    private fun synthetic(v0: Double, decel: Double, yaw: Double = 0.0, gapAtS: Double? = null, imu: Boolean = true): BrakingDrill.Input {
        val hz = 20.0
        val speed = ArrayList<Double>()
        val acc = ArrayList<Double>()
        val yawR = ArrayList<Double>()
        var v = 0.0
        var t = 0.0
        fun push(a: Double, y: Double) {
            speed.add(v); acc.add(a); yawR.add(y)
            v = max(0.0, v + a / hz); t += 1 / hz
        }
        repeat(40) { push(0.0, 0.0) }
        while (v < v0) push(2.0, 0.0)
        repeat(40) { push(0.0, 0.0) }
        var tau = 0.0
        while (v > 0.0) {
            push(-decel * minOf(1.0, tau / 0.4), yaw)
            tau += 1 / hz
        }
        repeat(60) { push(0.0, 0.0) }
        val n = speed.size
        val sp = speed.toDoubleArray()
        val gapIdx = gapAtS?.let { (it * hz).toInt() }
        if (gapIdx != null) for (k in gapIdx until gapIdx + 5) sp[k] = Double.NaN
        return BrakingDrill.Input(
            rideId = "01928f3e-7c1a-7b4e-9a2d-000000000099", tickHz = hz, startNs = 0L, tNs = LongArray(n) { (it * 1e9 / hz).toLong() },
            speed = sp, speedSd = DoubleArray(n) { 0.15 }, longAccel = acc.toDoubleArray(), longAccelSd = DoubleArray(n) { 0.25 },
            yawRate = yawR.toDoubleArray(), longFromImu = BooleanArray(n) { imu }, placement = Array(n) { Placement.BODY }, lagConverged = true,
        )
    }

    @Test
    fun turningWhileBrakingIsNotAStraightStop() {
        val d = BrakingDrill.analyze(synthetic(8.0, 3.0, yaw = 0.25), BrakingDrillOptions())
        assertEquals(listOf(DrillExclusion.NOT_STRAIGHT), d.excluded.map { it.reason })
        assertTrue(d.reps.isEmpty())
    }

    @Test
    fun aGapDuringTheStopExcludesIt() {
        val input = synthetic(8.0, 3.0)
        val brakeStart = input.longAccel.indexOfFirst { it < -0.5 }
        val d = BrakingDrill.analyze(synthetic(8.0, 3.0, gapAtS = (brakeStart + 10) / 20.0), BrakingDrillOptions())
        assertTrue(d.reps.isEmpty())
        assertTrue(d.excluded.any { it.reason == DrillExclusion.DATA_GAP }, "${d.excluded}")
    }

    @Test
    fun exactSyntheticStopIsMeasuredExactlyAndGnssSourcedStopsHideTiming() {
        val d = BrakingDrill.analyze(synthetic(8.0, 3.0), BrakingDrillOptions(phonePosition = DrillPhonePosition.TROUSER_POCKET))
        val rep = d.reps.single()
        assertEquals(3.0, rep.peakDecelMps2.value!!, 0.05)
        // Onset at 0.6 m/s² (20 % of 3) on a 0.4 s ramp = 0.08 s in; distance ≈ v²/2a plus the ramp share.
        assertTrue(abs(rep.stoppingDistanceM.value!! - 8.0 * 8.0 / 6.0) < 1.5, "${rep.stoppingDistanceM}")
        assertEquals(0.28, rep.buildUpS.value!!, 0.06) // 20 % → 90 % of a 0.4 s ramp
        assertNull(rep.timingHidden)
        val g = BrakingDrill.analyze(synthetic(8.0, 3.0, imu = false), BrakingDrillOptions())
        assertEquals(DrillTimingHidden.FORWARD_AXIS_NOT_LEARNT, g.reps.single().timingHidden)
        assertEquals(Confidence.LOW, g.reps.single().peakDecelMps2.confidence)
    }

    @Test
    fun consistencyNeedsThreeRepsAndSeparatesNoiseFromRealSpread() {
        fun session(decels: List<Double>): BrakingDrillResult {
            val parts = decels.map { synthetic(8.0, it) }
            val n = parts.sumOf { it.tNs.size }
            fun cat(f: (BrakingDrill.Input) -> DoubleArray) = parts.flatMap { f(it).toList() }.toDoubleArray()
            return BrakingDrill.analyze(
                BrakingDrill.Input(
                    "01928f3e-7c1a-7b4e-9a2d-000000000098", 20.0, 0L, LongArray(n) { (it * 1e9 / 20).toLong() }, cat { it.speed }, cat { it.speedSd },
                    cat { it.longAccel }, cat { it.longAccelSd }, cat { it.yawRate }, BooleanArray(n) { true }, Array(n) { Placement.BODY }, true,
                ),
                BrakingDrillOptions(),
            )
        }
        assertNull(session(listOf(3.0, 3.1)).consistency)
        val steady = session(listOf(3.0, 3.05, 2.95, 3.0)).consistency!!.peakDecelMps2!!
        assertTrue(steady.withinMeasurementNoise, "$steady")
        val varied = session(listOf(2.0, 4.0, 3.0, 5.0)).consistency!!.peakDecelMps2!!
        assertFalse(varied.withinMeasurementNoise)
        assertTrue(varied.cvPct > 25)
    }

    private fun f(x: Double?) = if (x == null) "—" else ((x * 100).toLong() / 100.0).toString()
}
