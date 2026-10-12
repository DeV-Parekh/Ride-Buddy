package app.ridebuddy.core.scenario

import app.ridebuddy.core.estimation.MotionTracker
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.InsightKey
import app.ridebuddy.core.model.MotionState
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.Scenarios.pullAway
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimRuns
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * Adverse conditions from the core accuracy audit (docs/research/audit-core-accuracy.md §4). Each test reproduces a
 * case where a wrong value used to be shown, and states the bound the fix must keep.
 */
class AdverseConditionsTest {
    private val seeds = listOf(1L, 2L)

    /** Audit H1: a rigid mount at constant speed looks like rest to the IMU; a GNSS gap must not become a stop. */
    @Test
    fun constantSpeedOutageIsNotAStop() {
        val route = RouteBuilder().pullAway(20.0).straight(60.0).gnssOutage(60.0).straight(100.0).speedTo(0.0, 2.0).stop(5.0).build()
        val outage = route.gnssOutages.single()
        val cases = listOf(
            SimOptions(placement = SimPlacement.MOUNTED, engineVibration = true),
            SimOptions(placement = SimPlacement.MOUNTED, engineVibration = false), // an EV, or a very smooth engine
            SimOptions(placement = SimPlacement.THIGH),
        )
        for (o in cases) for (seed in seeds) {
            val run = SimHarness.run(route, o, seed, livePollHz = 2.0)
            val tag = "${o.placement}/vib=${o.engineVibration}/$seed"
            val inside = run.live.filter { run.truth.sAt(it.tNs) in (outage.first + 2)..(outage.second - 1) }
            assertTrue(inside.isNotEmpty(), tag)
            assertTrue(inside.all { it.motion == MotionState.MOVING }, "$tag: a stop was reported inside the GNSS gap")
            val err = inside.maxOf { abs((it.speedMps.value ?: 0.0) - run.truth.at(run.truth.speed, run.truth.sAt(it.tNs))) }
            assertTrue(err <= 3.0, "$tag: live speed error $err m/s inside the gap")
            val d = run.result.summary.distanceM
            val truth = run.truth.totalDistance
            val e = assertNotNull(d.value) - truth
            assertTrue(abs(e) / truth <= 0.02, "$tag: distance error ${e / truth * 100} %")
            assertTrue(abs(e) <= 2 * (d.sd ?: 0.0) + 1.0, "$tag: distance error $e m vs sd ${d.sd}")
            assertTrue(abs(SimEval(run).distanceRelError()) <= 0.02, tag)
        }
    }

    /**
     * Audit H2: recording started while already riding, and the first fix(es) carry a bogus speed. The filter must not
     * start from one unconfirmed fix, and the ride's max speed must not take it.
     */
    @Test
    fun recordingStartedWhileMovingWithBadFirstFix() {
        val route = RouteBuilder().pullAway(15.0).straight(150.0).speedTo(0.0, 2.0).stop(5.0).build()
        val truthMax = 15.0
        for (p in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH)) for (bogus in listOf(15.0, 30.0)) for (badFixes in listOf(1, 2)) {
            val opts = SimOptions(placement = p)
            val cut = opts.t0Ns + 30_000_000_000L
            var corrupted = 0
            val run = SimHarness.run(route, opts, 3, livePollHz = 2.0, transform = { x ->
                val t = when (x) {
                    is AccelSample -> x.tNs
                    is GyroSample -> x.tNs
                    is GnssFix -> x.tNs
                    is BaroSample -> x.tNs
                    else -> Long.MAX_VALUE
                }
                when {
                    t < cut -> null
                    x is GnssFix && corrupted < badFixes && x.speedMps != null -> {
                        corrupted++
                        x.copy(speedMps = x.speedMps!! + bogus)
                    }
                    else -> x
                }
            })
            val tag = "$p/+$bogus/x$badFixes"
            val max = run.result.summary.speed.maxMps
            val v = assertNotNull(max.value, tag)
            assertTrue(v <= truthMax + 0.6 || max.confidence == Confidence.LOW, "$tag: post-ride max speed $v (${max.confidence}), truth $truthMax")
            val liveMax = run.live.last().maxSpeedMps
            val lv = assertNotNull(liveMax.value, tag)
            assertTrue(lv <= truthMax + 0.6 || liveMax.confidence == Confidence.LOW, "$tag: live max speed $lv (${liveMax.confidence}), truth $truthMax")
        }
    }

    /** Truth moving time under the contract's own hysteresis (STOPPED < 0.5 m/s for 3 s, MOVING again at 1 m/s). */
    private fun truthMovingS(run: app.ridebuddy.core.sim.SimRun): Double {
        val m = MotionTracker()
        val t = run.truth.tS
        for (i in 1 until t.size) m.onTick(t[i] - t[i - 1], run.truth.speed[i], walking = false)
        return m.movingTimeS
    }

    /**
     * Audit H5: city stop-and-go with noisy Doppler (folded at zero) must not inflate distance and moving time, and
     * whatever error remains must sit inside the stated sd, never behind a confident HIGH.
     */
    @Test
    fun urbanStopAndGoKeepsTimeAndDistanceHonest() {
        val b = RouteBuilder().stop(8.0)
        repeat(12) { b.speedTo(4.0, 1.5).straight(20.0).speedTo(1.2, 1.0).straight(15.0).speedTo(0.0, 1.5).stop(25.0) }
        val route = b.build()
        val urban = SimOptions(
            placement = SimPlacement.THIGH,
            gnssSpeedSigmaRange = 0.4..0.7,
            gnssPosSigmaRange = 5.0..10.0,
            multipathProbability = 0.03,
        )
        for (o in listOf(urban, urban.copy(placement = SimPlacement.MOUNTED))) for (seed in seeds) {
            val run = SimHarness.run(route, o, seed)
            val tag = "${o.placement}/$seed"
            val s = run.result.summary
            val dTruth = run.truth.totalDistance
            val d = assertNotNull(s.distanceM.value, tag)
            val dErr = d - dTruth
            assertTrue(abs(dErr) <= 2 * (s.distanceM.sd ?: 0.0) + 2.0, "$tag: distance error $dErr m vs sd ${s.distanceM.sd}")
            assertTrue(abs(dErr) / dTruth <= 0.03, "$tag: distance error ${dErr / dTruth * 100} %")
            // HIGH means sd ≤ 1 % (CONTRACTS §3.2), so a HIGH distance must be within 2 %.
            if (s.distanceM.confidence == Confidence.HIGH) assertTrue(abs(dErr) / dTruth <= 0.02, "$tag: HIGH distance off by ${dErr / dTruth * 100} %")
            val mTruth = truthMovingS(run)
            val mErr = s.durations.movingTimeS - mTruth
            assertTrue(abs(mErr) / mTruth <= 0.10, "$tag: moving time ${s.durations.movingTimeS} s vs truth $mTruth s")
            val avg = s.speed.movingAvgMps
            val avgTruth = dTruth / mTruth
            val aErr = assertNotNull(avg.value, tag) - avgTruth
            assertTrue(abs(aErr) <= 2 * (avg.sd ?: 0.0) + 0.02, "$tag: moving average ${avg.value} vs truth $avgTruth, sd ${avg.sd}")
            if (avg.confidence == Confidence.HIGH) assertTrue(abs(aErr) / avgTruth <= 0.03, "$tag: HIGH moving average off by ${aErr / avgTruth * 100} %")
        }
    }

    /**
     * Audit H3: without a barometer (e.g. the POCO X5 Pro) a flat ride must not report the GNSS altitude noise as
     * climbing; whatever remains must sit inside its sd, and a gain that is not clearly above its sd is LOW.
     */
    @Test
    fun flatRideElevationIsNotNoise() {
        val b = RouteBuilder().pullAway(12.0)
        repeat(8) {
            b.straight(200.0).corner(60.0, 90.0, right = it % 2 == 0).straight(30.0).speedTo(0.0, 1.5).stop(20.0).speedTo(12.0, 1.5)
        }
        val route = b.straight(30.0).speedTo(0.0, 2.0).stop(5.0).build()
        val openSky = SimOptions(placement = SimPlacement.THIGH, baro = false)
        val urban = openSky.copy(gnssPosSigmaRange = 5.0..10.0)
        for ((name, o) in listOf("open" to openSky, "urban" to urban)) for (seed in listOf(1L, 2L, 3L)) {
            val run = SimHarness.run(route, o, seed)
            val g = run.result.summary.elevation.gainM
            val tag = "$name/$seed"
            val gain = assertNotNull(g.value, tag)
            val sd = assertNotNull(g.sd, tag)
            assertTrue(gain <= maxOf(10.0, 2 * sd), "$tag: flat ride gain $gain m (${g.confidence}, sd $sd)")
            if (gain < 3 * sd) assertTrue(g.confidence == Confidence.LOW, "$tag: gain $gain m with sd $sd is ${g.confidence}, must be LOW")
        }
    }

    /**
     * Audit H6: a bag swings on the rider's back, so its yaw is not the bike's. Lean maxima must be LOW, live and
     * post-ride, and no insight may rest on bag lean or bag-detected corners.
     */
    @Test
    fun bagNeverProducesLeanInsightsOrConfidentMaxima() {
        val cornerInsights = setOf(
            InsightKey.BRAKING_DONE_BEFORE_TURN_IN, InsightKey.TRAIL_BRAKING_USED, InsightKey.MID_CORNER_BRAKING_FREQUENT,
            InsightKey.LEAN_BALANCE_LEFT_LESS, InsightKey.LEAN_BALANCE_RIGHT_LESS,
        )
        for (seed in listOf(1L, 2L, 3L)) {
            val run = SimRuns.twisty(SimPlacement.BAG, seed)
            val tag = "BAG/$seed"
            val lean = run.result.summary.lean
            for (m in listOf(lean.maxLeftRad, lean.maxRightRad)) {
                assertTrue(m.confidence == null || m.confidence == Confidence.LOW, "$tag: post-ride max lean ${m.confidence}")
            }
            val last = run.live.last()
            for (m in listOf(last.maxLeanLeftRad, last.maxLeanRightRad)) {
                assertTrue(m.confidence == null || m.confidence == Confidence.LOW, "$tag: live max lean ${m.confidence}")
            }
            val bad = run.result.style.insights.filter { it.key in cornerInsights }
            assertTrue(bad.isEmpty(), "$tag: corner/lean insights from a bag: ${bad.map { it.key }}")
            assertTrue(run.result.corners.all { it.confidence == Confidence.LOW }, "$tag: a bag-detected corner is above LOW")
        }
    }

    /**
     * Audit H4: on a highway the forward axis used to decay on every straight, so hard braking was measured from 1 Hz
     * GNSS speed alone: onset jerk read ≈ 6× low and abrupt riding scored EXCELLENT in a pocket. Same riding must give
     * the same braking band in every placement, with every hard brake found.
     */
    @Test
    fun highwayAbruptBrakingIsNotSmooth() {
        val b = RouteBuilder().pullAway(25.0)
        repeat(10) { b.straight(120.0).speedTo(12.0, 6.0, 0.3).straight(5.0).speedTo(25.0, 2.0) }
        val route = b.straight(20.0).speedTo(0.0, 2.0).stop(5.0).build()
        val confidentBands = HashMap<SimPlacement, app.ridebuddy.core.model.TraitBand?>()
        for (p in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH, SimPlacement.JACKET)) {
            val run = SimHarness.run(route, SimOptions(placement = p), 4)
            val hard = run.result.extras.brakingEvents.filter { it.peakMps2 >= 4.0 }
            assertTrue(hard.size == 10, "$p: found ${hard.size} of 10 hard brakes")
            val onset = hard.mapNotNull { it.onsetJerkMps3 }
            // Either the jerk is measured right, or it is withheld (a phone that is not rigidly coupled smears it).
            if (onset.size >= 8) {
                val median = onset.sorted()[onset.size / 2]
                assertTrue(median in 10.0..30.0, "$p: median onset jerk $median m/s³ (truth 20)")
            }
            val trait = run.result.style.traits.brakingSmoothness
            val confident = trait.confidence != null && trait.confidence!! >= Confidence.MEDIUM
            if (confident) {
                assertTrue(trait.band != app.ridebuddy.core.model.TraitBand.EXCELLENT, "$p: abrupt braking scored ${trait.band} (${trait.score})")
                confidentBands[p] = trait.band
            }
            val maxB = run.result.summary.accel.maxBrakingMps2
            val mb = assertNotNull(maxB.value, p.toString())
            assertTrue(mb >= 4.5 || maxB.confidence == Confidence.LOW, "$p: max braking $mb (${maxB.confidence}), truth 6")
        }
        assertTrue(SimPlacement.MOUNTED in confidentBands, "the rigid mount must measure braking smoothness")
        assertTrue(confidentBands.values.toSet().size == 1, "confident braking bands differ by placement: $confidentBands")
    }
}
