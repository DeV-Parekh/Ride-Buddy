package app.ridebuddy.core.scenario

import app.ridebuddy.core.AnalysisNote
import app.ridebuddy.core.analysis.SolarPosition
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.ElevationSource
import app.ridebuddy.core.model.GradeKind
import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.model.SunState
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sim.Route
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.Scenarios.pullAway
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimRun
import app.ridebuddy.core.sim.SimRuns
import app.ridebuddy.core.CornerTrace
import kotlin.math.abs
import kotlin.math.sqrt
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** v1.9 features: day/twilight/night (A8), climbs (A7), corner traces (A4) and their isolation. */
class RideFeaturesTest {
    // ------------------------------------------------------------------------------------------------ A8 light

    @Test
    fun solarPositionMatchesMeeusWorkedExamplesAndSeasons() {
        // Meeus, Astronomical Algorithms (2nd ed.) example 25.a: 1992-10-13 0h TD, apparent declination −7.78507°;
        // example 28.a: equation of time +13 min 42.6 s.
        val t = isoMs("1992-10-13T00:00:00.000Z")
        assertTrue(abs(SolarPosition.declinationDeg(t) - -7.78507) <= 0.01, "declination ${SolarPosition.declinationDeg(t)}")
        assertTrue(abs(SolarPosition.equationOfTimeMin(t) - 13.71) <= 0.1, "equation of time ${SolarPosition.equationOfTimeMin(t)}")
        // June solstice 2026-06-21 08:24 UTC: declination = obliquity ≈ 23.436°; March equinox 2026-03-20 14:46 UTC: 0°.
        assertTrue(abs(SolarPosition.declinationDeg(isoMs("2026-06-21T08:24:00.000Z")) - 23.436) <= 0.02)
        assertTrue(abs(SolarPosition.declinationDeg(isoMs("2026-03-20T14:46:00.000Z"))) <= 0.03)
        // Solar noon at Greenwich on the equinox: the Sun is at 90° − |decl| ≈ 90° and the elevation peaks at 12:00 − EoT.
        val noon = isoMs("2026-03-20T12:00:00.000Z") - (SolarPosition.equationOfTimeMin(isoMs("2026-03-20T12:00:00.000Z")) * 60_000).toLong()
        assertTrue(SolarPosition.elevationDeg(noon, 0.0, 0.0) > 89.5)
        assertTrue(SolarPosition.elevationDeg(noon, 0.0, 0.0) >= SolarPosition.elevationDeg(noon + 600_000, 0.0, 0.0))
    }

    /** Sunset at Chennai on 2025-10-05 is ≈ 12:28 UTC (17:58 IST): a 45-min cruise from 12:15 UTC crosses it and dusk. */
    private val sunsetRun: SimRun by lazy {
        val startUtcMs = isoMs("2025-10-05T12:15:00.000Z")
        val o = SimOptions(placement = SimPlacement.THIGH)
        val route = RouteBuilder().pullAway(16.0).straight(2600.0).speedTo(0.0, 2.5, 0.5).stop(5.0).build()
        SimHarness.run(route, o.copy(bootToUtcNs = startUtcMs * 1_000_000L - o.t0Ns), 21)
    }

    @Test
    fun sunsetRideSplitsTimeAndDistanceByLightWithinTheirUncertainty() {
        val run = sunsetRun
        val s = run.result.summary
        val light = assertNotNull(s.light)
        assertEquals(Confidence.HIGH, light.confidence)
        assertEquals(SunState.DAY, light.startState)
        assertEquals(listOf(SunState.CIVIL_TWILIGHT, SunState.NIGHT), light.transitions.map { it.state })
        // Truth: the true time and position of every 20 Hz truth sample while moving.
        val truth = run.truth
        val bootToUtcNs = isoMs("2025-10-05T12:15:00.000Z") * 1_000_000L - SimOptions().t0Ns
        val tTime = DoubleArray(3)
        val tDist = DoubleArray(3)
        var prevState: SunState? = null
        val crossings = ArrayList<Double>()
        for (i in 1 until truth.tS.size) {
            val utcMs = (truth.nsAt(truth.tS[i]) + bootToUtcNs) / 1_000_000L
            val st = SolarPosition.state(SolarPosition.elevationDeg(utcMs, truth.lat[i], truth.lon[i]))
            if (prevState != null && st != prevState) crossings.add(truth.tS[i])
            prevState = st
            if (truth.speed[i] >= 1.0) tTime[st.ordinal] += truth.tS[i] - truth.tS[i - 1]
            tDist[st.ordinal] += truth.distance[i] - truth.distance[i - 1]
        }
        assertEquals(2, crossings.size)
        light.transitions.zip(crossings).forEach { (tr, t) -> assertTrue(abs(tr.offsetS - t) <= 1.0, "transition ${tr.offsetS} vs truth $t") }
        val buckets = listOf(light.day, light.civilTwilight, light.night)
        for ((k, b) in buckets.withIndex()) {
            val time = assertNotNull(b.movingTimeS.value)
            val dist = assertNotNull(b.distanceM.value)
            assertTrue(abs(time - tTime[k]) <= 5.0, "state $k moving time $time vs truth ${tTime[k]}")
            assertTrue(abs(dist - tDist[k]) <= 2 * (b.distanceM.sd ?: 0.0) + 0.005 * truth.totalDistance, "state $k distance $dist ± ${b.distanceM.sd} vs truth ${tDist[k]}")
            assertTrue(b.movingTimeS.sd!! >= 60.0, "each state here is bounded by at least one transition: ±1 min")
        }
        // The buckets add up to the ride's own distance (no second distance).
        assertTrue(abs(buckets.sumOf { it.distanceM.value!! } - s.distanceM.value!!) <= 0.3)
        assertEquals(0.0, light.unknownMovingTimeS)
    }

    @Test
    fun lightIsNullWithoutGnssAndLowWithMockLocation() {
        val route = RouteBuilder().pullAway(12.0).straight(40.0).speedTo(0.0, 2.5, 0.5).stop(5.0).build()
        val noGnss = SimHarness.run(route, SimOptions(placement = SimPlacement.THIGH), 31, transform = { s -> if (s is GnssFix) null else s })
        assertNull(noGnss.result.summary.light, "no GNSS time and position: no light statistics")
        val mock = SimHarness.run(route, SimOptions(placement = SimPlacement.THIGH), 31, transform = { s -> if (s is GnssFix) s.copy(isMock = true) else s })
        assertEquals(Confidence.LOW, assertNotNull(mock.result.summary.light).confidence)
    }

    // ------------------------------------------------------------------------------------------------ A7 climbs

    /** Ghat: 6 % for ≈ 3 km, 1 km flat, 10 % for ≈ 0.8 km, flat, then −8 % for ≈ 1.8 km (at 12 m/s). */
    private fun ghat(): Route = RouteBuilder().pullAway(12.0).straight(30.0)
        .gradeTo(0.06, 10.0).straight(240.0).gradeTo(0.0, 10.0).straight(85.0)
        .gradeTo(0.10, 10.0).straight(57.0).gradeTo(0.0, 10.0).straight(60.0)
        .gradeTo(-0.08, 10.0).straight(140.0).gradeTo(0.0, 10.0).straight(30.0)
        .speedTo(0.0, 2.5, 0.5).stop(5.0).build()

    /** True height change and horizontal length of the programmed grade sections (ramp start to ramp end). */
    private fun truthSections(run: SimRun): List<Pair<Double, Double>> {
        val t = run.truth
        val starts = listOf(54.6, 54.6 + 260.0 + 85.0, 54.6 + 260.0 + 85.0 + 77.0 + 60.0) // pullAway(12) = 24.6 s, then 30 s flat
        val durations = listOf(260.0, 77.0, 160.0)
        return starts.zip(durations).map { (a, d) ->
            val i = t.indexAt(a)
            val j = t.indexAt(a + d)
            Pair(t.alt[j] - t.alt[i], t.distance[j] - t.distance[i])
        }
    }

    private fun checkClimbs(run: SimRun, label: String, maxErrM: Double) {
        val climbs = assertNotNull(run.result.summary.climbs, label)
        val segs = climbs.segments
        assertEquals(listOf(GradeKind.CLIMB, GradeKind.CLIMB, GradeKind.DESCENT), segs.map { it.kind }, "$label segments $segs")
        val truth = truthSections(run)
        println("A7 $label truth $truth")
        for (sg in segs) println("A7 $label ${sg.kind} ${sg.start.offsetS}..${sg.end.offsetS} dh ${sg.heightChangeM} L ${sg.lengthM} g ${sg.meanGradeRatio} max ${sg.maxGradeRatio}")
        for ((k, seg) in segs.withIndex()) {
            val (dh, len) = truth[k]
            val est = assertNotNull(seg.heightChangeM.value)
            val sd = assertNotNull(seg.heightChangeM.sd)
            assertTrue(abs(est - dh) <= 2 * sd + 1.0 && abs(est - dh) <= maxErrM, "$label seg $k height ${est} ± $sd vs truth $dh")
            val g = assertNotNull(seg.meanGradeRatio.value)
            val trueGrade = dh / len
            assertTrue(abs(g - trueGrade) <= 2 * seg.meanGradeRatio.sd!! + 0.004, "$label seg $k grade $g ± ${seg.meanGradeRatio.sd} vs ${trueGrade}")
            val programmed = listOf(0.06, 0.10, -0.08)[k]
            assertTrue(abs(seg.maxGradeRatio.value!! - programmed) <= 2 * seg.maxGradeRatio.sd!! + 0.01, "$label seg $k steepest ${seg.maxGradeRatio.value} ± ${seg.maxGradeRatio.sd} vs $programmed")
            assertTrue(abs(seg.lengthM.value!! - len) <= 2 * seg.lengthM.sd!! + 0.1 * len, "$label seg $k length ${seg.lengthM.value} ± ${seg.lengthM.sd} vs $len")
            assertNotNull(seg.start.lat)
        }
        // Consistent with the elevation gain on the same profile.
        val gain = run.result.summary.elevation.gainM
        assertTrue(segs.filter { it.kind == GradeKind.CLIMB }.sumOf { it.heightChangeM.value!! } <= gain.value!! + 2 * (gain.sd ?: 0.0), "$label climbs vs gain $gain")
    }

    @Test
    fun ghatClimbsWithABarometerAreHighAndInsideTheirUncertainty() {
        for (seed in listOf(51L, 52L)) {
            val run = SimHarness.run(ghat(), SimOptions(placement = SimPlacement.THIGH, baro = true), seed)
            val c = assertNotNull(run.result.summary.climbs)
            assertTrue(c.source == ElevationSource.BARO || c.source == ElevationSource.FUSED, "barometer source ${c.source}")
            assertEquals(20.0, c.minHeightChangeM)
            checkClimbs(run, "baro/$seed", maxErrM = 8.0)
            assertTrue(c.segments.all { it.heightChangeM.confidence == Confidence.HIGH }, "baro height HIGH: ${c.segments.map { it.heightChangeM }}")
            assertEquals(200.0, c.segments[0].maxGradeWindowM)
        }
    }

    @Test
    fun ghatClimbsFromGnssOnlyUseStricterThresholdsAndNeverHigh() {
        for (seed in listOf(51L, 52L, 53L)) {
            val run = SimHarness.run(ghat(), SimOptions(placement = SimPlacement.THIGH), seed)
            val c = assertNotNull(run.result.summary.climbs)
            assertEquals(ElevationSource.GNSS, c.source)
            assertEquals(30.0, c.minHeightChangeM)
            assertEquals(500.0, c.minLengthM)
            checkClimbs(run, "gnss/$seed", maxErrM = 30.0)
            assertTrue(c.segments.all { it.confidence != Confidence.HIGH && it.meanGradeRatio.confidence != Confidence.HIGH })
        }
    }

    @Test
    fun aFlatRideHasNoClimbs() {
        for (seed in 1L..3L) {
            val c = SimRuns.twisty(SimPlacement.THIGH, seed).result.summary.climbs
            assertTrue(c == null || c.segments.isEmpty(), "flat twisty road seed $seed: ${c?.segments}")
        }
    }

    // ------------------------------------------------------------------------------------------------ A4 traces

    private fun traceSamples(t: CornerTrace) = t.speedMps.indices.map { t.startOffsetS + it * t.sampleIntervalS }

    @Test
    fun cornerTracesFollowTheTruthAndStayCompact() {
        for (p in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH)) for (seed in 1L..2L) {
            val run = SimRuns.twisty(p, seed)
            val r = run.result
            assertEquals(r.corners.size, r.extras.cornerTraces.size, "$p/$seed one trace per corner")
            assertTrue(!r.extras.cornerTracesTruncated && r.extras.analysisNotes.isEmpty())
            val truth = run.truth
            val longErr = ArrayList<Double>()
            val latErr = ArrayList<Double>()
            val peakErr = ArrayList<Double>()
            val latSd = ArrayList<Double>()
            var bytes = 0
            for ((c, t) in r.corners.zip(r.extras.cornerTraces)) {
                assertEquals(c.index, t.cornerIndex)
                assertTrue(t.sampleIntervalS == 0.1 || (t.sampleIntervalS == 0.2 && c.durationS + 6 > 29.9), "interval ${t.sampleIntervalS} for ${c.durationS} s")
                val n = t.speedMps.size
                assertTrue(listOf(t.leanRad, t.bikeLeanRad, t.longAccelMps2, t.latAccelMps2).all { it.size == n } && t.confidence.length == n)
                assertTrue(t.startOffsetS <= c.entry.offsetS - 2.9 || t.startOffsetS <= 0.1, "trace starts 3 s before entry")
                assertTrue(t.startOffsetS + (n - 1) * t.sampleIntervalS >= c.exit.offsetS + 2.8 || n == 300)
                for ((j, ts) in traceSamples(t).withIndex()) {
                    if (ts < c.entry.offsetS || ts > c.exit.offsetS) continue
                    t.longAccelMps2[j]?.let { longErr.add(it - truth.at(truth.longAccel, ts)) }
                    t.latAccelMps2[j]?.let { latErr.add(it - truth.at(truth.latAccel, ts)) }
                    if (t.latAccelMps2[j] != null) latSd.add(t.sd.latAccelMps2 ?: 0.0)
                }
                // Peak combined acceleration vs the truth's (sustained 0.3 s) in the corner.
                val peak = t.peakCombinedAccelMps2
                if (peak.value != null) {
                    var truthPeak = 0.0
                    var i = truth.indexAt(c.entry.offsetS)
                    while (i < truth.tS.size && truth.tS[i] <= c.exit.offsetS) {
                        val w = (maxOf(0, i - 3)..minOf(truth.tS.size - 1, i + 3)).minOf { k -> sqrt(truth.longAccel[k] * truth.longAccel[k] + truth.latAccel[k] * truth.latAccel[k]) }
                        truthPeak = maxOf(truthPeak, w)
                        i++
                    }
                    peakErr.add(peak.value!! - truthPeak)
                }
                bytes += RideJson.encodeToString(CornerTrace.serializer(), t).length
            }
            val rmsLong = SimEval.rms(longErr)
            val rmsLat = SimEval.rms(latErr)
            val rmsPeak = SimEval.rms(peakErr)
            val perCorner = bytes / r.extras.cornerTraces.size
            val within2Sd = latErr.zip(latSd).count { (e, sd) -> abs(e) <= 2 * sd }.toDouble() / latErr.size
            println("A4 $p/$seed traces: long RMS ${f(rmsLong)}, lat RMS ${f(rmsLat)} m/s² (${f(within2Sd)} within 2 sd), peak combined RMS ${f(rmsPeak)}, ${perCorner} B/corner")
            val bound = if (p == SimPlacement.MOUNTED) 0.3 else 0.6
            assertTrue(rmsLong <= bound, "$p/$seed long accel RMS $rmsLong")
            assertTrue(rmsLat <= bound, "$p/$seed lat accel RMS $rmsLat")
            assertTrue(rmsPeak <= bound, "$p/$seed peak combined RMS $rmsPeak")
            assertTrue(perCorner <= 6000, "$p/$seed $perCorner bytes per corner")
        }
    }

    @Test
    fun trailAndMidCornerBrakingShowInTheTraceAtTheTruthTimes() {
        val run = SimRuns.twisty(SimPlacement.THIGH, 1)
        val m = SimEval(run).corners().matches
        val byIndex = run.result.extras.cornerTraces.associateBy { it.cornerIndex }
        var checked = 0
        for (cm in m) {
            val pattern = cm.truth.expectedPattern ?: continue
            if (pattern != app.ridebuddy.core.model.BrakingPattern.TRAIL_BRAKING && pattern != app.ridebuddy.core.model.BrakingPattern.MID_CORNER) continue
            val t = assertNotNull(byIndex[cm.detected.index])
            val lt = run.truth.route.longitudinal.filter { it.braking && it.endS >= cm.truth.entryS - 5 && it.startS <= cm.truth.exitS }
                .minBy { abs(it.startS - cm.truth.entryS) }
            val span = t.braking.minByOrNull { abs(it.startOffsetS - lt.startS) }
            assertNotNull(span, "corner ${cm.detected.index}: braking span in the trace")
            // The event detector starts at −1 m/s² sustained; the truth trapezoid starts at 0, so allow the ramp.
            assertTrue(abs(span.startOffsetS - lt.startS) <= lt.rampS + 0.3, "braking start ${span.startOffsetS} vs ${lt.startS}")
            assertTrue(abs(span.endOffsetS - lt.endS) <= lt.rampS + 0.3, "braking end ${span.endOffsetS} vs ${lt.endS}")
            if (pattern == app.ridebuddy.core.model.BrakingPattern.TRAIL_BRAKING) {
                assertTrue(span.startOffsetS < cm.detected.entry.offsetS && span.endOffsetS > cm.detected.entry.offsetS, "trail braking overlaps entry")
            } else {
                assertTrue(span.startOffsetS > cm.detected.entry.offsetS, "mid-corner braking starts after entry")
            }
            checked++
        }
        assertTrue(checked >= 8, "checked $checked braking corners")
    }

    @Test
    fun bagTracesAreNeverConfidentInLateralAcceleration() {
        val run = SimHarness.run(app.ridebuddy.core.sim.Scenarios.twisty(5, 8), SimOptions(placement = SimPlacement.BAG), 5)
        for (t in run.result.extras.cornerTraces) {
            assertTrue('h' !in t.confidence && 'm' !in t.confidence, "bag trace confidence ${t.confidence}")
            assertTrue(t.peakCombinedAccelMps2.confidence != Confidence.HIGH && t.peakCombinedAccelMps2.confidence != Confidence.MEDIUM)
        }
    }

    // ------------------------------------------------------------------------------------------------ isolation

    @Test
    fun aFailingNewAnalysisNeverChangesTheRestOfTheResult() {
        val route = app.ridebuddy.core.sim.Scenarios.twisty(9, 6)
        val o = SimOptions(placement = SimPlacement.THIGH)
        val normal = SimHarness.run(route, o, 9).result
        assertNotNull(normal.summary.light)
        assertTrue(normal.extras.cornerTraces.isNotEmpty())
        for (note in AnalysisNote.entries) {
            val r = SimHarness.run(route, o, 9, onStart = { it.failAnalysisForTest = note }).result
            assertEquals(listOf(note), r.extras.analysisNotes)
            assertEquals(normal.corners, r.corners, "$note corners unchanged")
            assertEquals(normal.style, r.style, "$note style unchanged")
            when (note) {
                AnalysisNote.LIGHT_FAILED -> {
                    assertNull(r.summary.light)
                    assertEquals(normal.summary.copy(light = null), r.summary)
                }
                AnalysisNote.CLIMBS_FAILED -> {
                    assertNull(r.summary.climbs)
                    assertEquals(normal.summary.copy(climbs = null), r.summary)
                }
                AnalysisNote.CORNER_TRACES_FAILED -> {
                    assertTrue(r.extras.cornerTraces.isEmpty())
                    assertEquals(normal.summary, r.summary)
                }
            }
        }
    }

    /** "YYYY-MM-DDTHH:MM:SS.sssZ" → epoch ms (days-from-civil, H. Hinnant). */
    private fun isoMs(s: String): Long {
        var y = s.substring(0, 4).toLong()
        val m = s.substring(5, 7).toLong()
        val d = s.substring(8, 10).toLong()
        y -= if (m <= 2) 1 else 0
        val era = (if (y >= 0) y else y - 399) / 400
        val yoe = y - era * 400
        val doy = (153 * (if (m > 2) m - 3 else m + 9) + 2) / 5 + d - 1
        val doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        val days = era * 146097 + doe - 719468
        val secs = s.substring(11, 13).toLong() * 3600 + s.substring(14, 16).toLong() * 60 + s.substring(17, 19).toLong()
        return (days * 86400 + secs) * 1000
    }

    private fun f(x: Double) = ((x * 1000).toLong() / 1000.0).toString()
}
