package app.ridebuddy.core.analysis

import app.ridebuddy.core.AnalysisNote
import app.ridebuddy.core.CORE_VERSION
import app.ridebuddy.core.CornerTrace
import app.ridebuddy.core.EventInfo
import app.ridebuddy.core.TraceSd
import app.ridebuddy.core.TraceSpan
import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.RideExtras
import app.ridebuddy.core.RideResult
import app.ridebuddy.core.estimation.FixRecord
import app.ridebuddy.core.estimation.LeanModel
import app.ridebuddy.core.estimation.PlacementParams
import app.ridebuddy.core.estimation.Plausibility
import app.ridebuddy.core.estimation.RidePipeline
import app.ridebuddy.core.math.G0
import app.ridebuddy.core.math.IsoTime
import app.ridebuddy.core.math.PolylineEncoder
import app.ridebuddy.core.math.Stats
import app.ridebuddy.core.math.Wgs84
import app.ridebuddy.core.math.savitzkyGolayDerivative
import app.ridebuddy.core.math.savitzkyGolaySecondDerivative
import app.ridebuddy.core.math.slidingMin
import app.ridebuddy.core.math.wrapPi
import app.ridebuddy.core.model.AccelSummary
import app.ridebuddy.core.model.BikeLeanSummary
import app.ridebuddy.core.model.BoundingBox
import app.ridebuddy.core.model.BrakingPattern
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.ConfidenceRules
import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.CornerApex
import app.ridebuddy.core.model.CornerBraking
import app.ridebuddy.core.model.CornerCounts
import app.ridebuddy.core.model.CornerPoint
import app.ridebuddy.core.model.CornerSmoothness
import app.ridebuddy.core.model.DataQuality
import app.ridebuddy.core.model.DataQualityNote
import app.ridebuddy.core.model.Durations
import app.ridebuddy.core.model.ElevationSummary
import app.ridebuddy.core.model.LatLon
import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.model.LeanSummary
import app.ridebuddy.core.model.MeasuredValue
import app.ridebuddy.core.model.MotionState
import app.ridebuddy.core.model.ObdSummary
import app.ridebuddy.core.model.Placement
import app.ridebuddy.core.model.PlacementSummary
import app.ridebuddy.core.model.RawSegments
import app.ridebuddy.core.model.RideEvents
import app.ridebuddy.core.model.RideSummary
import app.ridebuddy.core.model.RouteSummary
import app.ridebuddy.core.model.SpeedSummary
import app.ridebuddy.core.model.StyleProfileRef
import app.ridebuddy.core.model.StyleScope
import app.ridebuddy.core.model.TurnDirection
import app.ridebuddy.core.rbr.RbrFormat
import app.ridebuddy.core.sensor.ObdSignal
import kotlin.math.abs
import kotlin.math.atan
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.roundToLong
import kotlin.math.sin
import kotlin.math.sqrt

/** Post-ride per-tick series (internal test/diagnostic seam; not part of any contract). */
internal class AnalysisSeries(
    val tNs: LongArray,
    val speed: DoubleArray,
    val speedSd: DoubleArray,
    val yawRate: DoubleArray,
    val latAccel: DoubleArray,
    val longAccel: DoubleArray,
    val longAccelSd: DoubleArray,
    val lean: DoubleArray,
    val leanSd: DoubleArray,
    val leanMethod: LeanMethod,
    val moving: BooleanArray,
    val leanConfidence: Array<Confidence?>,
    val speedConfidence: Array<Confidence?>,
    /** Longitudinal acceleration came from the IMU (forward axis valid) rather than the 1 Hz GNSS speed. */
    val longFromImu: BooleanArray = BooleanArray(0),
)

/**
 * Post-ride analysis (ARCHITECTURE §2.1 step 5). Works on the committed [RideTrace]:
 *
 *  1. RTS-smoothed speed (both past and future GNSS information at every instant);
 *  2. zero-phase filtering: yaw rate 1.5 Hz (body-motion spans interpolated), longitudinal acceleration 3 Hz;
 *  3. kinematic lean, accelerations and their uncertainties per tick;
 *  4. summary statistics with sustained-window maxima, corners, braking/acceleration events, style profile.
 *
 * Offline results may differ slightly from the live values; the summary uses the offline ones (research §1).
 */
internal class RideAnalyzer(
    private val config: RideConfig,
    private val p: RidePipeline,
    private val endNs: Long,
    private val serviceRestarts: Int,
    /** Samples dropped because they arrived after their time had been processed (more than 2.5 s late). */
    private val lateSamplesDropped: Long = 0,
    /** Samples dropped because their timestamp was implausibly far ahead of every other stream. */
    private val futureSamplesDropped: Long = 0,
    /** Number of `.rbr` segments written by the engine. */
    private val rawSegmentCount: Int = 0,
    private val sosSent: Boolean = false,
) {
    private val tr = p.trace
    private val n = tr.size
    private val hz = config.liveTickHz
    private val startNs = p.startNs ?: endNs
    private val bootToUtc = p.gnss.bootToUtcNs() ?: config.bootToUtcOffsetNs

    private lateinit var v: DoubleArray
    private lateinit var vSd: DoubleArray
    private lateinit var yaw: DoubleArray
    private lateinit var yawSd: DoubleArray
    private lateinit var aLat: DoubleArray
    private lateinit var aLatSd: DoubleArray
    private lateinit var longAccel: DoubleArray
    private lateinit var longSd: DoubleArray
    private lateinit var longFromImu: BooleanArray
    private lateinit var lean: DoubleArray
    private lateinit var leanSd: DoubleArray
    private lateinit var leanKin: DoubleArray
    private lateinit var movingOffset: DoubleArray
    private lateinit var bodyYawSpan: BooleanArray
    /** Ticks of a short body-yaw span whose yaw was interpolated (a subset of [bodyYawSpan]). */
    private lateinit var yawInterpolated: BooleanArray
    /** Yaw rate low-passed at [CornerDetector.APEX_REGION_YAW_HZ], used only to locate apex regions. */
    private lateinit var yawSmooth: DoubleArray
    private var leanMethod = LeanMethod.KINEMATIC
    private val notes = LinkedHashSet<DataQualityNote>()
    private val positions: List<FixRecord> = p.gnss.fixes.filter { it.positionAccepted }

    fun analyze(): RideResult {
        notes.addAll(p.notes())
        if (lateSamplesDropped > 0) notes.add(DataQualityNote.LATE_SAMPLES_DROPPED)
        if (futureSamplesDropped > 0) notes.add(DataQualityNote.IMPLAUSIBLE_TIMESTAMPS_DROPPED)
        prepareSignals()
        val elapsed = p.motion.movingTimeS + p.motion.stoppedTimeS
        var movingS = 0.0
        for (i in 0 until n) if (movingPost[i]) movingS += tr.dtS[i]
        movingS = min(movingS, elapsed)
        val durations = Durations(
            elapsedS = round3(elapsed),
            movingTimeS = round3(movingS),
            stoppedTimeS = round3(elapsed - movingS),
            userPausedS = round3(p.userPausedS),
        )
        val distance = distance()
        val speedSummary = speedSummary(distance, durations)
        val elevation = p.elevation.finish()
        profile = elevation.profile
        if (elevation.dynamicPressureDetected) notes.add(DataQualityNote.BARO_DYNAMIC_PRESSURE)
        val leanSummary = leanSummary()
        val braking = LongitudinalEvents.detect(longAccel, longSd, hz, LongitudinalEvent.Kind.BRAKING)
        val accelEvents = LongitudinalEvents.detect(longAccel, longSd, hz, LongitudinalEvent.Kind.ACCELERATION)
        val segments = CornerDetector.detect(v.map { if (it.isNaN()) 0.0 else it }.toDoubleArray(), yaw, aLat, hz)
        val (corners, cornerStats) = buildCorners(segments, braking)
        val accelSummary = AccelSummary(
            maxBrakingMps2 = withAttenuation(sustainedPeak(longAccel, longSd, sign = -1.0, Plausibility.MAX_LONG_ACCEL_MPS2, braking), braking),
            maxAccelMps2 = withAttenuation(sustainedPeak(longAccel, longSd, sign = 1.0, Plausibility.MAX_LONG_ACCEL_MPS2, accelEvents), accelEvents),
            maxLatAccelMps2 = sustainedPeak(aLat.map { abs(it) }.toDoubleArray(), aLatSd, sign = 1.0, Plausibility.MAX_LAT_ACCEL_MPS2),
            brakingEventCount = braking.size,
            hardBrakingEventCount = braking.count { it.peakMps2 >= LongitudinalEvents.HARD_BRAKING_MPS2 },
        )
        if (corners.any { it.maxLeanRad.value == null }) notes.add(DataQualityNote.LOW_SPEED_LEAN_SUPPRESSED)

        val startedAt = iso(startNs)
        val endedAt = iso(endNs)
        val brakingStats = braking.map { eventStat(it) }
        val accelStats = accelEvents.map { eventStat(it) }
        val style = StyleProfileBuilder.build(
            StyleProfileBuilder.Input(
                rideId = config.rideId,
                computedAt = endedAt,
                movingTimeS = durations.movingTimeS,
                distanceM = distance.value ?: 0.0,
                corners = cornerStats,
                braking = brakingStats,
                acceleration = accelStats,
                leanUsage = StyleProfileBuilder.leanUsage(
                    leanAbsCornering(segments), leanSummary.maxLeftRad.value, leanSummary.maxRightRad.value,
                ),
                hardBrakingCount = accelSummary.hardBrakingEventCount,
                baseline = config.baseline,
                mockLocation = p.mockSeen,
                dominantPlacement = dominantPlacement(),
                leanMaximaReliable = leanSummary.maxLeftRad.confidence.atLeastMedium() && leanSummary.maxRightRad.confidence.atLeastMedium(),
            ),
        )

        val route = route()
        // v1.9 analyses (A8 light, A7 climbs, A4 corner traces): each is isolated, so a failure leaves it out (null or
        // empty, with an AnalysisNote) and never breaks or changes the rest of the result.
        val analysisNotes = ArrayList<AnalysisNote>()
        val light = isolated(AnalysisNote.LIGHT_FAILED, analysisNotes) {
            check(failForTest != AnalysisNote.LIGHT_FAILED) { "test failure" }
            LightAnalyzer.analyze(tr, movingPost, v, positions, bootToUtc, startNs, distance, p.mockSeen)
        }
        val climbs = isolated(AnalysisNote.CLIMBS_FAILED, analysisNotes) {
            check(failForTest != AnalysisNote.CLIMBS_FAILED) { "test failure" }
            elevation.profile?.let { prof ->
                ClimbDetector.detect(prof, elevation.source, p.mockSeen, { bootS -> (bootS * 1e9 - startNs) / 1e9 }, ::positionAt)
            }
        }
        val traces = isolated(AnalysisNote.CORNER_TRACES_FAILED, analysisNotes) {
            check(failForTest != AnalysisNote.CORNER_TRACES_FAILED) { "test failure" }
            cornerTraces(segments, braking)
        }
        val overall = minOf(
            distance.confidence ?: Confidence.LOW,
            speedSummary.movingAvgMps.confidence ?: Confidence.LOW,
            leanSummary.maxLeftRad.confidence ?: leanSummary.maxRightRad.confidence ?: Confidence.HIGH,
        ).let { if (p.mockSeen) Confidence.LOW else it }
        val summary = RideSummary(
            rideId = config.rideId,
            startedAt = startedAt,
            endedAt = endedAt,
            timezone = config.timezone,
            groupRideId = config.groupRideId,
            bikeId = config.bikeId,
            device = config.device.copy(coreVersion = CORE_VERSION),
            placement = placementSummary(),
            durations = durations,
            distanceM = distance,
            speed = speedSummary,
            elevation = ElevationSummary(
                gainM = MeasuredValue.of(elevation.gainM?.let(::round1), mockCap(elevation.confidence), elevation.sdM?.let(::round1)),
                lossM = MeasuredValue.of(elevation.lossM?.let(::round1), mockCap(elevation.confidence), elevation.sdM?.let(::round1)),
                minAltM = elevation.minAltM?.takeIf { it.isFinite() }?.let(::round1),
                maxAltM = elevation.maxAltM?.takeIf { it.isFinite() }?.let(::round1),
                altRef = elevation.altRef,
                source = elevation.source,
            ),
            lean = leanSummary,
            accel = accelSummary,
            corners = CornerCounts(
                corners.size, corners.count { it.direction == TurnDirection.LEFT }, corners.count { it.direction == TurnDirection.RIGHT },
            ),
            styleProfileRef = StyleProfileRef(StyleScope.RIDE, config.rideId),
            route = route?.first,
            dataQuality = DataQuality(
                overallConfidence = overall,
                accelRateHz = round1(p.accelRateHz()),
                gyroRateHz = round1(p.gyroRateHz()),
                baroAvailable = p.elevation.baroAvailable,
                gnssGapS = round1(p.gnss.gapS),
                gnssGapCount = p.gnss.gapCount,
                imuGapS = round3(max(p.accelGapS, p.gyroGapS)),
                serviceRestarts = serviceRestarts,
                mockLocation = p.mockSeen,
                notes = (notes + if (serviceRestarts > 0) setOf(DataQualityNote.SERVICE_RESTART) else emptySet())
                    .sortedBy { it.ordinal },
            ),
            events = RideEvents(p.crash.confirmedCount, sosSent),
            obd = obdSummary(),
            rawSegments = RawSegments(rawSegmentCount, RbrFormat.FORMAT_VERSION),
            light = light,
            climbs = climbs,
        )
        val extras = RideExtras(
            leanHistogramLeftS = histogram(left = true),
            leanHistogramRightS = histogram(left = false),
            leanHistogramBinDeg = HIST_BIN_DEG,
            brakingEvents = braking.map { eventInfo(it, segments) },
            accelerationEvents = accelEvents.map { eventInfo(it, segments) },
            route = route?.second ?: emptyList(),
            gnssSpeedLagS = round3(p.lag.lagS),
            crashRejections = p.crash.rejections.size,
            cornerTraces = traces?.first ?: emptyList(),
            cornerTracesTruncated = traces?.second ?: false,
            analysisNotes = analysisNotes,
        )
        series = AnalysisSeries(
            tNs = LongArray(n) { tr.tNs[it] }, speed = v, speedSd = vSd, yawRate = yaw, latAccel = aLat,
            longAccel = longAccel, longAccelSd = longSd, lean = lean, leanSd = leanSd, leanMethod = leanMethod,
            moving = BooleanArray(n) { tr.has(it, TickFlags.MOVING) },
            leanConfidence = Array(n) { leanMv(it).confidence },
            speedConfidence = Array(n) { speedMv(it).confidence },
            longFromImu = longFromImu,
        )
        return RideResult(summary, corners, style, extras)
    }

    var series: AnalysisSeries? = null
        private set

    // ------------------------------------------------------------------ signals

    private fun prepareSignals() {
        val rigidMount = dominantPlacement() == Placement.MOUNTED && p.placementChanges == 0 && p.axis.isValid
        val sm = SpeedSmoother.smooth(tr, p.gnss.fixes, p.lag.lagS, if (rigidMount) p.axis.estimate else null)
        v = sm.speed
        vSd = sm.speedSd.copyOf()
        val longRaw = DoubleArray(n)
        longSd = DoubleArray(n)
        longFromImu = BooleanArray(n) { sm.imuMode[it] && !sm.aImu[it].isNaN() }
        for (i in 0 until n) {
            longRaw[i] = when {
                v[i].isNaN() -> Double.NaN
                sm.imuMode[i] && !sm.aImu[i].isNaN() -> sm.aImu[i] - sm.second[i]
                !sm.imuMode[i] -> sm.second[i]
                else -> Double.NaN
            }
        }
        longAccel = SignalPrep.zeroPhaseLowPass(SignalPrep.fillShortGaps(longRaw, (0.5 * hz).toInt()), 3.0, hz)
        // Residual GNSS-lag uncertainty biases the speed by ≈ a·δτ while accelerating (see RidePipeline).
        for (i in 0 until n) {
            val a = longAccel[i]
            if (vSd[i].isNaN() || a.isNaN()) continue
            val share = if (sm.imuMode[i]) 0.5 else 1.0
            vSd[i] = sqrt(sq(vSd[i]) + sq(share * p.lag.uncertaintyS * a))
        }

        // Yaw: short body-motion spans (head checks; plus 0.4 s before each, the detector is causal) are
        // interpolated across. Longer spans are sustained body motion (a swinging bag) that interpolation cannot
        // remove: the measured yaw is kept there and the span only lowers the lean confidence.
        bodyYawSpan = BooleanArray(n)
        val back = (0.4 * hz).roundToInt()
        for (i in 0 until n) if (tr.has(i, TickFlags.BODY_YAW)) for (k in max(0, i - back)..i) bodyYawSpan[k] = true
        val interpolate = BooleanArray(n)
        var i0 = 0
        while (i0 < n) {
            if (!bodyYawSpan[i0]) {
                i0++
                continue
            }
            var j = i0
            while (j < n && bodyYawSpan[j]) j++
            if ((j - i0) / hz <= MAX_INTERPOLATED_BODY_YAW_S) for (k in i0 until j) interpolate[k] = true
            i0 = j
        }
        val yawIn = DoubleArray(n) { if (interpolate[it]) Double.NaN else tr.yawRaw[it] }
        yaw = SignalPrep.zeroPhaseLowPass(SignalPrep.fillShortGaps(yawIn, (3.0 * hz).toInt()), 1.5, hz)
        yawSd = DoubleArray(n) { tr.yawSd[it] }
        // v0.3.2: an interpolated span is not measured, so its yaw gets an interpolation sd (the curvature a linear
        // bridge cannot follow: ≥ 0.03 rad/s, or 30 % of the yaw change across the span) and its lean is at most MEDIUM
        // instead of LOW. In a trouser pocket the detector fires on ≈ 10 % of cornering ticks (field test 1), so a
        // flat LOW made almost every pocket corner LOW whatever the size of the bridged change.
        yawInterpolated = interpolate
        var s0 = 0
        while (s0 < n) {
            if (!interpolate[s0]) {
                s0++
                continue
            }
            var e = s0
            while (e < n && interpolate[e]) e++
            val before = if (s0 > 0) yaw[s0 - 1] else Double.NaN
            val after = if (e < n) yaw[e] else Double.NaN
            val delta = if (before.isFinite() && after.isFinite()) abs(after - before) else 0.0
            val extra = max(INTERPOLATED_YAW_SD_FLOOR, INTERPOLATED_YAW_SD_SHARE * delta)
            for (k in s0 until e) yawSd[k] = sqrt(sq(yawSd[k]) + sq(extra))
            s0 = e
        }
        yawSmooth = SignalPrep.zeroPhaseLowPass(
            SignalPrep.fillShortGaps(yaw, (3.0 * hz).toInt()), CornerDetector.APEX_REGION_YAW_HZ, hz,
        )

        aLat = DoubleArray(n) { if (v[it].isNaN() || yaw[it].isNaN()) Double.NaN else v[it] * yaw[it] }
        aLatSd = DoubleArray(n) {
            if (aLat[it].isNaN()) Double.NaN else LeanModel.latAccelSd(v[it], yaw[it], vSd[it], yawSd[it])
        }
        for (i in 0 until n) {
            val imu = sm.imuMode[i]
            val axisSd = if (rigidMount) p.axis.angleSdRad else tr.axisSd[i].takeIf { it.isFinite() } ?: 0.0
            longSd[i] = if (imu) {
                sqrt(
                    sq(sm.secondSd[i]) + sq(axisSd * (aLat[i].takeIf { it.isFinite() } ?: 0.0)) +
                        sq(PlacementParams.of(tr.placementAt(i)).longAccelNoise),
                )
            } else {
                sm.secondSd[i]
            }
        }

        leanKin = DoubleArray(n) {
            if (aLat[it].isNaN() || v[it] < LeanModel.MIN_SPEED_MPS) Double.NaN else atan(aLat[it] / G0)
        }
        // Lean rate and roll acceleration from the unmasked equilibrium lean, so that the speed mask does not create
        // steps (a jump to 0 at MIN_SPEED_MPS would read as a large roll rate and acceleration).
        val leanAll = DoubleArray(n) { if (aLat[it].isNaN()) 0.0 else atan(aLat[it] / G0) }
        val leanRate = savitzkyGolayDerivative(leanAll, 1.0 / hz, 4)
        // φ̈ of the rider's roll, not of yaw noise: a pocket's sway leaks ≈ 1–2 Hz wobble into the yaw, whose second
        // derivative would dominate. Junction and corner roll-in/out is below ≈ 1 Hz (field test 1: 1–1.5 s roll-in).
        val leanAccel = savitzkyGolaySecondDerivative(
            SignalPrep.zeroPhaseLowPass(leanAll, ROLL_ACCEL_LPF_HZ, hz), 1.0 / hz, (ROLL_ACCEL_HALF_S * hz).roundToInt(),
        )
        val kinSd = DoubleArray(n) {
            if (leanKin[it].isNaN()) Double.NaN else LeanModel.leanSd(v[it], yaw[it], vSd[it], yawSd[it], leanRate[it], leanAccel[it])
        }

        // Lean method for the ride. A phone that stayed MOUNTED gets ATTITUDE lean for the whole ride, recomputed
        // offline from the stored down vectors with the final mount reference and forward axis (a rigid mount
        // does not move, so the reference found later applies from the start).
        val dominant = dominantPlacement()
        val offlineAtt = if (dominant == Placement.MOUNTED && p.placementChanges == 0) offlineAttitudeLean() else null
        leanMethod = if (offlineAtt != null) LeanMethod.ATTITUDE else LeanMethod.KINEMATIC
        lean = DoubleArray(n)
        leanSd = DoubleArray(n)
        for (i in 0 until n) {
            val slowOrUnknown = v[i].isNaN() || v[i] < LeanModel.MIN_SPEED_MPS
            if (offlineAtt != null) {
                lean[i] = if (slowOrUnknown) Double.NaN else offlineAtt.first[i]
                leanSd[i] = if (slowOrUnknown) Double.NaN else offlineAtt.second[i]
            } else {
                lean[i] = leanKin[i]
                leanSd[i] = kinSd[i]
            }
        }
        movingOffset = DoubleArray(n)
        var acc = 0.0
        for (i in 0 until n) {
            if (movingPost[i]) acc += tr.dtS[i]
            movingOffset[i] = acc
        }
    }

    /** Roll of the vehicle frame for every tick: φ = atan2(d̂·y₀, d̂·z₀) with the final mount reference. */
    private fun offlineAttitudeLean(): Pair<DoubleArray, DoubleArray>? {
        val ref = p.mountReference.down ?: return null
        if (!p.mountReference.ready || !p.axis.isValid) return null
        val x = p.axis.estimate ?: return null
        val xv = x.rejectFrom(ref).takeIf { it.norm() > 1e-6 }?.normalized() ?: return null
        val y0 = ref cross xv
        val att = DoubleArray(n) { Double.NaN }
        val sd = DoubleArray(n) { Double.NaN }
        for (i in 0 until n) {
            val dx = tr.downX[i]
            if (dx.isNaN()) continue
            val d = app.ridebuddy.core.math.Vec3(dx, tr.downY[i], tr.downZ[i])
            att[i] = kotlin.math.atan2(d dot y0, d dot ref)
            val tilt = tr.tiltSd[i].takeIf { it.isFinite() } ?: 0.1
            sd[i] = sqrt(tilt * tilt + sq(p.mountReference.sdRad) + sq(MOUNT_MODEL_SD))
        }
        return Pair(att, sd)
    }

    // ------------------------------------------------------------------ caps and helpers

    /** CONTRACTS §3.2 caps for an IMU+GNSS metric at tick i. */
    private fun cap(i: Int, imu: Boolean = true, gnss: Boolean = true): Confidence = TickFlags.cap(tr.flags[i], imu, gnss)

    /** The strictest cap over ticks [from]..[to] (the evaluation window of an event or corner). */
    private fun capOver(from: Int, to: Int): Confidence {
        var c = Confidence.HIGH
        for (i in from..to) c = c.cap(cap(i))
        return c
    }

    private fun mockCap(c: Confidence?): Confidence? = if (c != null && p.mockSeen) Confidence.LOW else c

    private fun speedMv(i: Int): MeasuredValue {
        if (i !in 0 until n || v[i].isNaN()) return MeasuredValue.UNAVAILABLE
        val c = ConfidenceRules.speed(vSd[i]).cap(cap(i, imu = false))
        return MeasuredValue.of(round3(v[i]), c, round3(vSd[i]))
    }

    private fun leanMv(i: Int): MeasuredValue {
        val c = leanCap(i) ?: return MeasuredValue.UNAVAILABLE
        return MeasuredValue.of(round4(lean[i]), ConfidenceRules.lean(leanSd[i]).cap(c), round4(leanSd[i]))
    }

    /** The confidence caps of lean at tick i (everything but the sd rule); null when lean is unavailable there. */
    private fun leanCap(i: Int): Confidence? {
        if (i !in 0 until n || lean[i].isNaN() || v[i].isNaN() || v[i] < LeanModel.MIN_SPEED_MPS) return null
        var c = cap(i).cap(LeanModel.speedCap(v[i]))
        if (bodyYawSpan[i] && leanMethod == LeanMethod.KINEMATIC) c = c.cap(if (yawInterpolated[i]) Confidence.MEDIUM else Confidence.LOW)
        if (leanMethod == LeanMethod.ATTITUDE && config.mountIsHandlebar && v[i] < 8.0) c = c.cap(Confidence.MEDIUM)
        // A bag swings and twists on the rider's back: its yaw is not the bike's (audit H6, CONTRACTS §3.4).
        if (placementPost(i) == Placement.BAG || dominantIsBag) c = c.cap(Confidence.LOW)
        return c
    }

    private fun accelMv(value: Double, sd: Double, i: Int): MeasuredValue {
        if (!value.isFinite()) return MeasuredValue.UNAVAILABLE
        return MeasuredValue.of(round3(value), ConfidenceRules.acceleration(sd).cap(cap(i)), round3(sd))
    }

    private fun offsetS(i: Int): Double = round3((tr.tNs[i] - startNs) / 1e9)

    private fun iso(tNs: Long): String = IsoTime.formatUtcMs(floorDiv(tNs + bootToUtc, 1_000_000L))

    private fun floorDiv(a: Long, b: Long): Long = if (a >= 0) a / b else -((-a + b - 1) / b)

    private fun positionAt(tNs: Long): Pair<Double, Double>? {
        if (positions.isEmpty()) return null
        var lo = 0
        var hi = positions.size - 1
        if (tNs <= positions[0].tNs) return if (positions[0].tNs - tNs < 2_000_000_000L) Pair(positions[0].lat, positions[0].lon) else null
        if (tNs >= positions[hi].tNs) return if (tNs - positions[hi].tNs < 2_000_000_000L) Pair(positions[hi].lat, positions[hi].lon) else null
        while (hi - lo > 1) {
            val mid = (lo + hi) / 2
            if (positions[mid].tNs <= tNs) lo = mid else hi = mid
        }
        val a = positions[lo]
        val b = positions[hi]
        if (b.tNs - a.tNs > 5_000_000_000L) return null
        val f = (tNs - a.tNs).toDouble() / (b.tNs - a.tNs)
        return Pair(round7(a.lat + (b.lat - a.lat) * f), round7(a.lon + (b.lon - a.lon) * f))
    }

    // ------------------------------------------------------------------ distance and speed

    private var distanceValue = 0.0
    /**
     * The first placement the detector settled on. Ticks before it were UNKNOWN only because detection takes time;
     * when no placement change happened before it, the phone was already there (a bag ride must not get MEDIUM lean
     * from its first, undetected minutes, audit H6).
     */
    private val firstKnownPlacement: Pair<Int, Placement>? by lazy {
        (0 until n).firstOrNull { tr.placementAt(it) != Placement.UNKNOWN }?.let { it to tr.placementAt(it) }
    }

    private fun placementPost(i: Int): Placement {
        val p = tr.placementAt(i)
        val first = firstKnownPlacement ?: return p
        return if (p == Placement.UNKNOWN && i < first.first) first.second else p
    }

    /** The bike's tyre factor k and its sd (CONTRACTS §3.3 v1.8). */
    private val tyreK = LeanModel.tyreK(config.bike)

    private val dominantIsBag: Boolean by lazy {
        val d = dominantPlacement()
        d == Placement.BAG || (d == Placement.UNKNOWN && firstKnownPlacement?.second == Placement.BAG)
    }

    /**
     * MOVING for the saved ride (audit H5). The live tracker can only react to the causal speed, so in stop-and-go it
     * flags each start seconds late and every standstill-noise burst as a start. Post-ride, the same CONTRACTS §4 rules
     * run on the RTS-smoothed speed, which tracks a pull-away from both sides; the seconds the rules held before saying
     * MOVING are credited back as riding. A tick also needs live MOVING within ±5 s, which keeps walking (detected live
     * from steps) out.
     */
    private val movingPost: BooleanArray by lazy {
        val m = BooleanArray(n)
        val tracker = app.ridebuddy.core.estimation.MotionTracker()
        val stopSpeed = app.ridebuddy.core.estimation.MotionTracker.stopSpeedFor(dopplerSigmaMedian())
        for (i in 0 until n) {
            if (tr.has(i, TickFlags.PAUSED_BEFORE)) tracker.reset()
            tracker.onTick(tr.dtS[i], if (v[i].isNaN()) 0.0 else max(0.0, v[i]), walking = false, stopSpeed = stopSpeed)
            m[i] = tracker.state == MotionState.MOVING
        }
        for (k in 1 until n) {
            if (!m[k] || m[k - 1]) continue
            var held = 0.0
            var j2 = k - 1
            while (j2 >= 0 && !m[j2] && !v[j2].isNaN() && v[j2] >= app.ridebuddy.core.estimation.MotionTracker.MOVE_SPEED &&
                held < app.ridebuddy.core.estimation.MotionTracker.MOVE_HOLD_S
            ) {
                m[j2] = true
                held += tr.dtS[j2]
                j2--
            }
        }
        // Live MOVING within ±5 s (prefix sums over time).
        val liveCum = DoubleArray(n + 1)
        for (i in 0 until n) liveCum[i + 1] = liveCum[i] + if (tr.has(i, TickFlags.MOVING)) 1.0 else 0.0
        var lo = 0
        var hi = 0
        for (i in 0 until n) {
            while (tr.tNs[i] - tr.tNs[lo] > LIVE_MOVING_SLACK_NS) lo++
            if (hi < i) hi = i
            while (hi + 1 < n && tr.tNs[hi + 1] - tr.tNs[i] <= LIVE_MOVING_SLACK_NS) hi++
            if (liveCum[hi + 1] - liveCum[lo] == 0.0) m[i] = false
        }
        m
    }

    private fun distance(): MeasuredValue {
        if (n == 0) return MeasuredValue.UNAVAILABLE
        var d = 0.0
        var gapVar = 0.0
        var i = 0
        var anySpeed = false
        // Crawling (speed within 2σ of the Doppler noise): the fold-corrected speed can still be off by a fraction of
        // σ for the whole crawl, so its error is correlated within a crawl and independent between crawls (audit H5).
        val sigmaZ = dopplerSigmaMedian()
        var crawlS = 0.0
        var crawlVar = 0.0
        while (i < n) {
            if (!movingPost[i] || v[i].isNaN()) {
                if (crawlS > 0) { crawlVar += sq(CRAWL_RESIDUAL_FRACTION * sigmaZ * crawlS); crawlS = 0.0 }
                i++
                continue
            }
            anySpeed = true
            if (v[i] < 2 * sigmaZ) crawlS += tr.dtS[i] else if (crawlS > 0) { crawlVar += sq(CRAWL_RESIDUAL_FRACTION * sigmaZ * crawlS); crawlS = 0.0 }
            if (!tr.has(i, TickFlags.GNSS_GAP)) {
                d += v[i] * tr.dtS[i]
                i++
                continue
            }
            // A GNSS gap while moving: integrate the smoothed (IMU-bridged) speed, or use the chord between the fixes
            // around the gap when the gap is long or the speed is poorly known (research §4.3).
            var j = i
            var gapD = 0.0
            var sdSum = 0.0
            var dur = 0.0
            while (j < n && tr.has(j, TickFlags.GNSS_GAP)) {
                if (movingPost[j] && !v[j].isNaN()) {
                    gapD += v[j] * tr.dtS[j]
                    sdSum += vSd[j] * tr.dtS[j]
                    dur += tr.dtS[j]
                }
                j++
            }
            val meanSd = if (dur > 0) sdSum / dur else 0.0
            val bridge = if (dur >= MIN_BRIDGE_GAP_S) gapScale(tr.tNs[i], tr.tNs[min(j, n - 1)], recordingStartNs(i)) else null
            if (bridge != null) {
                // Dead reckoning scaled to the fixes around the gap (audit H1): removes the drift of the speed scale.
                gapD *= bridge.scale
                sdSum = gapD * bridge.relSd
            } else if (dur > 60.0 || meanSd > 1.5) {
                val chord = chordAcross(tr.tNs[i], tr.tNs[min(j, n - 1)], recordingStartNs(i))
                if (chord != null && chord > gapD) gapD = chord
            }
            d += gapD
            gapVar += sq(sdSum)
            i = j
        }
        if (crawlS > 0) crawlVar += sq(CRAWL_RESIDUAL_FRACTION * sigmaZ * crawlS)
        if (!anySpeed) return MeasuredValue.UNAVAILABLE
        distanceValue = d
        val sd = sqrt(sq(DISTANCE_SCALE_SD * d) + gapVar + crawlVar)
        var c = ConfidenceRules.distance(sd, d)
        if (crossCheckDisagrees()) {
            notes.add(DataQualityNote.DISTANCE_SOURCE_DISAGREE)
            c = c.cap(Confidence.MEDIUM)
        }
        if (p.mockSeen) c = Confidence.LOW
        return MeasuredValue.of(round1(d), c, round1(sd))
    }

    /** Median Doppler speed accuracy (1σ) of the accepted fixes, or 0.5 m/s without any. */
    private fun dopplerSigmaMedian(): Double {
        val acc = p.gnss.fixes.filter { it.speedAccepted }.mapNotNull { it.speedAccMps?.takeIf { a -> a.isFinite() && a > 0 } }.sorted()
        return if (acc.isEmpty()) 0.5 else acc[acc.size / 2].coerceAtLeast(0.1)
    }

    private class GapScale(val scale: Double, val relSd: Double)

    /**
     * Speed-scale correction for a GNSS gap (audit H1). Across the gap the gyro still knows the path's shape and the
     * IMU-bridged speed its relative profile; what drifts is the overall speed scale (a pocket typically reads a few
     * per cent high). Dead-reckoning from the fix before the gap to the fix after it and comparing the displacement
     * with the measured chord gives that scale for straight and curved gaps alike. Null when no fix pair brackets the
     * gap in the same recording stretch, the stretch is short, the path doubles back (displacement < half its length,
     * where heading drift would dominate) or the scale is implausible (outside 0.8–1.25, which signals a gyro or fix
     * problem rather than speed drift; the old chord rule then applies).
     */
    private fun gapScale(fromNs: Long, toNs: Long, notBeforeNs: Long): GapScale? {
        val before = positions.lastOrNull { it.tNs <= fromNs }?.takeIf { it.tNs >= notBeforeNs } ?: return null
        val after = positions.firstOrNull { it.tNs >= toNs } ?: return null
        var x = 0.0
        var y = 0.0
        var psi = 0.0
        var len = 0.0
        for (k in 0 until n) {
            val t = tr.tNs[k]
            if (t <= before.tNs || t > after.tNs) continue
            if (!yaw[k].isNaN()) psi += yaw[k] * tr.dtS[k]
            val ds = (if (v[k].isNaN()) 0.0 else max(0.0, v[k])) * tr.dtS[k]
            x += ds * cos(psi)
            y += ds * sin(psi)
            len += ds
        }
        val disp = sqrt(x * x + y * y)
        if (len < MIN_BRIDGE_LENGTH_M || disp < 0.5 * len) return null
        val chord = Wgs84.stepDistance(before.lat, before.lon, after.lat, after.lon)
        val scale = chord / disp
        if (scale !in 0.8..1.25) return null
        // 1σ: the two fixes' position error over the chord, plus 1 % for heading drift bending the shape.
        val chordSd = sqrt(sq(before.hAccM ?: DEFAULT_FIX_ACC_M) + sq(after.hAccM ?: DEFAULT_FIX_ACC_M))
        return GapScale(scale, sqrt(sq(chordSd / max(chord, 1.0)) + sq(0.01)))
    }

    /**
     * Straight-line distance between the fixes around a gap. The fix before the gap must belong to the same recording
     * stretch ([notBeforeNs]): across a user pause the bike may have been moved, so no chord is drawn.
     */
    private fun chordAcross(fromNs: Long, toNs: Long, notBeforeNs: Long): Double? {
        val before = positions.lastOrNull { it.tNs <= fromNs }?.takeIf { it.tNs >= notBeforeNs } ?: return null
        val after = positions.firstOrNull { it.tNs >= toNs } ?: return null
        return Wgs84.stepDistance(before.lat, before.lon, after.lat, after.lon)
    }

    /** Start of the recording stretch containing tick [i]: the last resume at or before it (or the ride start). */
    private fun recordingStartNs(i: Int): Long {
        for (k in i downTo 0) {
            if (tr.has(k, TickFlags.PAUSED_BEFORE)) return tr.tNs[k] - (tr.dtS[k] * 1e9).roundToLong()
        }
        return Long.MIN_VALUE
    }

    /**
     * Doppler-integrated vs position-polyline distance over 5-minute windows of riding at ≥ 5 m/s mean speed:
     * a disagreement above 3 % flags `DISTANCE_SOURCE_DISAGREE` (research §4.3).
     */
    private fun crossCheckDisagrees(): Boolean {
        if (positions.size < 10) return false
        val windowNs = 300_000_000_000L
        var k = 0
        while (k < positions.size - 1) {
            val start = positions[k]
            var polyline = 0.0
            var m = k
            while (m + 1 < positions.size && positions[m + 1].tNs - start.tNs <= windowNs) {
                val a = positions[m]
                val b = positions[m + 1]
                if (b.tNs - a.tNs > 3_000_000_000L) break
                polyline += Wgs84.stepDistance(a.lat, a.lon, b.lat, b.lon)
                m++
            }
            val spanS = (positions[m].tNs - start.tNs) / 1e9
            if (spanS >= 240.0) {
                val doppler = integrateSpeed(start.tNs, positions[m].tNs)
                if (doppler / spanS >= 5.0 && abs(doppler - polyline) / doppler > 0.03) return true
            }
            k = m + 1
        }
        return false
    }

    private fun integrateSpeed(fromNs: Long, toNs: Long): Double {
        var d = 0.0
        for (i in 0 until n) {
            val t = tr.tNs[i]
            if (t <= fromNs || t > toNs || v[i].isNaN()) continue
            d += v[i] * tr.dtS[i]
        }
        return d
    }

    private fun speedSummary(distance: MeasuredValue, durations: Durations): SpeedSummary {
        // Max speed: the minimum over a 1 s centred window must exceed it (no single-sample spikes), with a fresh
        // accepted GNSS update, sd ≤ 1 m/s and no mock location (research §4.2).
        val half = (0.5 * hz).roundToInt()
        val eligible = BooleanArray(n) {
            tr.has(it, TickFlags.GNSS_FRESH) && !v[it].isNaN() && vSd[it] <= 1.0 && !tr.has(it, TickFlags.MOCK)
        }
        val masked = DoubleArray(n) { if (eligible[it]) v[it] else Double.NEGATIVE_INFINITY }
        val sustained = slidingMin(masked, half)
        var best = -1
        for (i in 0 until n) if (sustained[i].isFinite() && sustained[i] > 0 && (best < 0 || sustained[i] > sustained[best])) best = i
        val maxMv = if (best < 0) {
            MeasuredValue.UNAVAILABLE
        } else {
            MeasuredValue.of(round3(sustained[best]), ConfidenceRules.speed(vSd[best]).cap(cap(best, imu = false)), round3(vSd[best]))
        }
        val d = distance.value
        val dSd = distance.sd ?: 0.0
        // Moving time is uncertain by ≈ 1.5 s at every start and stop (the hysteresis meets a noisy speed), independent
        // between transitions; a crawl-heavy ride (> 20 % of moving time under 2 m/s) is at most MEDIUM (audit H5).
        var transitions = 0
        var crawlS = 0.0
        for (i in 1 until n) {
            if (movingPost[i] != movingPost[i - 1]) transitions++
            if (movingPost[i] && !v[i].isNaN() && v[i] < 2.0) crawlS += tr.dtS[i]
        }
        val movingSd = TRANSITION_TIME_SD_S * sqrt(transitions.toDouble())
        fun avg(time: Double, timeSd: Double, crawlCap: Boolean): MeasuredValue {
            if (d == null || time <= 0) return MeasuredValue.UNAVAILABLE
            val sd = sqrt(sq(dSd / time) + sq(d * timeSd / (time * time)))
            var c = ConfidenceRules.speed(sd)
            if (crawlCap && crawlS > 0.2 * time) c = c.cap(Confidence.MEDIUM)
            if (p.mockSeen) c = Confidence.LOW
            return MeasuredValue.of(round3(d / time), c, round3(sd))
        }
        return SpeedSummary(maxMv, avg(durations.elapsedS, 0.0, false), avg(durations.movingTimeS, movingSd, true))
    }

    // ------------------------------------------------------------------ lean

    private fun leanEligible(i: Int): Boolean =
        tr.has(i, TickFlags.MOVING) && !lean[i].isNaN() && abs(lean[i]) <= Plausibility.MAX_LEAN_RAD &&
            !v[i].isNaN() && v[i] >= LeanModel.LOW_CONFIDENCE_SPEED_MPS &&
            leanSd[i] <= 0.087 && (!bodyYawSpan[i] || yawInterpolated[i])

    /**
     * Lean sustained on one side ([sign] +1 right, −1 left): at each tick the minimum of the eligible signed lean over
     * a centred window of 2·[LEAN_SUSTAIN_HALF_S] + 1 tick. Its maximum is the "max lean" of the ride and of a corner.
     * The window must be long enough that a maximum is not just the largest noise excursion (a pocket's yaw noise is
     * correlated over ≈ 0.5 s): with 0.75 s the simulated per-corner max-lean bias is ≤ 0.7° in every placement,
     * against +3° for the single-tick maximum.
     */
    private fun sustainedLean(sign: Double): DoubleArray {
        val masked = DoubleArray(n) { if (leanEligible(it) && sign * lean[it] > 0) sign * lean[it] else Double.NEGATIVE_INFINITY }
        return slidingMin(masked, (LEAN_SUSTAIN_HALF_S * hz).roundToInt())
    }

    private val sustainedRight by lazy { sustainedLean(1.0) }
    private val sustainedLeft by lazy { sustainedLean(-1.0) }

    private fun leanSummary(): LeanSummary {
        val bestAt = DoubleArray(2) { Double.NaN }
        fun side(sign: Double): MeasuredValue {
            val sustained = if (sign > 0) sustainedRight else sustainedLeft
            var best = -1
            for (i in 0 until n) if (sustained[i].isFinite() && sustained[i] > 0 && (best < 0 || sustained[i] > sustained[best])) best = i
            if (best < 0) return MeasuredValue.UNAVAILABLE
            bestAt[if (sign > 0) 1 else 0] = v[best]
            val mv = leanMv(best)
            return MeasuredValue.of(round4(sustained[best]), mv.confidence ?: Confidence.LOW, mv.sd)
        }
        val left = side(-1.0)
        val right = side(1.0)
        val bike = BikeLeanSummary(
            method = LeanModel.bikeLeanMethod(leanMethod),
            maxLeftRad = LeanModel.bikeLeanMv(left, leanMethod, tyreK.first, tyreK.second, bestAt[0].takeIf { it.isFinite() } ?: 8.0),
            maxRightRad = LeanModel.bikeLeanMv(right, leanMethod, tyreK.first, tyreK.second, bestAt[1].takeIf { it.isFinite() } ?: 8.0),
            tyreK = round3(tyreK.first),
            tyreKSd = round3(tyreK.second),
        )
        val lefts = ArrayList<Double>()
        val rights = ArrayList<Double>()
        for (i in 0 until n) if (leanEligible(i)) {
            if (lean[i] < 0) lefts.add(-lean[i]) else if (lean[i] > 0) rights.add(lean[i])
        }
        return LeanSummary(
            method = leanMethod,
            maxLeftRad = left,
            maxRightRad = right,
            p95LeftRad = if (lefts.size >= 10) round4(Stats.percentile(lefts, 95.0)) else null,
            p95RightRad = if (rights.size >= 10) round4(Stats.percentile(rights, 95.0)) else null,
            bike = bike,
        )
    }

    /**
     * |lean| over the ticks inside detected corners (entry..exit), for lean usage p50/p95 (audit M2): over all moving
     * ticks the median mostly measured straight-road noise (0.3–4°).
     */
    private fun leanAbsCornering(segments: List<CornerSegment>): List<Double> {
        val out = ArrayList<Double>()
        for (s in segments) for (i in s.entryIdx..min(s.exitIdx, n - 1)) if (leanEligible(i)) out.add(abs(lean[i]))
        return out
    }

    private fun histogram(left: Boolean): List<Double> {
        val bins = DoubleArray(HIST_BINS)
        for (i in 0 until n) {
            if (!leanEligible(i)) continue
            val l = lean[i]
            if (left && l >= 0 || !left && l <= 0) continue
            val deg = abs(l) * 180 / kotlin.math.PI
            bins[min(HIST_BINS - 1, (deg / HIST_BIN_DEG).toInt())] += tr.dtS[i]
        }
        return bins.map { round3(it) }
    }

    // ------------------------------------------------------------------ accelerations and events

    private fun sustainedPeak(signal: DoubleArray, sd: DoubleArray, sign: Double, bound: Double, events: List<LongitudinalEvent> = emptyList()): MeasuredValue {
        val half = (0.1 * hz).roundToInt()
        val masked = DoubleArray(n) {
            val x = sign * signal[it]
            if (tr.has(it, TickFlags.MOVING) && !signal[it].isNaN() && x > 0 && x <= bound) x else Double.NEGATIVE_INFINITY
        }
        val sustained = slidingMin(masked, half)
        var best = -1
        for (i in 0 until n) if (sustained[i].isFinite() && sustained[i] > 0 && (best < 0 || sustained[i] > sustained[best])) best = i
        if (best < 0) return MeasuredValue.UNAVAILABLE
        val e = events.firstOrNull { best in it.startIdx..it.endIdx }
        if (e != null || !longFromImu[best] && events.isNotEmpty()) {
            val value = sustained[best]
            return peakMv(value, sd[best].takeIf { it.isFinite() } ?: 1.0, best, e?.let { unresolvedPeak(it) } ?: true, e != null)
        }
        return accelMv(sustained[best], sd[best].takeIf { it.isFinite() } ?: 1.0, best)
    }

    /**
     * Share of an event's ticks whose longitudinal acceleration came from the 1 Hz GNSS speed (forward axis not yet
     * learnt, typically the first minute or two of a ride or after a placement change) is above 20 %: the 1 Hz
     * Doppler, smoothed, cannot resolve a braking peak of a second or two (simulation: 1.4 m/s² measured for 2.7).
     */
    private fun unresolvedPeak(e: LongitudinalEvent): Boolean {
        var gnss = 0
        for (i in e.startIdx..e.endIdx) if (!longFromImu[i]) gnss++
        return gnss > UNRESOLVED_SHARE * (e.endIdx - e.startIdx + 1)
    }

    /**
     * A braking/acceleration peak with the uncertainty of how it was measured. Every event peak adds
     * [EVENT_PEAK_REL_SD] of its value: the 3 Hz zero-phase low-pass and the 0.2 s mean round a short peak off and a
     * trapezoid's corners up (simulation: relative peak error RMS 12 % on the twisty road, mounted and thigh, against a
     * per-tick sd of 3–8 %). GNSS-only events ([unresolved]) are LOW with ±[UNRESOLVED_PEAK_REL_SD] of the value (the
     * peak is at least the GNSS value, possibly twice it).
     */
    private fun peakMv(value: Double, sd: Double, i: Int, unresolved: Boolean, inEvent: Boolean): MeasuredValue {
        if (!value.isFinite()) return MeasuredValue.UNAVAILABLE
        var s2 = sd * sd
        if (inEvent) s2 += sq(EVENT_PEAK_REL_SD * value)
        if (unresolved) s2 += sq(UNRESOLVED_PEAK_REL_SD * value)
        val total = sqrt(s2)
        var c = ConfidenceRules.acceleration(total).cap(cap(i))
        if (unresolved) c = c.cap(Confidence.LOW)
        return MeasuredValue.of(round3(value), c, round3(total))
    }

    /**
     * Largest non-spike 1 s GNSS Doppler acceleration (signed by [sign]: −1 braking) across an event, lag-shifted. Independent of
     * how the phone is held, so it is the check on the IMU (audit H4).
     */
    private fun gnssPeakAcross(e: LongitudinalEvent, sign: Double): Double {
        val lagNs = (p.lag.lagS * 1e9).roundToLong()
        val from = tr.tNs[e.startIdx] - 1_500_000_000L + lagNs
        val to = tr.tNs[e.endIdx] + 1_500_000_000L + lagNs
        // Every sanitised fix, not only the filter-accepted ones: an attenuated IMU makes the filter reject exactly the
        // fixes that show the real deceleration.
        val fixes = p.gnss.fixes.filter { it.speedMps != null && it.tNs in from..to }
        val accs = ArrayList<Double>()
        for (k in 1 until fixes.size) {
            val dt = (fixes[k].tNs - fixes[k - 1].tNs) / 1e9
            if (dt !in 0.5..1.6) continue
            accs.add(sign * (fixes[k].speedMps!! - fixes[k - 1].speedMps!!) / dt)
        }
        // A one-fix spike shows as a jump and an equal jump back; real braking does not reverse (within 1.5 m/s²).
        var best = 0.0
        for (k in accs.indices) {
            val prevOk = k == 0 || accs[k - 1] >= -1.5
            val nextOk = k == accs.size - 1 || accs[k + 1] >= -1.5
            if (prevOk && nextOk && accs[k] > best) best = accs[k]
        }
        return best
    }

    /**
     * The IMU saw much less of this event than GNSS did: the phone is not rigidly coupled (a chest pocket pitches with
     * the torso and smears the onset), so its peak, onset and release jerks are not the bike's (audit H4). GNSS's 1 s
     * average can only under-read a peak, so an IMU peak below 85 % of it is attenuation, not noise.
     */
    private fun attenuated(e: LongitudinalEvent): Boolean = attenuationCache.getOrPut(e) {
        val g = gnssPeakAcross(e, if (e.kind == LongitudinalEvent.Kind.BRAKING) -1.0 else 1.0)
        g >= ATTENUATION_MIN_GNSS_MPS2 && e.peakMps2 < ATTENUATION_RATIO * g
    }

    /** [attenuated] is a pure function of the event and is asked several times per event (stats, info, traces). */
    private val attenuationCache = HashMap<LongitudinalEvent, Boolean>()

    private fun eventStat(e: LongitudinalEvent): EventStat {
        // GNSS-only longitudinal acceleration: its jerks describe the 1 Hz smoothing, not the rider.
        val att = attenuated(e) || unresolvedPeak(e)
        return EventStat(
            offsetS = offsetS(e.startIdx),
            movingOffsetS = movingOffset[e.startIdx],
            speedMps = v[e.startIdx].takeIf { it.isFinite() } ?: 0.0,
            onsetJerk = if (att) Double.NaN else e.onsetJerkMps3,
            releaseJerk = if (att) Double.NaN else e.releaseJerkMps3,
            score = e.score,
            cap = if (att || unresolvedPeak(e)) capOver(e.startIdx, e.endIdx).cap(Confidence.LOW) else capOver(e.startIdx, e.endIdx),
        )
    }

    /**
     * A ride maximum from an IMU that under-read some events (audit H4): the larger of the IMU value and those events'
     * GNSS peaks, at LOW confidence.
     */
    private fun withAttenuation(m: MeasuredValue, events: List<LongitudinalEvent>): MeasuredValue {
        val att = events.filter { attenuated(it) }
        if (att.isEmpty()) return m
        val sign = if (att.first().kind == LongitudinalEvent.Kind.BRAKING) -1.0 else 1.0
        val g = att.maxOf { gnssPeakAcross(it, sign) }
        val value = max(m.value ?: 0.0, g)
        return MeasuredValue.of(round3(value), Confidence.LOW, m.sd)
    }

    private fun eventInfo(e: LongitudinalEvent, corners: List<CornerSegment>) = EventInfo(
        startOffsetS = offsetS(e.startIdx),
        endOffsetS = offsetS(e.endIdx),
        peakMps2 = round3(if (attenuated(e)) max(e.peakMps2, gnssPeakAcross(e, if (e.kind == LongitudinalEvent.Kind.BRAKING) -1.0 else 1.0)) else e.peakMps2),
        onsetJerkMps3 = e.onsetJerkMps3.takeIf { it.isFinite() && !attenuated(e) && !unresolvedPeak(e) }?.let(::round3),
        releaseJerkMps3 = e.releaseJerkMps3.takeIf { it.isFinite() && !attenuated(e) && !unresolvedPeak(e) }?.let(::round3),
        inCorner = corners.any { e.endIdx >= it.entryIdx && e.startIdx <= it.exitIdx },
    )

    // ------------------------------------------------------------------ corners

    private fun buildCorners(segments: List<CornerSegment>, braking: List<LongitudinalEvent>): Pair<List<Corner>, List<CornerStat>> {
        val corners = ArrayList<Corner>()
        val stats = ArrayList<CornerStat>()
        val dt = 1.0 / hz
        val leanRate = savitzkyGolayDerivative(lean.map { if (it.isNaN()) 0.0 else it }.toDoubleArray(), dt, 4)
        val latJerk = savitzkyGolayDerivative(aLat.map { if (it.isNaN()) 0.0 else it }.toDoubleArray(), dt, 4)
        val longJerk = savitzkyGolayDerivative(longAccel.map { if (it.isNaN()) 0.0 else it }.toDoubleArray(), dt, 4)
        for ((index, s) in segments.withIndex()) {
            val dir = if (s.sign > 0) TurnDirection.RIGHT else TurnDirection.LEFT
            var minSpeedIdx = s.entryIdx
            var length = 0.0
            for (k in s.entryIdx..s.exitIdx) {
                if (!v[k].isNaN() && (v[minSpeedIdx].isNaN() || v[k] < v[minSpeedIdx])) minSpeedIdx = k
                if (!v[k].isNaN()) length += v[k] * dt
            }
            val minSpeed = v[minSpeedIdx]
            val apex = s.apexIdx
            // Apex lean and radius are averaged over the apex region, not read at the apex tick (selection bias, see
            // CornerDetector.apexRegion).
            val region = CornerDetector.apexRegion(v, yawSmooth, s.entryIdx, s.exitIdx)
            // v0.3.2: lean is judged where it is measured. A junction turn starts and ends slowly (stop line,
            // pull-away), so the corner's minimum speed said nothing about the speed of the lean (field test 1: 8 of
            // 10 city corners had no lean). The apex lean needs the apex region at ≥ MIN_SPEED_MPS; the corner maximum
            // is the largest sustained lean of the corner (eligible from LOW_CONFIDENCE_SPEED_MPS), with or without it.
            var regionMinSpeed = Double.NaN
            for (k in region) if (!v[k].isNaN() && (regionMinSpeed.isNaN() || v[k] < regionMinSpeed)) regionMinSpeed = v[k]
            val apexTooSlow = regionMinSpeed.isNaN() || regionMinSpeed < LeanModel.MIN_SPEED_MPS
            // Smoothness scores keep their 4 m/s floor over the whole corner (lean rate and lateral jerk need lean
            // on every tick; style semantics unchanged).
            val styleLowSpeed = minSpeed.isNaN() || minSpeed < STYLE_MIN_SPEED_MPS
            val (radius, radiusSd) = apexRadius(region)
            val crossCheckOk = gnssCrossCheck(s)
            var cornerCap = cap(apex)
            if (!crossCheckOk) cornerCap = cornerCap.cap(Confidence.MEDIUM)

            val braked = brakingFor(s, braking)
            val leanRateRms = if (styleLowSpeed) Double.NaN else Scoring.rms(leanRate, s.entryIdx, s.exitIdx)
            val latJerkRms = if (styleLowSpeed) Double.NaN else Scoring.rms(latJerk, s.entryIdx, s.exitIdx)
            val longJerkRms = Scoring.rms(longJerk, s.entryIdx, s.exitIdx)
            val score = if (styleLowSpeed) Double.NaN else Scoring.cornerScore(leanRateRms, latJerkRms)

            var exitAccel = 0.0
            var exitN = 0
            var exitSd = 0.0
            for (k in apex..s.exitIdx) if (!longAccel[k].isNaN()) {
                exitAccel += longAccel[k]
                exitSd += longSd[k]
                exitN++
            }
            val apexSpeedMv = speedMv(apex)
            val apexLeanMv = if (apexTooSlow) MeasuredValue.UNAVAILABLE else apexLean(apex, region)
            val maxLeanMv = cornerMaxLean(s, apexLeanMv).let {
                if (it.value == null) MeasuredValue.UNAVAILABLE else MeasuredValue.of(it.value, it.confidence?.cap(cornerCap), it.sd)
            }
            val confidence = minOf(
                apexSpeedMv.confidence ?: Confidence.LOW,
                (if (apexLeanMv.value != null) apexLeanMv.confidence else maxLeanMv.confidence) ?: Confidence.LOW,
                cornerCap,
            )
            val entryPos = positionAt(tr.tNs[s.entryIdx])
            val apexPos = positionAt(tr.tNs[apex])
            val exitPos = positionAt(tr.tNs[s.exitIdx])
            val corner = Corner(
                index = index,
                direction = dir,
                headingChangeRad = round4(s.headingChangeRad),
                durationS = round3((tr.tNs[s.exitIdx] - tr.tNs[s.entryIdx]) / 1e9),
                lengthM = round1(length),
                entry = CornerPoint(
                    offsetS(s.entryIdx), entryPos?.first, entryPos?.second, speedMv(s.entryIdx),
                    leanMv(s.entryIdx),
                ),
                apex = CornerApex(
                    offsetS(apex), apexPos?.first, apexPos?.second, apexSpeedMv, apexLeanMv,
                    MeasuredValue.of(round1(radius), if (radius >= MAX_RADIUS_M) Confidence.LOW else minOf(
                        if (radiusSd <= 0.1 * radius) Confidence.HIGH else if (radiusSd <= 0.25 * radius) Confidence.MEDIUM else Confidence.LOW,
                        cornerCap,
                    ), round1(radiusSd)),
                ),
                exit = CornerPoint(
                    offsetS(s.exitIdx), exitPos?.first, exitPos?.second, speedMv(s.exitIdx),
                    leanMv(s.exitIdx),
                ),
                maxLeanRad = maxLeanMv,
                minSpeedMps = speedMv(minSpeedIdx),
                braking = braked,
                exitAccelMps2 = if (exitN == 0) MeasuredValue.UNAVAILABLE else accelMv(exitAccel / exitN, exitSd / exitN, apex),
                smoothness = CornerSmoothness(
                    score = score.takeIf { it.isFinite() }?.roundToInt(),
                    leanRateRmsRadps = leanRateRms.takeIf { it.isFinite() }?.let(::round3),
                    latJerkRmsMps3 = latJerkRms.takeIf { it.isFinite() }?.let(::round3),
                    longJerkRmsMps3 = longJerkRms.takeIf { it.isFinite() }?.let(::round3),
                ),
                confidence = confidence,
                maxBikeLeanRad = LeanModel.bikeLeanMv(maxLeanMv, leanMethod, tyreK.first, tyreK.second, v[apex].takeIf { it.isFinite() } ?: 8.0),
            )
            corners.add(corner)
            stats.add(
                CornerStat(
                    offsetS = offsetS(apex),
                    movingOffsetS = movingOffset[apex],
                    direction = dir,
                    radiusM = radius,
                    entrySpeedMps = v[s.entryIdx],
                    apexSpeedMps = v[apex],
                    apexLeanAbsRad = if (styleLowSpeed) Double.NaN else apexLeanMv.value?.let { abs(it) } ?: Double.NaN,
                    leanRateRms = leanRateRms,
                    latJerkRms = latJerkRms,
                    score = score,
                    lowSpeed = styleLowSpeed,
                    pattern = braked.pattern,
                    cap = capOver(s.entryIdx, s.exitIdx),
                ),
            )
        }
        return Pair(corners, stats)
    }

    /** Runs an optional analysis; any failure is recorded as [note] and yields null (the ride result never breaks). */
    private inline fun <T> isolated(note: AnalysisNote, notes: MutableList<AnalysisNote>, block: () -> T?): T? {
        val mark = kotlin.time.TimeSource.Monotonic.markNow()
        return try {
            block()
        } catch (t: Throwable) {
            notes.add(note)
            null
        } finally {
            featureTimingsNs[note] = mark.elapsedNow().inWholeNanoseconds
        }
    }

    /** Wall time of each optional analysis (keyed by its failure note), for the compute-budget test. */
    val featureTimingsNs = LinkedHashMap<AnalysisNote, Long>()

    /** The elevation profile used for the climbs (test seam). */
    var profile: app.ridebuddy.core.estimation.ElevationProfile? = null
        private set

    /** Test seam: makes the named optional analysis throw, to check the isolation. */
    internal var failForTest: AnalysisNote? = null

    // ------------------------------------------------------------------ corner traces (v1.9, A4)

    /** Sustained (0.3 s) combined acceleration √(a_long² + a_lat²) per tick, −∞ where not measured. */
    private val sustainedCombined: DoubleArray by lazy {
        val c = DoubleArray(n) {
            val a = longAccel[it]
            val b = aLat[it]
            if (a.isFinite() && b.isFinite() && tr.has(it, TickFlags.MOVING)) sqrt(a * a + b * b) else Double.NEGATIVE_INFINITY
        }
        slidingMin(c, (0.15 * hz).roundToInt())
    }

    /** Lateral acceleration is v·ψ̇: from a bag or during a head check the yaw is not the bike's (as for lean, audit H6). */
    private fun latConfidence(i: Int): Confidence? {
        val sd = aLatSd[i]
        if (!aLat[i].isFinite() || !sd.isFinite()) return null
        var c = ConfidenceRules.acceleration(sd).cap(cap(i))
        if (bodyYawSpan[i] && leanMethod == LeanMethod.KINEMATIC) c = c.cap(if (yawInterpolated[i]) Confidence.MEDIUM else Confidence.LOW)
        if (placementPost(i) == Placement.BAG || dominantIsBag) c = c.cap(Confidence.LOW)
        return c
    }

    /**
     * One [CornerTrace] per corner (feature A4): 10 Hz from 3 s before entry to 3 s after exit, at most
     * [TRACE_MAX_PER_CORNER] samples per corner (longer corners at 5 Hz or less) and [TRACE_MAX_SAMPLES] per ride (all
     * corners at 5 Hz when 10 Hz would exceed it; beyond that the remaining corners get no trace and the flag is set).
     */
    private fun cornerTraces(segments: List<CornerSegment>, braking: List<LongitudinalEvent>): Pair<List<CornerTrace>, Boolean> {
        if (segments.isEmpty() || n == 0) return Pair(emptyList(), false)
        val pad = (TRACE_PAD_S * hz).roundToInt()
        val base = max(1, (hz / TRACE_RATE_HZ).roundToInt())
        fun range(s: CornerSegment) = max(0, s.entryIdx - pad) to min(n - 1, s.exitIdx + pad)
        fun strideFor(s: CornerSegment, start: Int): Int {
            val (a, b) = range(s)
            var st = start
            while ((b - a) / st + 1 > TRACE_MAX_PER_CORNER) st *= 2
            return st
        }
        fun count(s: CornerSegment, st: Int) = range(s).let { (a, b) -> (b - a) / st + 1 }
        val stride0 = if (segments.sumOf { count(it, strideFor(it, base)) } > TRACE_MAX_SAMPLES) base * 2 else base
        val attenuatedSpans = braking.filter { attenuated(it) }.map { it.startIdx to it.endIdx }
        val k = tyreK.first
        val out = ArrayList<CornerTrace>()
        var total = 0
        var truncated = false
        for ((index, s) in segments.withIndex()) {
            val st = strideFor(s, stride0)
            val m = count(s, st)
            if (total + m > TRACE_MAX_SAMPLES) { truncated = true; break }
            total += m
            val (a, _) = range(s)
            val speedL = ArrayList<Double?>(m)
            val leanL = ArrayList<Double?>(m)
            val bikeL = ArrayList<Double?>(m)
            val longL = ArrayList<Double?>(m)
            val latL = ArrayList<Double?>(m)
            val conf = StringBuilder(m)
            val sds = Array(5) { ArrayList<Double>() }
            var overall: Confidence? = null
            for (j in 0 until m) {
                val i = a + j * st
                val sp = speedMv(i)
                val ln = leanMv(i)
                val lnV = ln.value
                val bike = when {
                    lnV == null -> null
                    leanMethod == LeanMethod.ATTITUDE -> lnV
                    else -> LeanModel.bikeFromEffective(lnV, k)
                }
                val bikeSd = if (lnV == null) null else if (leanMethod == LeanMethod.ATTITUDE) ln.sd else
                    LeanModel.bikeLeanSd(lnV, ln.sd ?: 0.05, k, tyreK.second, v[i].takeIf { it.isFinite() } ?: 8.0)
                val lg = longAccel[i].takeIf { it.isFinite() }
                var lgConf = if (lg == null || !longSd[i].isFinite()) null else ConfidenceRules.acceleration(longSd[i]).cap(cap(i))
                if (lgConf != null && (attenuatedSpans.any { (x, y) -> i in x..y } || !longFromImu[i])) lgConf = Confidence.LOW
                val lt = aLat[i].takeIf { it.isFinite() }
                val ltConf = latConfidence(i)
                speedL.add(sp.value?.let(::round2))
                leanL.add(lnV?.let(::round3))
                bikeL.add(bike?.let(::round3))
                longL.add(lg?.let(::round2))
                latL.add(lt?.let(::round2))
                val c = minConfidenceOf(sp.confidence, ln.confidence, lgConf, ltConf)
                conf.append(
                    when (c) {
                        Confidence.HIGH -> 'h'
                        Confidence.MEDIUM -> 'm'
                        Confidence.LOW -> 'l'
                        null -> '-'
                    },
                )
                if (c != null) overall = overall?.cap(c) ?: c
                sp.sd?.let { sds[0].add(it) }
                ln.sd?.let { sds[1].add(it) }
                bikeSd?.let { sds[2].add(it) }
                if (lg != null && longSd[i].isFinite()) sds[3].add(longSd[i])
                if (lt != null && aLatSd[i].isFinite()) sds[4].add(aLatSd[i])
            }
            // Peak combined acceleration inside the corner (entry..exit), sustained 0.3 s.
            var best = -1
            for (i in s.entryIdx..min(s.exitIdx, n - 1)) {
                val c = sustainedCombined[i]
                if (c.isFinite() && c > 0 && c <= Plausibility.MAX_LAT_ACCEL_MPS2 * 1.1 && (best < 0 || c > sustainedCombined[best])) best = i
            }
            val peak = if (best < 0) MeasuredValue.UNAVAILABLE else {
                val c = sustainedCombined[best]
                val la = longAccel[best]
                val lt = aLat[best]
                val cNow = sqrt(la * la + lt * lt).coerceAtLeast(1e-6)
                val sd = sqrt(sq(la * (longSd[best].takeIf { it.isFinite() } ?: 1.0)) + sq(lt * (aLatSd[best].takeIf { it.isFinite() } ?: 1.0))) / cNow
                var pc = ConfidenceRules.acceleration(sd).cap(cap(best))
                latConfidence(best)?.let { pc = pc.cap(it) }
                if (attenuatedSpans.any { (x, y) -> best in x..y }) pc = Confidence.LOW
                MeasuredValue.of(round3(c), pc, round3(sd))
            }
            out.add(
                CornerTrace(
                    cornerIndex = index,
                    startOffsetS = offsetS(a),
                    sampleIntervalS = round3(st / hz),
                    speedMps = speedL,
                    leanRad = leanL,
                    bikeLeanRad = bikeL,
                    longAccelMps2 = longL,
                    latAccelMps2 = latL,
                    confidence = conf.toString(),
                    braking = braking.filter { it.endIdx >= a && it.startIdx <= a + (m - 1) * st }
                        .map { TraceSpan(offsetS(it.startIdx), offsetS(it.endIdx)) },
                    sd = TraceSd(
                        speedMps = median(sds[0])?.let(::round3),
                        leanRad = median(sds[1])?.let(::round4),
                        bikeLeanRad = median(sds[2])?.let(::round4),
                        longAccelMps2 = median(sds[3])?.let(::round3),
                        latAccelMps2 = median(sds[4])?.let(::round3),
                    ),
                    peakCombinedAccelMps2 = peak,
                    peakCombinedOffsetS = if (best < 0) null else offsetS(best),
                    confidenceOverall = overall,
                ),
            )
        }
        return Pair(out, truncated)
    }

    private fun minConfidenceOf(vararg c: Confidence?): Confidence? = c.filterNotNull().minOrNull()

    private fun median(xs: ArrayList<Double>): Double? {
        if (xs.isEmpty()) return null
        xs.sort()
        return xs[xs.size / 2]
    }

    /**
     * Lean at the apex. KINEMATIC lean is computed from the same yaw rate that located the apex, so it is averaged
     * over the apex region ([regionLean]); ATTITUDE lean comes from the tilt, whose errors do not select the apex,
     * so the apex tick's own value is unbiased and is used directly.
     */
    private fun apexLean(apex: Int, region: IntRange): MeasuredValue =
        if (leanMethod == LeanMethod.ATTITUDE) leanMv(apex) else regionLean(region)

    /**
     * Mean lean over an apex region with the mean sd (the model-error part of the sd is systematic, so averaging does
     * not shrink it) and the strictest confidence of its ticks (a cap anywhere in the region applies).
     */
    private fun regionLean(region: IntRange): MeasuredValue {
        var sum = 0.0
        var sdSum = 0.0
        var count = 0
        var confidence = Confidence.HIGH
        for (i in region) {
            val c = leanCap(i) ?: continue
            sum += lean[i]
            sdSum += leanSd[i]
            count++
            confidence = confidence.cap(c)
        }
        if (count == 0) return MeasuredValue.UNAVAILABLE
        // v0.3.2: the sd rule applies to the reported (mean) sd, the caps to every tick; before, one roll-in tick at
        // the region's edge with a large transient sd made the whole apex lean LOW.
        val sd = sdSum / count
        return MeasuredValue.of(round4(sum / count), ConfidenceRules.lean(sd).cap(confidence), round4(sd))
    }

    /**
     * Corner maximum lean: the largest lean sustained for 0.75 s within the corner ([sustainedLean], the same
     * definition as the ride maximum), and never less than the apex-region lean. Falls back to the apex-region lean
     * when no window of the corner is eligible (e.g. a long sd from a bag).
     */
    private fun cornerMaxLean(s: CornerSegment, apexLean: MeasuredValue): MeasuredValue {
        val sustained = if (s.sign > 0) sustainedRight else sustainedLeft
        var best = -1
        for (k in s.entryIdx..s.exitIdx) {
            if (sustained[k].isFinite() && sustained[k] > 0 && (best < 0 || sustained[k] > sustained[best])) best = k
        }
        val apexAbs = apexLean.value?.let { abs(it) }
        if (best < 0 || apexAbs != null && apexAbs >= sustained[best]) {
            return MeasuredValue.of(apexAbs, apexLean.confidence, apexLean.sd)
        }
        val mv = leanMv(best)
        return MeasuredValue.of(round4(sustained[best]), mv.confidence, mv.sd)
    }

    /** Apex radius v̄/|ψ̄̇| over the apex region and its sd, capped at [MAX_RADIUS_M] (then reported LOW). */
    private fun apexRadius(region: IntRange): Pair<Double, Double> {
        var vSum = 0.0
        var yawSum = 0.0
        var vSdSum = 0.0
        var yawSdSum = 0.0
        var count = 0
        for (i in region) {
            if (v[i].isNaN() || yaw[i].isNaN()) continue
            vSum += v[i]
            yawSum += abs(yaw[i])
            vSdSum += vSd[i].takeIf { it.isFinite() } ?: 0.0
            yawSdSum += yawSd[i].takeIf { it.isFinite() } ?: 0.0
            count++
        }
        if (count == 0 || yawSum / count <= 1e-6) return Pair(MAX_RADIUS_M, 0.0)
        val vMean = vSum / count
        val yawMean = yawSum / count
        val radius = min(vMean / yawMean, MAX_RADIUS_M)
        val sd = radius * sqrt(
            sq(vSdSum / count / max(vMean, 0.5)) + sq(yawSdSum / count / max(yawMean, 1e-3)) + sq(RADIUS_MODEL_REL_SD),
        )
        return Pair(radius, sd)
    }

    /** Corner braking summary; the pattern rules live in [BrakingPatterns]. */
    private fun brakingFor(s: CornerSegment, braking: List<LongitudinalEvent>): CornerBraking {
        val entryNs = tr.tNs[s.entryIdx]
        val exitNs = tr.tNs[s.exitIdx]
        val windowStartNs = entryNs - BrakingPatterns.BEFORE_WINDOW_NS
        val relevant = braking.filter { tr.tNs[it.endIdx] >= windowStartNs && tr.tNs[it.startIdx] <= exitNs }
        val cls = BrakingPatterns.classify(
            entryNs, tr.tNs[s.apexIdx], exitNs,
            relevant.map { BrakingPatterns.Interval(tr.tNs[it.startIdx], tr.tNs[it.endIdx]) },
        )
        val pattern = cls.pattern
        val defining = cls.definingIndex?.let { relevant[it] }
        val maxDecel = relevant.maxByOrNull { it.peakMps2 }
        val decelAtEntry = (-longAccel[s.entryIdx]).takeIf { it.isFinite() }?.let { max(0.0, it) }
        val braked = pattern == BrakingPattern.TRAIL_BRAKING || pattern == BrakingPattern.MID_CORNER
        return CornerBraking(
            pattern = pattern,
            brakedInCorner = braked,
            maxDecelMps2 = maxDecel?.let { peakMv(it.peakMps2, it.peakSd.takeIf(Double::isFinite) ?: 1.0, it.peakIdx, unresolvedPeak(it), inEvent = true) }
                ?: MeasuredValue.UNAVAILABLE,
            decelAtEntryMps2 = if (pattern == BrakingPattern.NONE) null else decelAtEntry?.let(::round3),
            brakeReleaseOffsetS = defining?.let { offsetS(it.endIdx) },
        )
    }

    /** GNSS course change across the corner must agree with the gyro heading change (research §6.2). */
    private fun gnssCrossCheck(s: CornerSegment): Boolean {
        val from = tr.tNs[s.entryIdx] - 500_000_000L
        val to = tr.tNs[s.exitIdx] + 500_000_000L
        val fixes = p.gnss.fixes.filter { it.tNs in from..to && it.courseRad != null && (it.speedMps ?: 0.0) >= 5.0 }
        if (fixes.size < 2) return true // nothing to compare with: no evidence against
        var dCourse = 0.0
        for (k in 1 until fixes.size) dCourse += wrapPi(fixes[k].courseRad!! - fixes[k - 1].courseRad!!)
        var dPsi = 0.0
        for (i in 0 until n) {
            val t = tr.tNs[i]
            if (t > fixes.first().tNs && t <= fixes.last().tNs && !yaw[i].isNaN()) dPsi += yaw[i] * tr.dtS[i]
        }
        return abs(dCourse - dPsi) <= max(0.2, 0.25 * abs(dPsi))
    }

    // ------------------------------------------------------------------ placement, route, obd

    private fun dominantPlacement(): Placement {
        val secs = p.placementSeconds
        val best = secs.entries.filter { it.value > 0 }.maxByOrNull { it.value } ?: return Placement.UNKNOWN
        return best.key
    }

    private fun placementSummary(): PlacementSummary {
        val secs = p.placementSeconds
        val total = secs.values.sum()
        val shares = Placement.entries.associateWith { if (total > 0) round3((secs[it] ?: 0.0) / total) else if (it == Placement.UNKNOWN) 1.0 else 0.0 }
        return PlacementSummary(dominantPlacement(), shares, p.placementChanges)
    }

    private fun route(): Pair<RouteSummary, List<LatLon>>? {
        if (positions.size < 2) return null
        val pts = positions.map { Pair(it.lat, it.lon) }
        val simplified = RouteSimplifier.simplify(pts, 5.0, 2000)
        val bbox = BoundingBox(
            round7(pts.minOf { it.first }), round7(pts.minOf { it.second }),
            round7(pts.maxOf { it.first }), round7(pts.maxOf { it.second }),
        )
        val summary = RouteSummary(
            polyline = PolylineEncoder.encode(simplified),
            pointCount = simplified.size,
            bbox = bbox,
            start = LatLon(round7(pts.first().first), round7(pts.first().second)),
            end = LatLon(round7(pts.last().first), round7(pts.last().second)),
        )
        return Pair(summary, simplified.map { LatLon(round7(it.first), round7(it.second)) })
    }

    private fun obdSummary(): ObdSummary? {
        if (p.obdLatest.isEmpty() && p.dtcsSeen.isEmpty()) return null
        return ObdSummary(
            signalsRecorded = p.obdLatest.keys.sortedBy(ObdSignal::id),
            coolantMaxC = p.obdCoolantMax.takeIf { it.isFinite() },
            batteryMinV = p.obdBatteryMin.takeIf { it.isFinite() },
            dtcsSeen = p.dtcsSeen.sorted(),
        )
    }

    private fun sq(x: Double) = x * x

    companion object {
        const val MOUNT_MODEL_SD = 0.01
        /** An event with more than this share of GNSS-sourced longitudinal ticks has an unresolved peak. */
        const val UNRESOLVED_SHARE = 0.2
        const val UNRESOLVED_PEAK_REL_SD = 0.5
        const val EVENT_PEAK_REL_SD = 0.10
        const val MAX_INTERPOLATED_BODY_YAW_S = 2.5
        const val INTERPOLATED_YAW_SD_FLOOR = 0.03 // rad/s
        const val INTERPOLATED_YAW_SD_SHARE = 0.3
        const val DISTANCE_SCALE_SD = 0.003 // Doppler scale/latency/grade residual (research §4.3, estimate)
        /** Share of the Doppler σ that can remain as a bias through a crawl after the fold correction (simulation). */
        const val CRAWL_RESIDUAL_FRACTION = 0.6
        const val LIVE_MOVING_SLACK_NS = 5_000_000_000L
        /** An IMU event peak below this share of the GNSS 1 s peak is attenuation (audit H4). */
        const val ATTENUATION_RATIO = 0.85
        /** Only GNSS peaks from this size are trusted for the attenuation check (Doppler noise). */
        const val ATTENUATION_MIN_GNSS_MPS2 = 2.0
        /** 1σ of where a start or stop falls in time (simulation, stop-and-go with urban Doppler noise). */
        const val TRANSITION_TIME_SD_S = 1.5
        /** GNSS gaps from this long are bridged by scaled dead reckoning (audit H1). */
        const val MIN_BRIDGE_GAP_S = 5.0
        const val MIN_BRIDGE_LENGTH_M = 100.0
        /** Position 1σ assumed for a fix without hAcc. */
        const val DEFAULT_FIX_ACC_M = 5.0
        const val MAX_RADIUS_M = 2000.0
        /** The path radius is not constant over the apex region (κ ≥ 0.8·κ_max): ≈ 2 % model error (simulation). */
        const val RADIUS_MODEL_REL_SD = 0.02
        const val LEAN_SUSTAIN_HALF_S = 0.35 // ± 7 ticks at 20 Hz: a 0.75 s window
        /** Half window of the quadratic fit for the roll acceleration φ̈ (± 0.5 s: smooths yaw noise, keeps a 2 s turn). */
        const val ROLL_ACCEL_HALF_S = 0.5
        const val ROLL_ACCEL_LPF_HZ = 1.0
        /** Corners slower than this anywhere are left out of the smoothness and consistency scores (unchanged in 0.3.2). */
        const val STYLE_MIN_SPEED_MPS = 4.0
        const val HIST_BIN_DEG = 5.0
        /** Corner trace (v1.9, A4): padding before entry and after exit, rate and size budget. */
        const val TRACE_PAD_S = 3.0
        const val TRACE_RATE_HZ = 10.0
        const val TRACE_MAX_PER_CORNER = 300
        const val TRACE_MAX_SAMPLES = 40_000
        const val HIST_BINS = 13
        fun round1(x: Double) = kotlin.math.round(x * 10) / 10
        fun round2(x: Double) = kotlin.math.round(x * 100) / 100
        fun round3(x: Double) = kotlin.math.round(x * 1000) / 1000
        fun round4(x: Double) = kotlin.math.round(x * 10000) / 10000
        fun round7(x: Double) = kotlin.math.round(x * 1e7) / 1e7
    }
}

private fun Confidence?.atLeastMedium(): Boolean = this != null && this >= Confidence.MEDIUM
