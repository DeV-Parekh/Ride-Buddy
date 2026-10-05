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
import app.ridebuddy.core.model.Placement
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
    fun traitConfidenceIsCappedByTheQualityOfItsEvents() {
        // CONTRACTS §3.2: confidence is the minimum of the score rule and every applicable cap (audit finding:
        // traits were capped by their basis count only).
        fun corner(i: Int, cap: Confidence) = CornerStat(
            10.0 * i, 10.0 * i, if (i % 2 == 0) TurnDirection.LEFT else TurnDirection.RIGHT, 50.0, 12.0 + 0.1 * (i % 3), 11.0,
            0.4 + 0.01 * (i % 3), 0.2, 2.0, 80.0, false, BrakingPattern.NONE, cap,
        )
        fun event(i: Int, cap: Confidence) = EventStat(10.0 * i, 10.0 * i, 10.0, 3.0, 3.0, 80.0, cap)
        fun input(lowShare: Double, mock: Boolean = false, placement: Placement? = Placement.BODY) = StyleProfileBuilder.Input(
            rideId = "r", computedAt = "2026-10-05T00:00:00.000Z", movingTimeS = 1800.0, distanceM = 20_000.0,
            corners = (0 until 40).map { corner(it, if (it < lowShare * 40) Confidence.LOW else Confidence.HIGH) },
            braking = (0 until 40).map { event(it, if (it < lowShare * 40) Confidence.LOW else Confidence.HIGH) },
            acceleration = (0 until 40).map { event(it, Confidence.HIGH) },
            leanUsage = StyleProfileBuilder.leanUsage(emptyList(), null, null), hardBrakingCount = 0, baseline = null,
            mockLocation = mock, dominantPlacement = placement,
        )
        val clean = StyleProfileBuilder.traits(input(0.0))
        assertEquals(Confidence.HIGH, clean.corneringSmoothness.confidence)
        assertEquals(Confidence.HIGH, clean.brakingSmoothness.confidence)
        val few = StyleProfileBuilder.traits(input(0.2))
        assertEquals(Confidence.HIGH, few.corneringSmoothness.confidence, "a few capped events do not sink the trait")
        val many = StyleProfileBuilder.traits(input(0.5))
        assertEquals(Confidence.LOW, many.corneringSmoothness.confidence, "half the corners had an unreliable IMU")
        assertEquals(Confidence.LOW, many.brakingSmoothness.confidence)
        assertEquals(Confidence.LOW, many.cornerConsistency.confidence)
        assertEquals(Confidence.HIGH, many.accelerationSmoothness.confidence)
        assertEquals(Confidence.LOW, many.overallSmoothness.confidence, "overall is capped by its weakest part")
        val mock = StyleProfileBuilder.traits(input(0.0, mock = true))
        assertTrue(mock.byKey().values.all { it.confidence == Confidence.LOW }, "mock location: everything LOW")
        val bag = StyleProfileBuilder.traits(input(0.0, placement = Placement.BAG))
        assertEquals(Confidence.LOW, bag.corneringSmoothness.confidence, "bag lean is not the bike's")
        assertEquals(Confidence.LOW, bag.cornerConsistency.confidence)
        assertEquals(Confidence.MEDIUM, bag.brakingSmoothness.confidence)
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
        // Scores drawn from the same distribution in every third: 40 corners per third support "steady".
        val same = FatigueAnalyzer.analyze(corners(120, 7200.0) { t -> 70.0 + (t / 60).toInt() % 7 }, emptyList(), 7200.0)
        assertFalse(same.detected, "$same")
        assertTrue(same.confidence!! >= Confidence.MEDIUM, "$same")
    }

    /** [n] corners per third (first and last) of one class with the given entry speeds and smoothness scores. */
    private fun thirds(firstSpeeds: List<Double>, lastSpeeds: List<Double>, firstScore: (Int) -> Double, lastScore: (Int) -> Double): List<CornerStat> {
        fun c(t: Double, v: Double, score: Double) =
            CornerStat(t, t, TurnDirection.LEFT, 50.0, v, v, 0.4, 0.2, 2.0, score, false, BrakingPattern.NONE)
        val first = firstSpeeds.mapIndexed { i, v -> c(10.0 + 30.0 * i, v, firstScore(i)) }
        val last = lastSpeeds.mapIndexed { i, v -> c(5000.0 + 30.0 * i, v, lastScore(i)) }
        return first + last
    }

    @Test
    fun aNoisySmallSampleConsistencyChangeIsNotFatigue() {
        // Audit finding: a −2.5 % smoothness change (significant only because of the event count) plus a consistency
        // "decline" from 3 vs 3 corners was reported as fatigue at HIGH confidence.
        // Only 3 + 3 corners have a usable entry speed (the others have none), so the consistency comparison rests on
        // a CV change of 0.050 → 0.059 between two triples: pure sampling noise.
        val firstSpeeds = (0 until 30).map { if (it < 3) listOf(10.0, 10.5, 11.0)[it] else Double.NaN }
        val lastSpeeds = (0 until 30).map { if (it < 3) listOf(10.0, 10.6, 11.2)[it] else Double.NaN }
        val corners = thirds(firstSpeeds, lastSpeeds, { 80.0 + (it % 3) * 0.1 }, { 78.0 + (it % 3) * 0.1 })
        val f = FatigueAnalyzer.analyze(corners, emptyList(), 7200.0)
        assertTrue(f.evaluated)
        assertFalse(f.detected, "$f")
    }

    @Test
    fun aSignificantConsistencyDeclineIsFatigueOnItsOwn() {
        val r = app.ridebuddy.core.math.DeterministicRandom(5)
        val firstSpeeds = (0 until 30).map { 12.0 * (1 + 0.03 * r.gaussian(1.0)) }
        val lastSpeeds = (0 until 30).map { 12.0 * (1 + 0.15 * r.gaussian(1.0)) }
        val f = FatigueAnalyzer.analyze(thirds(firstSpeeds, lastSpeeds, { 75.0 + (it % 5) }, { 75.0 + (it % 5) }), emptyList(), 7200.0)
        assertTrue(f.detected, "$f")
        assertTrue(f.consistencyDeltaPct!! <= -10.0, "$f")
        assertTrue(f.confidence!! >= Confidence.MEDIUM, "$f")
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
    fun onlyRidesOfTheNewestCoreVersionAreCombined() {
        // Audit finding: scores of different core versions (different calibration) were averaged together.
        val now = 100 * day
        val old = ride(40, 30).copy(coreVersion = "0.0.9")
        val history = listOf(
            StyleAggregator.RideEntry(now - 40 * day, ride(60, 20).copy(coreVersion = "0.0.9")),
            StyleAggregator.RideEntry(now - 45 * day, ride(55, 20)),
            StyleAggregator.RideEntry(now - 5 * day, old),
            StyleAggregator.RideEntry(now - 2 * day, ride(80, 30)),
        )
        val p = StyleAggregator.rolling30d(history, now, "2026-10-05T00:00:00.000Z")!!
        assertEquals(1, p.basis.rideCount)
        assertEquals(80, p.traits.brakingSmoothness.score)
        assertEquals(CORE_VERSION, p.coreVersion)
        assertEquals(1, p.progress!!.previousWindowRideCount, "the previous window is filtered the same way")
        assertTrue(StyleAggregator.compareVersions("0.10.0", "0.9.1") > 0)
    }

    @Test
    fun ridesCappedForDataQualityKeepTheirCapWhenCombined() {
        val now = 100 * day
        fun capped(score: Int) = ride(score, 30).let { r ->
            r.copy(traits = r.traits.copy(brakingSmoothness = Trait.of(score.toDouble(), 30, emptyMap(), Confidence.LOW)))
        }
        val history = (1..5).map { StyleAggregator.RideEntry(now - it * day, capped(70)) } +
            StyleAggregator.RideEntry(now - 6 * day, ride(70, 30))
        val p = StyleAggregator.rolling30d(history, now, "x")!!
        assertEquals(Confidence.LOW, p.traits.brakingSmoothness.confidence, "5 of 6 rides were LOW for data quality")
        assertEquals(Confidence.HIGH, p.traits.accelerationSmoothness.confidence)
    }

    @Test
    fun rollingInsightsNeedATrustedTrait() {
        val now = 100 * day
        val history = listOf(
            StyleAggregator.RideEntry(now - 45 * day, ride(60, 3)),
            StyleAggregator.RideEntry(now - 2 * day, ride(80, 3)), // 3 braking events: LOW confidence
        )
        val p = StyleAggregator.rolling30d(history, now, "x")!!
        assertEquals(20.0, p.progress!!.traitDeltas[TraitKey.brakingSmoothness])
        assertTrue(p.insights.none { it.key == InsightKey.IMPROVED_VS_BASELINE }, "${p.insights}")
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
