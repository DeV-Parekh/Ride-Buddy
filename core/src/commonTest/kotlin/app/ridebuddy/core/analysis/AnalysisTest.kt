package app.ridebuddy.core.analysis

import app.ridebuddy.core.CORE_VERSION
import app.ridebuddy.core.math.Wgs84
import app.ridebuddy.core.model.BrakingPattern
import app.ridebuddy.core.model.BrakingTiming
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Fatigue
import app.ridebuddy.core.model.Insight
import app.ridebuddy.core.model.InsightKey
import app.ridebuddy.core.model.LeanUsage
import app.ridebuddy.core.model.RidingStyleProfile
import app.ridebuddy.core.model.StyleBasis
import app.ridebuddy.core.model.StyleScope
import app.ridebuddy.core.model.StyleTraits
import app.ridebuddy.core.model.Trait
import app.ridebuddy.core.model.TraitBand
import app.ridebuddy.core.model.TraitKey
import app.ridebuddy.core.model.TurnDirection
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class BrakingPatternsTest {
    private val s = 1_000_000_000L
    private fun classify(vararg events: Pair<Double, Double>) = BrakingPatterns.classify(
        entryNs = 10 * s, apexNs = 12 * s, exitNs = 14 * s,
        events = events.map { BrakingPatterns.Interval((it.first * s).toLong(), (it.second * s).toLong()) },
    ).pattern

    @Test
    fun contractDefinitions() {
        assertEquals(BrakingPattern.NONE, classify())
        assertEquals(BrakingPattern.NONE, classify(2.0 to 4.0), "ended more than 5 s before entry")
        assertEquals(BrakingPattern.BEFORE_TURN_IN, classify(6.0 to 9.5))
        assertEquals(BrakingPattern.TRAIL_BRAKING, classify(7.0 to 11.0))
        assertEquals(BrakingPattern.TRAIL_BRAKING, classify(7.0 to 12.5), "ends at apex + 0.5 s")
        assertEquals(BrakingPattern.MID_CORNER, classify(11.0 to 13.0))
        assertEquals(BrakingPattern.NONE, classify(14.5 to 16.0), "after the exit")
    }

    @Test
    fun precedenceMidCornerOverTrailOverBefore() {
        assertEquals(BrakingPattern.TRAIL_BRAKING, classify(6.0 to 8.0, 9.0 to 11.0))
        assertEquals(BrakingPattern.MID_CORNER, classify(6.0 to 8.0, 9.0 to 11.0, 12.0 to 13.0))
    }

    @Test
    fun brakingThroughTheApexCountsAsMidCorner() {
        // Contract gap (documented in core/README.md): starts before entry, continues beyond apex + 0.5 s.
        assertEquals(BrakingPattern.MID_CORNER, classify(8.0 to 13.5))
    }
}

class LongitudinalEventsTest {
    private val hz = 20.0

    /** Trapezoid of peak [peak] (signed), linear ramps of [rampS] and a hold, padded with zeros. */
    private fun trapezoid(peak: Double, rampS: Double, holdS: Double): DoubleArray {
        val pad = 40
        val ramp = (rampS * hz).toInt()
        val hold = (holdS * hz).toInt()
        val out = DoubleArray(pad + 2 * ramp + hold + pad)
        for (i in 0 until ramp) out[pad + i] = peak * (i + 0.5) / ramp
        for (i in 0 until hold) out[pad + ramp + i] = peak
        for (i in 0 until ramp) out[pad + ramp + hold + i] = peak * (ramp - i - 0.5) / ramp
        return out
    }

    @Test
    fun brakingEventPeakAndJerkAreRecovered() {
        val a = trapezoid(-4.0, 0.5, 1.0)
        val events = LongitudinalEvents.detect(a, DoubleArray(a.size) { 0.2 }, hz, LongitudinalEvent.Kind.BRAKING)
        val e = events.single()
        assertTrue(abs(e.peakMps2 - 4.0) < 0.05, "peak ${e.peakMps2}")
        // Linear ramps: onset and release jerk are exactly peak / ramp = 8 m/s³.
        assertTrue(abs(e.onsetJerkMps3 - 8.0) < 0.5, "onset jerk ${e.onsetJerkMps3}")
        assertTrue(abs(e.releaseJerkMps3 - 8.0) < 0.5, "release jerk ${e.releaseJerkMps3}")
        assertTrue(LongitudinalEvents.detect(a, DoubleArray(a.size), hz, LongitudinalEvent.Kind.ACCELERATION).isEmpty())
    }

    @Test
    fun shortOrWeakDecelerationIsNotABrakingEvent() {
        assertTrue(LongitudinalEvents.detect(trapezoid(-0.9, 0.5, 2.0), DoubleArray(140), hz, LongitudinalEvent.Kind.BRAKING).isEmpty(), "below −1 m/s²")
        val blip = trapezoid(-3.0, 0.05, 0.1) // ≥ −1 m/s² for ≈ 0.15 s only
        assertTrue(LongitudinalEvents.detect(blip, DoubleArray(blip.size), hz, LongitudinalEvent.Kind.BRAKING).isEmpty(), "shorter than 0.3 s")
    }

    @Test
    fun smootherBrakingScoresHigher() {
        val gentle = LongitudinalEvents.detect(trapezoid(-4.0, 1.0, 1.0), DoubleArray(200), hz, LongitudinalEvent.Kind.BRAKING).single()
        val abrupt = LongitudinalEvents.detect(trapezoid(-4.0, 0.2, 1.0), DoubleArray(200), hz, LongitudinalEvent.Kind.BRAKING).single()
        assertTrue(gentle.score > abrupt.score, "gentle ${gentle.score} vs abrupt ${abrupt.score}")
    }
}

class CornerDetectorTest {
    private val hz = 20.0

    /** Speed v, yaw rate from a curvature profile κ(t); a_lat = v·ψ̇. */
    private fun signals(v: Double, seconds: Double, kappa: (Double) -> Double): Triple<DoubleArray, DoubleArray, DoubleArray> {
        val n = (seconds * hz).toInt()
        val speed = DoubleArray(n) { v }
        val yaw = DoubleArray(n) { v * kappa(it / hz) }
        val lat = DoubleArray(n) { v * yaw[it] }
        return Triple(speed, yaw, lat)
    }

    private fun smoothStep(t: Double, t0: Double, t1: Double) = when {
        t <= t0 -> 0.0
        t >= t1 -> 1.0
        else -> 0.5 - 0.5 * cos(PI * (t - t0) / (t1 - t0))
    }

    private fun arc(t: Double, start: Double, ramp: Double, hold: Double, k: Double) =
        k * (smoothStep(t, start, start + ramp) - smoothStep(t, start + ramp + hold, start + 2 * ramp + hold))

    @Test
    fun aRightCornerWithEntryApexExit() {
        val (v, yaw, lat) = signals(12.0, 20.0) { t -> arc(t, 5.0, 1.0, 3.0, 1 / 40.0) }
        val c = CornerDetector.detect(v, yaw, lat, hz).single()
        assertEquals(1.0, c.sign)
        assertTrue(abs(c.headingChangeRad - 12.0 / 40.0 * 4.0) < 0.1, "heading ${c.headingChangeRad}")
        assertTrue(abs(c.entryIdx / hz - 5.0) <= 0.5, "entry ${c.entryIdx / hz}")
        assertTrue(abs(c.exitIdx / hz - 10.0) <= 0.5, "exit ${c.exitIdx / hz}")
        assertTrue(c.apexIdx / hz in 6.0..9.0, "apex on the constant-radius arc: ${c.apexIdx / hz}")
    }

    @Test
    fun laneChangeIsNotACorner() {
        // 3.5 m lane change in 3 s at 15 m/s: heading excursion ≈ 6°, far below the 20° minimum.
        val k = 3.5 * 8 * PI / (3 * 225.0 * 9.0)
        val (v, yaw, lat) = signals(15.0, 12.0) { t ->
            if (t !in 4.0..7.0) 0.0 else { val x = 2 * PI * (t - 4.0) / 3.0; k * sin(x) * (1 - cos(x)) / 2 }
        }
        assertTrue(CornerDetector.detect(v, yaw, lat, hz).isEmpty())
    }

    @Test
    fun sBendSplitsIntoTwoCornersOfOppositeDirection() {
        val (v, yaw, lat) = signals(10.0, 20.0) { t -> arc(t, 3.0, 1.0, 2.0, 1 / 25.0) - arc(t, 7.1, 1.0, 2.0, 1 / 25.0) }
        val cs = CornerDetector.detect(v, yaw, lat, hz)
        assertEquals(listOf(1.0, -1.0), cs.map { it.sign })
    }

    @Test
    fun doubleApexIsOneCorner() {
        // The curvature eases off briefly mid-corner (but the bike stays leaned): one corner, apex at the tighter part.
        val (v, yaw, lat) = signals(10.0, 20.0) { t -> arc(t, 3.0, 1.0, 1.5, 1 / 30.0) + arc(t, 5.6, 0.8, 1.5, 1 / 22.0) + 0.006 * smoothStep(t, 3.5, 4.0) * (1 - smoothStep(t, 9.0, 9.5)) }
        val c = CornerDetector.detect(v, yaw, lat, hz).single()
        assertTrue(c.apexIdx / hz in 6.4..7.9, "apex at the tighter second part: ${c.apexIdx / hz}")
    }
}

class ScoringTest {
    @Test
    fun mappingAndBands() {
        assertEquals(50.0, Scoring.map(Scoring.BRAKE_JERK_50, Scoring.BRAKE_JERK_50), 1e-9)
        assertEquals(100.0, Scoring.map(0.0, 5.0), 1e-9)
        assertTrue(Scoring.map(2.0, 5.0) > Scoring.map(4.0, 5.0))
        assertTrue(Scoring.map(-1.0, 5.0).isNaN())
        assertEquals(TraitBand.EXCELLENT, TraitBand.of(80))
        assertEquals(TraitBand.GOOD, TraitBand.of(79))
        assertEquals(TraitBand.GOOD, TraitBand.of(60))
        assertEquals(TraitBand.FAIR, TraitBand.of(59))
        assertEquals(TraitBand.FAIR, TraitBand.of(40))
        assertEquals(TraitBand.DEVELOPING, TraitBand.of(39))
    }

    @Test
    fun traitConfidenceFollowsTheBasisCount() {
        assertEquals(Confidence.LOW, Trait.of(70.0, 7, emptyMap()).confidence)
        assertEquals(Confidence.MEDIUM, Trait.of(70.0, 8, emptyMap()).confidence)
        assertEquals(Confidence.HIGH, Trait.of(70.0, 20, emptyMap()).confidence)
        assertNull(Trait.of(null, 3, emptyMap()).score)
    }

    @Test
    fun leanBalanceFollowsTheContractFormula() {
        val u = StyleProfileBuilder.leanUsage(listOf(0.1, 0.2, 0.3), maxLeft = 0.5, maxRight = 0.4)
        assertEquals((0.4 - 0.5) / 0.5, u.leftRightBalance!!, 1e-9)
    }

    @Test
    fun cornerSmoothnessDoesNotDependOnSpeed() {
        // Same lean (40°) and same roll-in timing at 12 and 20 m/s: the dynamics are identical, so are the scores.
        fun score(v: Double): Int {
            val run = SimHarness.run(Scenarios.steadyTurn(v, 40.0, 20.0), SimOptions(placement = SimPlacement.MOUNTED, engineVibration = false), 2)
            return run.result.corners.single().smoothness.score!!
        }
        val slow = score(12.0)
        val fast = score(20.0)
        assertTrue(abs(slow - fast) <= 8, "corner smoothness at 12 m/s $slow vs 20 m/s $fast")
    }
}

class FatigueAnalyzerTest {
    private fun corners(n: Int, movingS: Double, score: (Double) -> Double) = (0 until n).map {
        val t = movingS * (it + 0.5) / n
        CornerStat(t, t, if (it % 2 == 0) TurnDirection.LEFT else TurnDirection.RIGHT, 50.0, 12.0, 11.0, 0.4, 0.2, 2.0, score(t), false, BrakingPattern.NONE)
    }

    @Test
    fun notEvaluatedUnderAnHour() {
        val f = FatigueAnalyzer.analyze(corners(100, 3000.0) { 70.0 }, emptyList(), 3000.0)
        assertFalse(f.evaluated)
    }

    @Test
    fun declineInTheLastThirdIsDetected() {
        val f = FatigueAnalyzer.analyze(corners(120, 7200.0) { t -> if (t > 4800) 55.0 + (t % 7) else 75.0 + (t % 7) }, emptyList(), 7200.0)
        assertTrue(f.evaluated && f.detected, "$f")
        assertTrue(f.smoothnessDeltaPct!! <= -10.0)
        assertTrue(f.onsetOffsetS!! in 4000.0..5600.0, "onset ${f.onsetOffsetS}")
    }

    @Test
    fun steadyRidingIsNotFatigue() {
        val f = FatigueAnalyzer.analyze(corners(120, 7200.0) { t -> 70.0 + 5 * sin(t / 300) }, emptyList(), 7200.0)
        assertTrue(f.evaluated)
        assertFalse(f.detected, "$f")
    }
}

class StyleAggregatorTest {
    private val day = 86_400_000L

    private fun ride(braking: Int, basis: Int) = RidingStyleProfile(
        scope = StyleScope.RIDE, rideId = "r$braking", computedAt = "2026-10-05T00:00:00.000Z", coreVersion = CORE_VERSION,
        basis = StyleBasis(1, 3600.0, 50_000.0, 40, basis, 30),
        traits = StyleTraits(
            Trait.of(braking.toDouble(), basis, emptyMap()), Trait.of(70.0, 30, emptyMap()), Trait.of(65.0, 40, emptyMap()),
            Trait.of(60.0, 20, emptyMap()), Trait.of(68.0, 100, emptyMap()),
        ),
        brakingTiming = BrakingTiming(0.5, 0.3, 0.2, 0.0),
        leanUsage = LeanUsage(0.2, 0.4, 0.5, 0.55, 0.09),
        fatigue = Fatigue(false, false, null, null, null, null),
        insights = emptyList(),
    )

    @Test
    fun rollingProfileIsBasisWeightedAndShowsProgress() {
        val now = 100 * day
        val history = listOf(
            StyleAggregator.RideEntry(now - 45 * day, ride(60, 20)), // previous window
            StyleAggregator.RideEntry(now - 10 * day, ride(70, 10)),
            StyleAggregator.RideEntry(now - 2 * day, ride(80, 30)),
        )
        val p = StyleAggregator.rolling30d(history, now, "2026-10-05T00:00:00.000Z")!!
        assertEquals(StyleScope.ROLLING_30D, p.scope)
        assertEquals(2, p.basis.rideCount)
        assertEquals(78, p.traits.brakingSmoothness.score, "(70·10 + 80·30) / 40 = 77.5 → 78")
        assertEquals(18.0, p.progress!!.traitDeltas[TraitKey.brakingSmoothness])
        assertTrue(p.insights.any { it.key == InsightKey.IMPROVED_VS_BASELINE })
        val all = StyleAggregator.allTime(history, now, "2026-10-05T00:00:00.000Z")!!
        assertEquals(3, all.basis.rideCount)
    }

    @Test
    fun noRidesNoProfile() {
        assertNull(StyleAggregator.rolling30d(emptyList(), 0L, "x"))
    }
}

class InsightTest {
    @Test
    fun insightsNeverTalkAboutSpeedOrOtherRiders() {
        for (key in InsightKey.entries) {
            val text = InsightText.english(Insight(key, mapOf("count" to 2.0, "brakingSmoothness" to 6.0), Confidence.MEDIUM)).lowercase()
            for (banned in listOf("speed", "km/h", "fast", "faster", "quick", "rank", "other riders", "than others", "beat")) {
                assertFalse(banned in text, "insight $key mentions '$banned': $text")
            }
            assertFalse("SPEED" in key.name || "FAST" in key.name)
        }
    }
}

class RouteSimplifierTest {
    private fun line(n: Int, wobbleM: Double): List<Pair<Double, Double>> = (0 until n).map { i ->
        Wgs84.offset(12.97, 77.59, i * 10.0, if (i % 2 == 0) wobbleM else -wobbleM)
    }

    @Test
    fun straightRoadCollapsesToItsEnds() {
        val pts = line(200, 1.0)
        val s = RouteSimplifier.simplify(pts, 5.0, 2000)
        assertEquals(listOf(pts.first(), pts.last()), s)
    }

    @Test
    fun detailAboveTheToleranceIsKeptAndTheBudgetIsRespected() {
        val zigzag = line(400, 20.0)
        assertEquals(400, RouteSimplifier.simplify(zigzag, 5.0, 2000).size)
        val budget = RouteSimplifier.simplify(zigzag, 5.0, 100)
        assertTrue(budget.size <= 100)
        assertEquals(zigzag.first(), budget.first())
        assertEquals(zigzag.last(), budget.last())
    }
}
