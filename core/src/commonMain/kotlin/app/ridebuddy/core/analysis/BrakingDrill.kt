package app.ridebuddy.core.analysis

import app.ridebuddy.core.CORE_VERSION
import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.math.G0
import app.ridebuddy.core.math.movingAverage
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.ConfidenceRules
import app.ridebuddy.core.model.MeasuredValue
import app.ridebuddy.core.model.Placement
import kotlinx.serialization.Serializable
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

/** Where the rider says the phone is for a braking drill (feature A5). Trouser and jacket pockets are both BODY to core. */
@Serializable
enum class DrillPhonePosition { TROUSER_POCKET, JACKET_POCKET, BAG, MOUNTED }

/** Inputs of [BrakingDrill.analyze] (CONTRACTS §5.7). */
@Serializable
data class BrakingDrillOptions(
    /** The speed the rider chose to brake from (m/s); informational, null = none chosen. */
    val targetSpeedMps: Double? = null,
    /** Hard cap (m/s); any run-up above it (plus [BrakingDrill.CAP_TOLERANCE_MPS]) excludes the stop. ≤ 40 km/h. */
    val speedCapMps: Double = BrakingDrill.MAX_CAP_MPS,
    val phonePosition: DrillPhonePosition = DrillPhonePosition.TROUSER_POCKET,
)

/** Why a stop is not a drill rep (closed set). */
@Serializable
enum class DrillExclusion {
    /** The run-up before this stop went above the drill's speed cap. */
    EXCEEDED_SPEED_CAP,
    /** Braking started below 3.5 m/s (12.6 km/h): too slow to measure a stop. */
    TOO_SLOW,
    /** The heading changed by more than 15° while braking: not a straight-line stop. */
    NOT_STRAIGHT,
    /** Speed or acceleration was missing during the stop (GNSS or IMU gap, pause). */
    DATA_GAP,
    /** The bike rolled to a stop: no braking of at least 1.5 m/s² (≈ 0.15 g). */
    NO_FIRM_BRAKING,
}

/** Why the brake build-up time and onset jerk of a rep are not shown (closed set). */
@Serializable
enum class DrillTimingHidden {
    /** Jacket pocket or bag: the phone's own motion makes onset timing too noisy (audit-core-accuracy M9). */
    PHONE_POSITION,
    /** Over 20 % of the stop's deceleration came from 1 Hz GNSS speed (forward axis not learnt yet): timing unresolved. */
    FORWARD_AXIS_NOT_LEARNT,
    /** Core did not recognise the placement during this stop (UNKNOWN or BAG). */
    PLACEMENT_UNCERTAIN,
}

/** One measured straight-line stop. Offsets are seconds from the ride start; all accelerations are magnitudes ≥ 0. */
@Serializable
data class BrakingDrillRep(
    val index: Int,
    /** Brake onset: deceleration rose through max(20 % of the peak, 0.5 m/s²). */
    val onsetOffsetS: Double,
    /** Speed fell below 0.15 m/s. */
    val stopOffsetS: Double,
    val startSpeedMps: MeasuredValue,
    /** Highest 0.2 s mean deceleration. */
    val peakDecelMps2: MeasuredValue,
    /** Mean fully developed deceleration (UN ECE R78 definition, from 0.8·v₀ to 0.1·v₀). */
    val meanDecelMps2: MeasuredValue,
    /** ∫v dt from brake onset to the stop (GNSS speed fused with the IMU). */
    val stoppingDistanceM: MeasuredValue,
    val stoppingTimeS: Double,
    /** Brake onset to 90 % of the peak; null when [timingHidden] is set. */
    val buildUpS: MeasuredValue,
    /** True when the build-up was faster than the analysis can resolve; [buildUpS] then holds that limit. */
    val buildUpBelowResolution: Boolean,
    /** 0.6·peak / (t₈₀ − t₂₀) on the rising edge (the summary's jerk definition); null when [timingHidden] is set. */
    val onsetJerkMps3: MeasuredValue,
    val timingHidden: DrillTimingHidden?,
    /** Share of the stop's ticks whose deceleration came from the IMU (rest: 1 Hz GNSS). */
    val imuShare: Double,
    /** Highest speed between the previous stop and this one (m/s). */
    val runUpMaxSpeedMps: Double,
    val placement: Placement,
)

@Serializable
data class DrillExcludedStop(val stopOffsetS: Double, val onsetOffsetS: Double?, val reason: DrillExclusion, val runUpMaxSpeedMps: Double)

/**
 * Rep-to-rep spread of one quantity. [spreadSd] is the sample sd across reps; [measurementSd] is the typical random
 * 1σ of one rep (systematic parts that are shared by every rep, e.g. the 10 % peak-filter term, are left out because
 * they do not change rep-to-rep differences). [withinMeasurementNoise]: the reps differ by no more than the phone can
 * tell apart. [cvPct] = spreadSd / mean × 100. Confidence follows the rep count: ≥ 8 high, ≥ 5 medium, else low.
 */
@Serializable
data class DrillSpread(
    val mean: Double,
    val min: Double,
    val max: Double,
    val spreadSd: Double,
    val measurementSd: Double,
    val cvPct: Double,
    val withinMeasurementNoise: Boolean,
    val repCount: Int,
    val confidence: Confidence,
)

@Serializable
data class DrillConsistency(
    val peakDecelMps2: DrillSpread?,
    val meanDecelMps2: DrillSpread?,
    val buildUpS: DrillSpread?,
)

/** Result of a braking-drill session (CONTRACTS §5.7). */
@Serializable
data class BrakingDrillResult(
    val schemaVersion: Int = 1,
    val rideId: String,
    val coreVersion: String,
    val options: BrakingDrillOptions,
    val reps: List<BrakingDrillRep>,
    val excluded: List<DrillExcludedStop>,
    /** The bike went above the cap at any time: the app must discard the session (nothing is kept). */
    val overSpeedCap: Boolean,
    val maxSpeedMps: Double?,
    /** Present with ≥ 3 reps (2 reps say nothing about consistency). */
    val consistency: DrillConsistency?,
)

/**
 * Braking-drill analysis (feature A5, docs/research/core.md §17): every straight-line stop of a short drill session,
 * measured on the post-ride 20 Hz series (RTS-smoothed GNSS speed fused with the IMU, zero-phase 3 Hz longitudinal
 * acceleration) of a finished [RideProcessor]. Pure: no state, same input → same output.
 *
 * Segmentation: a stop is speed falling below 1 m/s and staying there for 1 s, after moving faster than 2 m/s; its braking phase is the run of falling
 * speed before it (≤ 15 s). Onset, peak, build-up and jerk come from the deceleration in that phase; distance and
 * mean deceleration from the speed. It never estimates a reaction time: no stimulus exists whose timing the phone knows.
 */
object BrakingDrill {
    const val MAX_CAP_MPS = 40.0 / 3.6
    /** 1 km/h: within the smoothed speed's typical 1σ, so a rider holding exactly 40 is not excluded by noise. */
    const val CAP_TOLERANCE_MPS = 0.3
    const val STOP_MPS = 1.0
    const val ARM_MPS = 2.0
    const val STOPPED_MPS = 0.15
    const val MIN_START_MPS = 3.5
    const val MIN_PEAK_MPS2 = 1.5
    const val ONSET_FLOOR_MPS2 = 0.5
    const val MAX_HEADING_CHANGE_RAD = 15.0 * kotlin.math.PI / 180
    const val MAX_BRAKING_S = 15.0
    const val MIN_IMU_SHARE = 0.8
    /** Deceleration below this, at low speed, after the peak = the bike has stopped. */
    const val DECEL_END_MPS2 = 0.3

    /** Shortest build-up the 3 Hz zero-phase filter resolves (simulator survey, core.md §17.3). */
    const val MIN_RESOLVABLE_BUILD_UP_S = 0.2
    /** 1σ of a build-up time: filter smear and grid quantisation (core.md §17.3). */
    const val BUILD_UP_SD_S = 0.06
    /** 1σ of the onset instant along the speed trace (filter smear), used for the distance sd. */
    const val ONSET_TIME_SD_S = 0.05
    const val GNSS_ONSET_TIME_SD_S = 0.5
    /** Correlation time of the 3 Hz zero-phase deceleration (independent samples for a mean). */
    const val CORRELATION_S = 0.3
    /** Shared scale part of a mean deceleration (forward-axis angle, accelerometer scale, filter), 1σ share. */
    const val MEAN_DECEL_SCALE_SHARE = 0.06
    /** Every event peak adds 10 % of its value (audit-core-accuracy H7: 3 Hz filter + 0.2 s mean misread peaks ≈ 12 % RMS). */
    const val PEAK_FILTER_SHARE = 0.10

    fun analyze(processor: RideProcessor, options: BrakingDrillOptions): BrakingDrillResult {
        val series = processor.analysisSeries ?: error("BrakingDrill.analyze needs a finished processor (call finish first)")
        val p = processor.pipelineForTest
        return analyze(
            Input(
                rideId = processor.config.rideId,
                tickHz = processor.config.liveTickHz,
                startNs = p.startNs ?: series.tNs.firstOrNull() ?: 0L,
                tNs = series.tNs,
                speed = series.speed,
                speedSd = series.speedSd,
                longAccel = series.longAccel,
                longAccelSd = series.longAccelSd,
                yawRate = series.yawRate,
                longFromImu = series.longFromImu,
                placement = Array(series.tNs.size) { if (it < p.trace.size) p.trace.placementAt(it) else Placement.UNKNOWN },
                lagConverged = p.lag.uncertaintyS <= 0.1,
            ),
            options,
        )
    }

    /** The series the analysis needs (index-aligned, uniform [tickHz] grid). */
    class Input(
        val rideId: String,
        val tickHz: Double,
        val startNs: Long,
        val tNs: LongArray,
        val speed: DoubleArray,
        val speedSd: DoubleArray,
        val longAccel: DoubleArray,
        val longAccelSd: DoubleArray,
        val yawRate: DoubleArray,
        val longFromImu: BooleanArray,
        val placement: Array<Placement>,
        val lagConverged: Boolean,
    )

    fun analyze(input: Input, options: BrakingDrillOptions): BrakingDrillResult {
        require(options.speedCapMps.isFinite() && options.speedCapMps > 0) { "speedCapMps must be a positive number" }
        require(options.targetSpeedMps == null || (options.targetSpeedMps.isFinite() && options.targetSpeedMps in 0.0..MAX_CAP_MPS + 1e-9)) {
            "targetSpeedMps must be within 0..40 km/h"
        }
        val cap = options.speedCapMps.coerceIn(1.0, MAX_CAP_MPS)
        val opts = options.copy(speedCapMps = cap)
        val n = input.tNs.size
        val v = input.speed
        val dt = 1.0 / input.tickHz
        val x = DoubleArray(n) { if (input.longAccel[it].isNaN()) Double.NaN else -input.longAccel[it] }
        val avg = movingAverage(DoubleArray(n) { if (x[it].isNaN()) 0.0 else x[it] }, (0.1 * input.tickHz).roundToInt())
        var maxSpeed = Double.NaN
        for (s in v) if (!s.isNaN() && !(s <= maxSpeed)) maxSpeed = s
        val reps = ArrayList<BrakingDrillRep>()
        val excluded = ArrayList<DrillExcludedStop>()
        fun off(i: Double) = round3((input.tNs[0] - input.startNs) / 1e9 + i * dt)

        var prevStop = -1
        var armed = false
        var i = 1
        while (i < n) {
            // Hysteresis: a stop counts only after the bike was really moving (> 2 m/s) since the previous one, so speed
            // noise around 0.3 m/s while standing is not a string of stops.
            if (v[i] > ARM_MPS) armed = true
            // A stop: speed falls below 1 m/s and stays below it for 1 s. (The smoothed GNSS speed can hover at
            // 0.3–0.6 m/s for seconds after a real stop: Doppler noise is rectified at standstill.)
            val holdTicks = input.tickHz.toInt()
            val entry = armed && v[i] < STOP_MPS && v[i - 1] >= STOP_MPS &&
                (i until min(n, i + holdTicks)).all { q -> v[q].isNaN() || v[q] < STOP_MPS }
            if (!entry) {
                i++
                continue
            }
            armed = false
            val k = i
            var runUpMax = 0.0
            for (j in prevStop + 1 until k) if (!v[j].isNaN()) runUpMax = max(runUpMax, v[j])
            // Braking phase: speed falling (0.05 m/s tolerance for noise) going back from the stop, at most 15 s.
            var j0 = k
            val limit = max(prevStop + 1, k - (MAX_BRAKING_S * input.tickHz).toInt())
            while (j0 - 1 >= limit && !v[j0 - 1].isNaN() && v[j0 - 1] >= v[j0] - 0.05) j0--
            val gapBefore = j0 - 1 >= 0 && v[j0 - 1].isNaN()
            // Next "moving" boundary, so the next search starts after this stop.
            var stopIdx = k
            while (stopIdx + 1 < n && stopIdx - k < 3 * input.tickHz && v[stopIdx] > STOPPED_MPS && !v[stopIdx + 1].isNaN()) stopIdx++
            prevStop = k
            i = k + 1

            val stopOff = off(stopIdx.toDouble())
            if (runUpMax > cap + CAP_TOLERANCE_MPS) {
                excluded.add(DrillExcludedStop(stopOff, null, DrillExclusion.EXCEEDED_SPEED_CAP, round3(runUpMax)))
                continue
            }
            var peakIdx = j0
            for (q in j0..k) if (avg[q] > avg[peakIdx]) peakIdx = q
            val peak = avg[peakIdx]
            if (peak < MIN_PEAK_MPS2) {
                excluded.add(DrillExcludedStop(stopOff, null, DrillExclusion.NO_FIRM_BRAKING, round3(runUpMax)))
                continue
            }
            // Timing levels use the plateau (median deceleration while ≥ 50 % of the peak), not the single highest
            // instant: a pocket's 1–2 Hz wobble adds ±0.4 m/s² overshoots that would push "90 % of peak" late.
            val plateau = plateau(x, j0, k, peak)
            val level = max(0.2 * plateau, ONSET_FLOOR_MPS2)
            val onset = crossingBack(x, j0, peakIdx, level) ?: j0.toDouble()
            val v0 = interp(v, onset)
            if (!(v0 >= MIN_START_MPS)) {
                excluded.add(DrillExcludedStop(stopOff, off(onset), DrillExclusion.TOO_SLOW, round3(runUpMax)))
                continue
            }
            val from = onset.toInt()
            val gap = gapBefore || (from..stopIdx).any { q ->
                v[q].isNaN() || x[q].isNaN() || (q > from && input.tNs[q] - input.tNs[q - 1] > 1.5e9 / input.tickHz)
            }
            if (gap) {
                excluded.add(DrillExcludedStop(stopOff, off(onset), DrillExclusion.DATA_GAP, round3(runUpMax)))
                continue
            }
            var heading = 0.0
            for (q in from..stopIdx) if (v[q] > 2.0 && !input.yawRate[q].isNaN()) heading += input.yawRate[q] * dt
            if (abs(heading) > MAX_HEADING_CHANGE_RAD) {
                excluded.add(DrillExcludedStop(stopOff, off(onset), DrillExclusion.NOT_STRAIGHT, round3(runUpMax)))
                continue
            }
            // The stop instant: speed below 0.15 m/s, or — earlier — the deceleration ending below 1.5 m/s. Smoothed GNSS
            // speed creeps at 0.2–0.4 m/s for ≈ 1 s after a real stop (Doppler noise is rectified at standstill); the
            // IMU sees the stop itself.
            val speedStop = crossingDownSpeed(v, peakIdx, stopIdx, STOPPED_MPS) ?: stopIdx.toDouble()
            var imuStop: Double? = null
            for (q in peakIdx until stopIdx) if (v[q] < 1.5 && x[q] >= DECEL_END_MPS2 && x[q + 1] < DECEL_END_MPS2) {
                imuStop = q + (x[q] - DECEL_END_MPS2) / (x[q] - x[q + 1])
                break
            }
            val stopFrac = min(speedStop, imuStop ?: speedStop)
            reps.add(measure(input, opts, reps.size, x, onset, peakIdx, peak, plateau, stopFrac, v0, runUpMax, dt, ::off))
        }
        val overCap = !maxSpeed.isNaN() && maxSpeed > cap + CAP_TOLERANCE_MPS
        return BrakingDrillResult(
            rideId = input.rideId,
            coreVersion = CORE_VERSION,
            options = opts,
            reps = reps,
            excluded = excluded,
            overSpeedCap = overCap,
            maxSpeedMps = if (maxSpeed.isNaN()) null else round3(maxSpeed),
            consistency = if (reps.size >= 3) consistency(reps) else null,
        )
    }

    private fun measure(
        input: Input, opts: BrakingDrillOptions, index: Int, x: DoubleArray, onset: Double, peakIdx: Int, peak: Double, plateau: Double,
        stop: Double, v0: Double, runUpMax: Double, dt: Double, off: (Double) -> Double,
    ): BrakingDrillRep {
        val v = input.speed
        val from = onset.toInt()
        val to = min(v.size - 1, kotlin.math.ceil(stop).toInt())
        val ticks = (from..to)
        val imuShare = ticks.count { input.longFromImu.getOrElse(it) { false } }.toDouble() / ticks.count().coerceAtLeast(1)
        val placement = input.placement[peakIdx]
        val gnssSourced = imuShare < MIN_IMU_SHARE

        // Peak: random part (per-tick sd) and the shared 10 % filter term; a GNSS-sourced stop cannot resolve its peak
        // (H7): low, sd + 50 % of the value.
        val peakRandomSd = input.longAccelSd[peakIdx].takeIf { it.isFinite() } ?: 1.0
        var peakSd = sqrt(sq(peakRandomSd) + sq(PEAK_FILTER_SHARE * peak))
        var peakConf = ConfidenceRules.acceleration(peakSd)
        if (gnssSourced) {
            peakSd += 0.5 * peak
            peakConf = Confidence.LOW
        }
        if (placement == Placement.UNKNOWN || placement == Placement.BAG) peakConf = peakConf.cap(Confidence.MEDIUM)

        // Distance: ∫v dt on the fused speed (trapezoid with fractional ends).
        val dist = integrate(v, onset, stop, dt)
        val meanVSd = mean(ticks.map { input.speedSd[it] }.filter { it.isFinite() }) ?: 0.5
        val stopTime = (stop - onset) * dt
        // With GNSS-sourced deceleration the onset instant itself is unresolved (1 Hz speed, smoothed): ±0.5 s.
        val onsetSd = if (gnssSourced) GNSS_ONSET_TIME_SD_S else ONSET_TIME_SD_S
        val distSd = sqrt(sq(meanVSd * stopTime) + sq(v0 * onsetSd))
        var distConf = distanceConfidence(distSd, dist)
        if (gnssSourced) distConf = Confidence.LOW
        if (!input.lagConverged) distConf = distConf.cap(Confidence.MEDIUM)

        // Mean fully developed deceleration (UN ECE R78): (v_b² − v_e²) / (2 (s_e − s_b)), v_b = 0.8 v₀, v_e = 0.1 v₀.
        val tb = crossingDownSpeed(v, from, to, 0.8 * v0)
        val te = crossingDownSpeed(v, from, to, 0.1 * v0)
        // With IMU deceleration: the distance-weighted mean of the fused deceleration between those speeds,
        // ∫a·v dt / ∫v dt, which equals (v_b² − v_e²) / (2 Δs) for a = −dv/dt and is free of the speed smoother's
        // smear (that stretched Δs and read ≈ 8 % low in the simulator survey, core.md §17.3). GNSS-sourced stops use
        // the speed form and are low.
        val mfdd = if (tb != null && te != null && te > tb) {
            val ds = integrate(v, tb, te, dt)
            val vb = 0.8 * v0
            val ve = 0.1 * v0
            val conf = { sd: Double -> ConfidenceRules.acceleration(sd).let { c -> if (placement == Placement.UNKNOWN || placement == Placement.BAG) c.cap(Confidence.MEDIUM) else c } }
            if (ds <= 0.05) {
                MeasuredValue.UNAVAILABLE
            } else if (!gnssSourced) {
                val xv = DoubleArray(v.size) { q -> if (x[q].isNaN() || v[q].isNaN()) 0.0 else x[q] * v[q] }
                val value = integrate(xv, tb, te, dt) / ds
                val spanS = (te - tb) * dt
                val sdTicks = (tb.toInt()..min(v.size - 1, kotlin.math.ceil(te).toInt())).map { input.longAccelSd[it] }.filter { it.isFinite() }
                val randomSd = (mean(sdTicks) ?: 1.0) / sqrt(max(1.0, spanS / CORRELATION_S))
                val sd = sqrt(sq(randomSd) + sq(MEAN_DECEL_SCALE_SHARE * value))
                MeasuredValue.of(round4(value), conf(sd), round4(sd))
            } else {
                val value = (vb * vb - ve * ve) / (2 * ds)
                val dsSd = meanVSd * (te - tb) * dt
                val vSd0 = interp(input.speedSd, onset).takeIf { it.isFinite() } ?: meanVSd
                val sd = value * sqrt(sq(2 * vb * 0.8 * vSd0 / (vb * vb - ve * ve)) + sq(dsSd / ds))
                MeasuredValue.of(round4(value), Confidence.LOW, round4(sd))
            }
        } else {
            MeasuredValue.UNAVAILABLE
        }

        val timingHidden = when {
            opts.phonePosition == DrillPhonePosition.JACKET_POCKET || opts.phonePosition == DrillPhonePosition.BAG -> DrillTimingHidden.PHONE_POSITION
            gnssSourced -> DrillTimingHidden.FORWARD_AXIS_NOT_LEARNT
            placement != Placement.BODY && placement != Placement.MOUNTED -> DrillTimingHidden.PLACEMENT_UNCERTAIN
            else -> null
        }
        var buildUp = MeasuredValue.UNAVAILABLE
        var below = false
        var jerk = MeasuredValue.UNAVAILABLE
        if (timingHidden == null) {
            // Spans on the 3 Hz zero-phase signal are longer than the physical ones; [RampCalibration] maps them back
            // through the filter's own response to linear ramps (core.md §17.3).
            val calib = RampCalibration.forRate(input.tickHz)
            val t90 = crossingForward(x, onset, peakIdx, 0.9 * plateau)
            if (t90 != null) {
                val ramp = calib.rampFor20to90((t90 - onset) * dt)
                below = ramp == null || 0.7 * ramp < MIN_RESOLVABLE_BUILD_UP_S
                val value = if (ramp == null) MIN_RESOLVABLE_BUILD_UP_S else max(0.7 * ramp, MIN_RESOLVABLE_BUILD_UP_S)
                val mounted = placement == Placement.MOUNTED && opts.phonePosition == DrillPhonePosition.MOUNTED
                // Pocket timing is medium at best (audit P8: THIGH p10/p90 onset jerk 0.66–1.33 × truth).
                val conf = when {
                    below -> Confidence.LOW
                    mounted -> Confidence.HIGH
                    else -> Confidence.MEDIUM
                }
                buildUp = MeasuredValue.of(round3(value), conf, BUILD_UP_SD_S)
            }
            val t20 = crossingForward(x, onset - 1, peakIdx, 0.2 * plateau)
            val t80 = crossingForward(x, onset - 1, peakIdx, 0.8 * plateau)
            if (t20 != null && t80 != null) {
                val ramp = calib.rampFor20to80((t80 - t20) * dt)
                val resolved = ramp != null && 0.6 * ramp >= MIN_RESOLVABLE_BUILD_UP_S * 0.6
                val span = if (ramp == null) MIN_RESOLVABLE_BUILD_UP_S * 0.6 else max(0.6 * ramp, MIN_RESOLVABLE_BUILD_UP_S * 0.6)
                val value = 0.6 * plateau / span
                val sd = value * sqrt(sq(BUILD_UP_SD_S / span) + sq(PEAK_FILTER_SHARE))
                val c = if (placement == Placement.MOUNTED && opts.phonePosition == DrillPhonePosition.MOUNTED) Confidence.MEDIUM else Confidence.LOW
                jerk = MeasuredValue.of(round3(value), if (resolved) c else Confidence.LOW, round3(sd))
            }
        }

        return BrakingDrillRep(
            index = index,
            onsetOffsetS = off(onset),
            stopOffsetS = off(stop),
            startSpeedMps = MeasuredValue.of(
                round4(v0), ConfidenceRules.speed(interp(input.speedSd, onset).takeIf { it.isFinite() } ?: 1.0),
                round4(interp(input.speedSd, onset).takeIf { it.isFinite() } ?: 1.0),
            ),
            peakDecelMps2 = MeasuredValue.of(round4(peak), peakConf, round4(peakSd)),
            meanDecelMps2 = mfdd,
            stoppingDistanceM = MeasuredValue.of(round3(dist), distConf, round3(distSd)),
            stoppingTimeS = round3(stopTime),
            buildUpS = buildUp,
            buildUpBelowResolution = below,
            onsetJerkMps3 = jerk,
            timingHidden = timingHidden,
            imuShare = round3(imuShare),
            runUpMaxSpeedMps = round3(runUpMax),
            placement = placement,
        )
    }

    private fun consistency(reps: List<BrakingDrillRep>): DrillConsistency {
        fun spread(values: List<Pair<Double, Double>>): DrillSpread? {
            if (values.size < 3) return null
            val xs = values.map { it.first }
            val m = xs.average()
            val sd = sqrt(xs.sumOf { sq(it - m) } / (xs.size - 1))
            val meas = sqrt(values.map { sq(it.second) }.average())
            return DrillSpread(
                mean = round4(m), min = round4(xs.min()), max = round4(xs.max()), spreadSd = round4(sd), measurementSd = round4(meas),
                cvPct = round1(if (m > 0) 100 * sd / m else 0.0), withinMeasurementNoise = sd <= meas, repCount = xs.size,
                confidence = when {
                    xs.size >= 8 -> Confidence.HIGH
                    xs.size >= 5 -> Confidence.MEDIUM
                    else -> Confidence.LOW
                },
            )
        }
        // Random parts only: the peak's shared 10 % filter term moves every rep the same way.
        val peaks = reps.filter { it.peakDecelMps2.confidence != Confidence.LOW }.mapNotNull { r ->
            val v = r.peakDecelMps2.value ?: return@mapNotNull null
            val sd = r.peakDecelMps2.sd ?: return@mapNotNull null
            v to sqrt(max(0.0, sq(sd) - sq(PEAK_FILTER_SHARE * v)))
        }
        val mfdd = reps.mapNotNull { r -> r.meanDecelMps2.value?.let { it to (r.meanDecelMps2.sd ?: 0.0) } }
        val build = reps.filter { !it.buildUpBelowResolution }.mapNotNull { r -> r.buildUpS.value?.let { it to (r.buildUpS.sd ?: BUILD_UP_SD_S) } }
        return DrillConsistency(spread(peaks), spread(mfdd), spread(build))
    }

    /** Drill stopping-distance rule (CONTRACTS §5.7): high ≤ 5 %, medium ≤ 12 % of the distance (1σ). */
    fun distanceConfidence(sdM: Double, valueM: Double): Confidence {
        if (valueM <= 0) return Confidence.LOW
        val r = sdM / valueM
        return when {
            r <= 0.05 -> Confidence.HIGH
            r <= 0.12 -> Confidence.MEDIUM
            else -> Confidence.LOW
        }
    }

    /** Median deceleration over the ticks in [from, to] that are at least half the peak. */
    private fun plateau(x: DoubleArray, from: Int, to: Int, peak: Double): Double {
        val xs = (from..to).map { x[it] }.filter { !it.isNaN() && it >= 0.5 * peak }.sorted()
        if (xs.isEmpty()) return peak
        val m = xs.size / 2
        return if (xs.size % 2 == 1) xs[m] else 0.5 * (xs[m - 1] + xs[m])
    }

    /** Last upward crossing of [level] in x before [peak], searching back to [from]; fractional index. */
    private fun crossingBack(x: DoubleArray, from: Int, peak: Int, level: Double): Double? {
        for (q in peak downTo from + 1) {
            val a = x[q - 1]
            val b = x[q]
            if (a.isNaN() || b.isNaN()) return null
            if (a < level && b >= level) return q - 1 + (level - a) / (b - a)
        }
        return null
    }

    /** First upward crossing of [level] after fractional index [from] up to [to]. */
    private fun crossingForward(x: DoubleArray, from: Double, to: Int, level: Double): Double? {
        val start = max(0, kotlin.math.floor(from).toInt())
        if (start < x.size && !x[start].isNaN() && x[start] >= level && start.toDouble() >= from) return start.toDouble()
        for (q in start until min(to, x.size - 1)) {
            val a = x[q]
            val b = x[q + 1]
            if (a.isNaN() || b.isNaN()) continue
            if (a < level && b >= level) {
                val t = q + (level - a) / (b - a)
                if (t >= from) return t
            }
        }
        return if (to < x.size && x[to] >= level) to.toDouble() else null
    }

    /** First downward crossing of [level] in speed within [from, to]. */
    private fun crossingDownSpeed(v: DoubleArray, from: Int, to: Int, level: Double): Double? {
        for (q in max(0, from) until min(to, v.size - 1)) {
            val a = v[q]
            val b = v[q + 1]
            if (a.isNaN() || b.isNaN()) continue
            if (a > level && b <= level) return q + (a - level) / (a - b)
        }
        return null
    }

    private fun interp(y: DoubleArray, t: Double): Double {
        val i = t.toInt().coerceIn(0, y.size - 1)
        val j = min(i + 1, y.size - 1)
        val f = t - i
        return y[i] + (y[j] - y[i]) * f
    }

    /** ∫ y dt between fractional indices (linear interpolation). */
    private fun integrate(y: DoubleArray, a: Double, b: Double, dt: Double): Double {
        if (b <= a) return 0.0
        var sum = 0.0
        var t = a
        while (t < b) {
            val next = min(b, kotlin.math.floor(t) + 1.0)
            sum += 0.5 * (interp(y, t) + interp(y, next)) * (next - t)
            t = next
        }
        return sum * dt
    }

    private fun mean(xs: List<Double>): Double? = if (xs.isEmpty()) null else xs.average()
    private fun sq(x: Double) = x * x
    private fun round1(x: Double) = kotlin.math.round(x * 10) / 10
    private fun round3(x: Double) = kotlin.math.round(x * 1000) / 1000
    private fun round4(x: Double) = kotlin.math.round(x * 10000) / 10000

    /**
     * The analysis filter's response to linear deceleration ramps: for a ramp of R seconds (0 → peak, then hold), the
     * 20→90 % and 20→80 % rise spans measured on the zero-phase 3 Hz signal at [rate]. Inverting it turns a measured
     * span into the physical ramp; spans at or below the response to a 0.05 s ramp cannot be inverted (null).
     */
    class RampCalibration private constructor(private val ramps: DoubleArray, private val s90: DoubleArray, private val s80: DoubleArray) {
        fun rampFor20to90(spanS: Double): Double? = invert(s90, spanS)
        fun rampFor20to80(spanS: Double): Double? = invert(s80, spanS)

        private fun invert(spans: DoubleArray, span: Double): Double? {
            if (!(span > spans[0])) return null
            for (k in 1 until spans.size) {
                if (span <= spans[k]) {
                    val f = (span - spans[k - 1]) / (spans[k] - spans[k - 1])
                    return ramps[k - 1] + f * (ramps[k] - ramps[k - 1])
                }
            }
            // Beyond the table (≥ 2 s ramps): the filter's added span is constant there.
            val last = spans.size - 1
            return ramps[last] + (span - spans[last])
        }

        companion object {
            /** Built per call (40 short filter runs, well under a millisecond): no shared mutable state across threads. */
            fun forRate(rate: Double): RampCalibration = build(rate)

            private fun build(rate: Double): RampCalibration {
                val ramps = DoubleArray(40) { 0.05 * (it + 1) }
                val s90 = DoubleArray(ramps.size)
                val s80 = DoubleArray(ramps.size)
                for ((k, r) in ramps.withIndex()) {
                    val pre = (2.0 * rate).toInt()
                    val n = pre + ((r + 3.0) * rate).toInt()
                    val x = DoubleArray(n) { i -> ((i - pre) / rate / r).coerceIn(0.0, 1.0) }
                    val y = SignalPrep.zeroPhaseLowPass(x, LONG_ACCEL_LPF_HZ, rate)
                    val peak = y.max()
                    fun first(level: Double): Double {
                        for (i in 1 until n) if (y[i - 1] < level && y[i] >= level) return i - 1 + (level - y[i - 1]) / (y[i] - y[i - 1])
                        return 0.0
                    }
                    val t20 = first(0.2 * peak)
                    s90[k] = (first(0.9 * peak) - t20) / rate
                    s80[k] = (first(0.8 * peak) - t20) / rate
                }
                for (k in 1 until ramps.size) {
                    s90[k] = max(s90[k], s90[k - 1] + 1e-6)
                    s80[k] = max(s80[k], s80[k - 1] + 1e-6)
                }
                return RampCalibration(ramps, s90, s80)
            }
        }
    }

    /** The post-ride longitudinal-acceleration low-pass (RideAnalyzer.prepareSignals). */
    const val LONG_ACCEL_LPF_HZ = 3.0

    /** Convenience for UI copy and tests. */
    fun toG(mps2: Double) = mps2 / G0
}
