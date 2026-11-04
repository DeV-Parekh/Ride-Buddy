package app.ridebuddy.core.estimation

import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.analysis.RideTrace
import app.ridebuddy.core.analysis.TickFlags
import app.ridebuddy.core.events.CrashDetector
import app.ridebuddy.core.events.LiveBrakingTracker
import app.ridebuddy.core.events.LiveCornerTracker
import app.ridebuddy.core.math.Biquad
import app.ridebuddy.core.math.BiquadCoefficients
import app.ridebuddy.core.math.G0
import app.ridebuddy.core.math.Mat3
import app.ridebuddy.core.math.Quaternion
import app.ridebuddy.core.math.Vec3
import app.ridebuddy.core.math.wrapPi
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.DataQualityNote
import app.ridebuddy.core.model.MotionState
import app.ridebuddy.core.model.Placement
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.ObdSample
import app.ridebuddy.core.sensor.ObdSignal
import app.ridebuddy.core.sensor.SensorAccuracy
import app.ridebuddy.core.sensor.SensorKind
import kotlin.math.abs
import kotlin.math.atan
import kotlin.math.atan2
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.roundToLong
import kotlin.math.sqrt

/**
 * The committed processing pipeline. It receives samples strictly in time order (from [StreamMerger]) and runs:
 *
 *  - per gyro sample: ESKF attitude propagation, crash tumble trigger;
 *  - per accel sample: tick block accumulation, saturation check, crash impact/free-fall triggers;
 *  - per tick (20 Hz): speed prediction, lag-compensated GNSS updates, compensated attitude update (10 Hz),
 *    yaw rate, lean, accelerations, placement, motion state, corner/braking/crash state machines, and one
 *    [RideTrace] row for the post-ride analysis.
 *
 * Everything here depends only on sample times and values, so replays are deterministic.
 */
internal class RidePipeline(private val config: RideConfig) {
    val tickNs: Long = (1e9 / config.liveTickHz).roundToLong()
    private val tickS = tickNs / 1e9

    val eskf = AttitudeEskf()
    val axis = ForwardAxisEstimator(PlacementParams.of(Placement.UNKNOWN).axisForgettingS)
    val speed = SpeedFilter()
    val lag = GnssLagEstimator(config.gnssSpeedLagPriorS)
    val placementDetector = PlacementDetector(config.declaredPlacement)
    val changeDetector = PlacementChangeDetector()
    val elevation = ElevationEstimator()
    val gnss = GnssTracker(config.bootToUtcOffsetNs)
    val motion = MotionTracker()
    private val walking = WalkingDetector()
    val crash = CrashDetector(config.accelMaxRangeMps2)
    val corners = LiveCornerTracker()
    val braking = LiveBrakingTracker()
    val trace = RideTrace()
    val extremes = LiveExtremes(config.liveTickHz)
    private val history = TickHistory(((GnssLagEstimator.MAX_LAG_S + 4.0) * config.liveTickHz).toInt())
    private val initWindow = InitWindow()

    // Time base.
    var startNs: Long? = null
        private set
    var lastTickEndNs = 0L
        private set
    private var nextTickEndNs = 0L
    private var tickIndex = 0L
    var paused = false
        private set
    private var pausedAtNs = 0L
    var userPausedS = 0.0
        private set
    private var pauseBreakPending = false

    // Tick block accumulators.
    private var accSum = Vec3.ZERO
    private var accSq = Vec3.ZERO
    private var accN = 0
    private var gyroSum = Vec3.ZERO
    private var gyroN = 0
    // 0.1 s accelerometer-update block (two ticks at 20 Hz).
    private var updAccSum = Vec3.ZERO
    private var updAccSq = Vec3.ZERO
    private var updAccN = 0
    private var updYawSum = 0.0
    private var updYawN = 0
    private var updTicks = 0

    // Raw-sample bookkeeping.
    private var lastAccelNs = Long.MIN_VALUE
    private var lastGyroNs = Long.MIN_VALUE
    var accelCount = 0L
        private set
    var gyroCount = 0L
        private set
    var accelGapS = 0.0
        private set
    var gyroGapS = 0.0
        private set
    var imuSaturated = false
        private set
    private val rate = RateMonitor()
    private var lastGyroSampleNs = Long.MIN_VALUE
    private var lastGyroVec: Vec3? = null

    // GNSS-derived quantities.
    private val pendingFixes = ArrayList<PendingFix>()
    private var prevSpeedFix: GnssFix? = null
    private var prevCourseFix: GnssFix? = null
    var lastSpeedAcceptNs = Long.MIN_VALUE
        private set
    private var lastGnssFastNs = Long.MIN_VALUE
    private var seenSpeedResets = 0

    /** The bike's tyre factor (replaces the old nominal 0.15, which was above every catalog bike). */
    private val tyreK = LeanModel.tyreK(config.bike).first
    private val recentSpeeds = ArrayDeque<Double>()
    private var recentSpeedSigma = 0.5

    private fun recentSpeedsSlow(): Boolean {
        if (recentSpeeds.isEmpty()) return false
        val sorted = recentSpeeds.sorted()
        val median = sorted[sorted.size / 2]
        return median < max(0.5, 1.2 * recentSpeedSigma.coerceAtMost(0.8))
    }
    private var gnssAccel = Double.NaN
    private var gnssAccelStampNs = Long.MIN_VALUE
    private var courseRateYaw = Double.NaN
    private var lastAImu = Double.NaN
    private var accelHoldS = 0.0
    private var courseRateStampNs = Long.MIN_VALUE

    // Live signal state.
    private val yawLpf = Biquad(BiquadCoefficients.butterworthLowPass(1.5, config.liveTickHz))
    private val longLpf = Biquad(BiquadCoefficients.butterworthLowPass(3.0, config.liveTickHz))
    private var lastYawForLpf = 0.0
    private var prevALatRaw = Double.NaN
    private var bodyYawUntilNs = Long.MIN_VALUE
    var bodyYawS = 0.0
        private set
    private var bodyYawRunS = 0.0
    private val yawNoise = YawNoiseEstimator()
    private val yawSlow = OnePole(1.0)
    private var correctionLean = Double.NaN
    private val yawCorrection = OnePole(CORRECTION_LEAN_TAU_S)
    private var straightS = 0.0
    private var prevLean = Double.NaN
    private var leanRate = 0.0
    private var prevOmegaH: Vec3? = null
    private var omegaDotH = 0.0
    private val longHistory = ArrayDeque<Double>()
    private var noGyroDown: Vec3? = null
    val mountReference = MountReference()

    // Stillness.
    private var gyroMagLpf = OnePole(0.5)
    private var hMagLpf = OnePole(1.0)
    private var hSlow: Vec3? = null
    private var stillS = 0.0
    private var zeroRateOmegaSum = Vec3.ZERO
    private var zeroRateTicks = 0

    // Distances.
    var distanceMovingM = 0.0
        private set
    var distanceAllM = 0.0
        private set
    private var closedGapVarM2 = 0.0
    private var openGapSdM = 0.0

    /** Variance (m²) the GNSS gaps so far add to the moving distance. */
    fun distanceGapVarianceM2(): Double = closedGapVarM2 + sq(openGapSdM)

    // Placement bookkeeping.
    /** Every detected change or reclassification, including the phone being stowed before and taken out after riding. */
    var placementChangesDetected = 0
        private set
    private val placementChangeTimesNs = ArrayList<Long>()
    private var firstMovingNs = Long.MIN_VALUE
    private var lastMovingNs = Long.MIN_VALUE

    /**
     * Placement changes between two moving periods (v0.3.2). A change before the bike first moved (the phone being
     * pocketed or mounted after pressing start) or after it last moved (taken out at the end) affects no measurement
     * and is not a change of where the phone rode (field test 1). Live, a change counts once riding resumes after it.
     */
    val placementChanges: Int
        get() = placementChangeTimesNs.count { it > firstMovingNs && it <= lastMovingNs && firstMovingNs != Long.MIN_VALUE }
    private var lastPlacementChangeNs = Long.MIN_VALUE
    private var lastPlacement = placementDetector.placement
    val placementSeconds = mutableMapOf<Placement, Double>()

    // OBD.
    val obdLatest = LinkedHashMap<ObdSignal, Pair<Long, Double>>()
    var obdCoolantMax = Double.NaN
        private set
    var obdBatteryMin = Double.NaN
        private set
    /** Diagnostic trouble codes reported during the ride (RideProcessor.onDtcs). */
    val dtcsSeen = LinkedHashSet<String>()

    var mockSeen = false
        private set
    var lowRateTicks = 0L
        private set

    /** Latest live signals (committed time), consumed by LiveMetrics and the head predictor. */
    var signals = LiveSignals.EMPTY
        private set

    val placement: Placement get() = placementDetector.placement

    // ---------------------------------------------------------------- inputs

    fun onAccel(s: AccelSample) {
        if (!ensureStarted(s.tNs)) return
        advanceTicks(s.tNs)
        val f = s.vec()
        if (!f.isFinite()) return
        if (lastAccelNs != Long.MIN_VALUE) {
            val dt = (s.tNs - lastAccelNs) / 1e9
            if (dt > IMU_GAP_S) accelGapS += dt
        }
        lastAccelNs = s.tNs
        accelCount++
        rate.onAccel(s.tNs)
        config.accelMaxRangeMps2?.let { if (f.maxAbs() >= 0.95 * it) imuSaturated = true }
        crash.onAccel(s.tNs, f)
        accSum += f
        accSq += Vec3(f.x * f.x, f.y * f.y, f.z * f.z)
        accN++
        if (!eskf.initialised) initWindow.addAccel(s.tNs, f)
    }

    fun onGyro(s: GyroSample) {
        if (!ensureStarted(s.tNs)) return
        advanceTicks(s.tNs)
        val w = s.vec()
        if (!w.isFinite()) return
        if (lastGyroNs != Long.MIN_VALUE) {
            val dt = (s.tNs - lastGyroNs) / 1e9
            if (dt > IMU_GAP_S) {
                gyroGapS += dt
                gapPropagate(w, dt)
            } else {
                eskf.propagate(w, dt)
            }
        }
        lastGyroVec = w
        lastGyroNs = s.tNs
        lastGyroSampleNs = s.tNs
        gyroCount++
        rate.onGyro(s.tNs)
        crash.onGyro(s.tNs, w - eskf.bias)
        gyroSum += w
        gyroN++
        if (!eskf.initialised) initWindow.addGyro(s.tNs, w)
    }

    fun onGnss(fix: GnssFix) {
        if (!ensureStarted(fix.tNs)) return
        advanceTicks(fix.tNs)
        if (fix.isMock) mockSeen = true
        // The speed update is applied at once (it drives the live speed); updates that need tick history over the
        // fix interval (forward-axis regression, lag estimation, course rate) run at the next tick.
        val params = PlacementParams.of(placementDetector.placement)
        val accepted = speedUpdate(fix)
        gnss.onFix(fix, distanceAllM, motion.state == MotionState.MOVING, accepted)
        elevation.onGnss(fix.tNs / 1e9, fix.altMslM, fix.altEllM, fix.vAccM, fix.speedMps?.takeIf { it.isFinite() } ?: max(0.0, speed.v))
        pendingFixes.add(PendingFix(fix, accepted, params))
    }

    fun onBaro(s: BaroSample) {
        if (!ensureStarted(s.tNs)) return
        advanceTicks(s.tNs)
        elevation.onBaro(s.tNs / 1e9, s.pressurePa)
    }

    fun onObd(s: ObdSample) {
        if (!ensureStarted(s.tNs)) return
        advanceTicks(s.tNs)
        if (!s.value.isFinite()) return
        obdLatest[s.signal] = Pair(s.tNs, s.value)
        if (s.signal == ObdSignal.COOLANT_TEMP && !(s.value <= obdCoolantMax)) obdCoolantMax = s.value
        if (s.signal == ObdSignal.CONTROL_MODULE_VOLTAGE && !(s.value >= obdBatteryMin)) obdBatteryMin = s.value
    }

    /** Advance the committed clock to [tNs] (used for pause and finish). */
    fun advanceTo(tNs: Long) {
        if (startNs == null || paused) return
        advanceTicks(tNs)
    }

    private var accelUnreliable = false
    private var gyroUnreliable = false

    /** OS accuracy of the accelerometer or gyroscope; UNRELIABLE flags ticks [TickFlags.IMU_UNRELIABLE]. */
    fun onImuAccuracy(sensor: SensorKind, accuracy: SensorAccuracy) {
        val unreliable = accuracy == SensorAccuracy.UNRELIABLE
        when (sensor) {
            SensorKind.ACCEL -> accelUnreliable = unreliable
            SensorKind.GYRO -> gyroUnreliable = unreliable
            else -> Unit
        }
    }

    fun pause(tNs: Long) {
        if (paused || startNs == null) return
        advanceTicks(tNs)
        paused = true
        pausedAtNs = tNs
        gnss.onPause(tNs)
        rate.breakSpans()
    }

    fun resume(tNs: Long) {
        if (!paused) return
        paused = false
        userPausedS += (tNs - pausedAtNs) / 1e9
        gnss.onResume(tNs)
        restartTimeline(tNs)
    }

    /**
     * Restart the tick clock at [tNs] after a break in the recording (a user pause, or a clock jump too large to
     * bridge): signal chains and buffers are reset and the next tick is flagged [TickFlags.PAUSED_BEFORE].
     */
    private fun restartTimeline(tNs: Long) {
        lastTickEndNs = tNs
        nextTickEndNs = tNs + tickNs
        clearBlocks()
        lastGyroNs = Long.MIN_VALUE
        lastGyroVec = null
        lastAccelNs = Long.MIN_VALUE
        history.clear()
        pendingFixes.clear()
        prevSpeedFix = null
        prevCourseFix = null
        eskf.inflateTilt(0.1, 0.005)
        speed.inflateSpeedVariance(4.0)
        rate.breakSpans()
        pauseBreakPending = true
    }

    fun finish(endNs: Long) {
        if (startNs == null) return
        // A ride stopped while paused: the open pause counts as paused time, so endedAt − startedAt still equals
        // elapsed + userPaused.
        if (paused) userPausedS += ((endNs - pausedAtNs) / 1e9).coerceAtLeast(0.0) else advanceTicks(endNs)
        gnss.finish(endNs, motion.state == MotionState.MOVING)
    }

    // ---------------------------------------------------------------- tick machinery

    private fun ensureStarted(tNs: Long): Boolean {
        if (paused) return false
        if (startNs == null) {
            startNs = tNs
            lastTickEndNs = tNs
            nextTickEndNs = tNs + tickNs
        }
        return true
    }

    private fun advanceTicks(tNs: Long) {
        // More than an hour without a single sample is not a gap to bridge tick by tick (it would mean ≥ 72 000
        // empty ticks, or ~10¹⁰ after a clock mix-up): the recording restarts there instead.
        if (tNs - lastTickEndNs > MAX_TICK_JUMP_NS) {
            restartTimeline(tNs)
            return
        }
        while (nextTickEndNs <= tNs) {
            runTick(nextTickEndNs)
            lastTickEndNs = nextTickEndNs
            nextTickEndNs += tickNs
        }
    }

    private fun clearBlocks() {
        accSum = Vec3.ZERO; accSq = Vec3.ZERO; accN = 0
        gyroSum = Vec3.ZERO; gyroN = 0
        updAccSum = Vec3.ZERO; updAccSq = Vec3.ZERO; updAccN = 0; updYawSum = 0.0; updYawN = 0; updTicks = 0
    }

    private fun runTick(endNs: Long) {
        val dt = (endNs - lastTickEndNs) / 1e9
        if (dt <= 0) return
        tickIndex++
        var flags = 0
        if (pauseBreakPending) {
            flags = flags or TickFlags.PAUSED_BEFORE
            pauseBreakPending = false
        }

        // 1. Block means.
        val fMean = if (accN > 0) accSum / accN.toDouble() else null
        val withinVar = if (accN > 1 && fMean != null) {
            val m2 = accSq / accN.toDouble()
            (m2.x - fMean.x * fMean.x) + (m2.y - fMean.y * fMean.y) + (m2.z - fMean.z * fMean.z)
        } else {
            0.0
        }.coerceAtLeast(0.0)
        val wMean = if (gyroN > 0) gyroSum / gyroN.toDouble() else null
        val gyroRecent = lastGyroSampleNs != Long.MIN_VALUE && endNs - lastGyroSampleNs < NO_GYRO_AFTER_NS
        if (fMean != null && wMean != null) flags = flags or TickFlags.IMU_OK
        rate.onTick(endNs)
        val lowRate = rate.lowRate()
        if (lowRate) {
            flags = flags or TickFlags.LOW_IMU_RATE
            lowRateTicks++
        }
        if (accelUnreliable || gyroUnreliable) flags = flags or TickFlags.IMU_UNRELIABLE

        // 2. Attitude initialisation (quasi-static window preferred).
        if (!eskf.initialised) initWindow.tryInitialise(endNs, eskf)

        // 3. Basic signals.
        val down: Vec3? = when {
            eskf.initialised && gyroRecent -> eskf.down()
            fMean != null -> noGyroDown(fMean, dt)
            else -> null
        }
        val omega = if (wMean != null && eskf.initialised) wMean - eskf.bias else wMean
        // Rotation rate about the gravity vertical (what the ESKF course-rate model uses).
        val yawVertical: Double = if (omega != null && down != null && gyroRecent) omega dot down else Double.NaN
        val h = if (fMean != null && down != null) fMean.rejectFrom(down) else null
        val omegaH = if (omega != null && down != null) omega.rejectFrom(down) else null
        if (omegaH != null) {
            prevOmegaH?.let { omegaDotH = (omegaH - it).norm() / dt }
            prevOmegaH = omegaH
        }
        val params = PlacementParams.of(placementDetector.placement)
        axis.setForgettingTau(params.axisForgettingS)

        // 4. Speed filter mode and prediction.
        val xHat = if (axis.isValid && down != null) axis.estimate!!.rejectFrom(down).normalized() else null
        val yawRaw = bikeYawRate(yawVertical, omega, down, xHat, correctionLean)
        // A tick without accelerometer samples (delivery gap) holds the last forward acceleration for up to
        // MAX_ACCEL_HOLD_S with inflated noise, instead of dropping the speed filter to GNSS-only (which would
        // reset its bias state).
        val held = h == null && xHat != null && !lastAImu.isNaN() && accelHoldS + dt <= MAX_ACCEL_HOLD_S
        accelHoldS = if (held) accelHoldS + dt else 0.0
        val aImu = when {
            xHat != null && h != null -> h dot xHat
            held -> lastAImu
            else -> Double.NaN
        }
        val axisValid = !aImu.isNaN()
        val desired = if (axisValid) SpeedFilter.Mode.IMU_AIDED else SpeedFilter.Mode.GNSS_ONLY
        if (speed.mode != desired) {
            speed.switchMode(desired, if (desired == SpeedFilter.Mode.GNSS_ONLY && !gnssAccel.isNaN()) gnssAccel else 0.0)
            flags = flags or TickFlags.MODE_RESET
        }
        val axisSd = if (axisValid) axis.angleSdRad else Double.NaN
        val prevV = signals.speedMps.takeIf { it.isFinite() } ?: 0.0
        val misalignPsd = if (axisValid) axisSd * abs(prevV * (if (yawRaw.isNaN()) 0.0 else yawRaw)) else 0.0
        val psd = sqrt(params.speedAccelPsd * params.speedAccelPsd + misalignPsd * misalignPsd) *
            if (held) HELD_ACCEL_NOISE_FACTOR else 1.0
        speed.predict(dt, if (aImu.isNaN()) 0.0 else aImu, psd)
        lastAImu = aImu
        if (speed.mode == SpeedFilter.Mode.IMU_AIDED) flags = flags or TickFlags.MODE_IMU
        if (speed.initialised) flags = flags or TickFlags.SPEED_VALID
        if (speed.resetCount != seenSpeedResets) {
            // The speed filter restarted (its start was wrong): a maximum set since then is not real (audit H2).
            seenSpeedResets = speed.resetCount
            extremes.speed.reset()
        }

        // 5. Tick history (needed by the GNSS updates below).
        val vNow = max(0.0, speed.v)
        history.add(
            TickRecord(
                tStart = lastTickEndNs, tEnd = endNs,
                accelDv = if (aImu.isNaN()) Double.NaN else aImu * dt,
                yawDelta = if (yawVertical.isNaN()) Double.NaN else yawVertical * dt,
                down = down, omega = omega, h = h,
                latDown = if (!yawRaw.isNaN() && down != null) down * (vNow * yawRaw) else null,
            ),
        )

        // 6. GNSS fixes that arrived during this tick.
        if (pendingFixes.isNotEmpty()) {
            for (p in pendingFixes) afterFix(p)
            pendingFixes.clear()
        }

        // 7. Compensated accelerometer update of the attitude filter at 10 Hz.
        if (fMean != null) {
            updAccSum += accSum
            updAccSq += accSq
            updAccN += accN
        }
        if (!yawRaw.isNaN()) {
            updYawSum += yawRaw
            updYawN++
        }
        updTicks++
        if (updTicks >= UPDATE_TICKS) {
            attitudeUpdate(params, xHat, down)
            updAccSum = Vec3.ZERO; updAccSq = Vec3.ZERO; updAccN = 0; updYawSum = 0.0; updYawN = 0; updTicks = 0
        }

        // 8. Stillness, ZUPT and zero-rate updates.
        val gnssRecentlyMoving = lastGnssFastNs != Long.MIN_VALUE && endNs - lastGnssFastNs < 3_000_000_000L
        if (omega != null) gyroMagLpf.update(omega.norm(), dt)
        if (h != null) {
            hMagLpf.update(h.norm(), dt)
            val a = (dt / H_SLOW_TAU_S).coerceAtMost(1.0)
            hSlow = hSlow?.let { it + (h - it) * a } ?: h
        }
        // Standing still needs positive evidence (audit H1): the IMU cannot tell a constant speed from rest, so a calm IMU
        // on a rigid mount (or an EV) inside a GNSS gap is not a stop. Either a fresh fix says slow, or there is no fresh
        // fix and the speed filter has itself come down near zero (a deceleration it integrated), or was never started.
        val lastFix = gnss.lastFix
        // A receiver reports |v + noise|, so at rest single fixes scatter up to ≈ 2σ (audit H5). The median of the last
        // three speeds below max(0.5, 1.2σ) (σ capped at 0.8, so a 1.2 m/s crawl never qualifies) is the slow evidence.
        val gnssSlowFresh = lastFix != null && endNs - lastFix.tNs < 1_500_000_000L && recentSpeedsSlow()
        val gnssAbsent = lastSpeedAcceptNs == Long.MIN_VALUE || endNs - lastSpeedAcceptNs > 1_500_000_000L
        val stillEvidence = gnssSlowFresh || (gnssAbsent && (!speed.initialised || speed.v < 1.0))
        val stillNow = omega != null && gyroMagLpf.value < 0.05 && hMagLpf.value < 0.3 && !gnssRecentlyMoving && stillEvidence
        stillS = if (stillNow) stillS + dt else 0.0
        val still = stillS >= 2.0
        if (still) flags = flags or TickFlags.STILL
        if (still && tickIndex % ZUPT_EVERY_TICKS == 0L) speed.zeroVelocityUpdate(0.05)
        if (still && gyroMagLpf.value < 0.03 && wMean != null) {
            zeroRateOmegaSum += wMean
            zeroRateTicks++
            if (zeroRateTicks >= ZUPT_EVERY_TICKS) {
                eskf.zeroRateUpdate(zeroRateOmegaSum / zeroRateTicks.toDouble(), 0.005)
                zeroRateOmegaSum = Vec3.ZERO
                zeroRateTicks = 0
            }
        } else {
            zeroRateOmegaSum = Vec3.ZERO
            zeroRateTicks = 0
        }

        // 9. Live signals: yaw (with body-motion suppression), lateral/longitudinal acceleration, lean.
        val v = if (speed.initialised) max(0.0, speed.v) else Double.NaN
        val vForYaw = if (v.isNaN()) 0.0 else v
        var yawInput = yawRaw
        if (yawRaw.isNaN() && !courseRateYaw.isNaN() && endNs - courseRateStampNs < 3_000_000_000L) {
            yawInput = courseRateYaw // no gyro: degrade to the GNSS course rate
        }
        if (!yawInput.isNaN()) {
            val aLatRaw = vForYaw * yawInput
            if (!prevALatRaw.isNaN() && vForYaw > 3.0 && abs(aLatRaw - prevALatRaw) / dt > BODY_YAW_SLEW) {
                bodyYawUntilNs = endNs + BODY_YAW_HOLD_NS
            }
            prevALatRaw = aLatRaw
        }
        // A head check lasts < 1 s. Implausible slews that keep re-triggering (a swinging bag) are body motion that
        // cannot be removed by holding the last value: after MAX_BODY_YAW_HOLD_S the yaw is accepted again (the
        // flag stays set so lean confidence remains LOW).
        val bodyYaw = endNs <= bodyYawUntilNs
        bodyYawRunS = if (bodyYaw) bodyYawRunS + dt else 0.0
        val holdYaw = bodyYaw && bodyYawRunS <= MAX_BODY_YAW_HOLD_S
        if (bodyYaw) {
            flags = flags or TickFlags.BODY_YAW
            bodyYawS += dt
        }
        if (!yawInput.isNaN() && !holdYaw) lastYawForLpf = yawInput
        val yawRate = if (yawInput.isNaN()) Double.NaN else yawLpf.filter(lastYawForLpf)
        // The filter's own sd does not know how wrong the assumed GNSS lag may be: an error δτ biases the speed by
        // ≈ a·δτ while accelerating (fully in GNSS-only mode, partly when the IMU carries the prediction).
        val accelNow = abs(speed.acceleration(if (aImu.isNaN()) 0.0 else aImu))
        val lagShare = if (speed.mode == SpeedFilter.Mode.IMU_AIDED) 0.5 else 1.0
        val vSd = sqrt(sq(speed.speedSd) + sq(lagShare * lag.uncertaintyS * accelNow))
        val straightish = !yawRate.isNaN() && abs(yawRate) < 0.08
        // A straight road for statistics: the yaw rate averaged over ~1 s is small (body sway averages out) and has
        // been for STRAIGHT_HOLD_S, so only the first ≈ 0.3 s of a turn-in can slip in.
        if (!yawRate.isNaN()) yawSlow.update(yawRate, dt)
        // Lean used by the next tick's pitch-sway correction (see bikeYawRate): from the yaw rate smoothed over
        // ≈ 0.3 s, so body sway (≥ 0.6 Hz) cannot feed back into the yaw rate through its own lean estimate while
        // roll-in is still followed.
        if (!yawRate.isNaN()) yawCorrection.update(yawRate, dt)
        correctionLean = if (yawRate.isNaN() || v.isNaN() || v < LeanModel.MIN_SPEED_MPS) Double.NaN else {
            atan(v * yawCorrection.value / G0).coerceIn(-MAX_CORRECTION_LEAN_RAD, MAX_CORRECTION_LEAN_RAD)
        }
        val straightNow = !yawRate.isNaN() && abs(yawSlow.value) < STRAIGHT_YAW_SLOW
        straightS = if (straightNow) straightS + dt else 0.0
        val straightRoad = straightS >= STRAIGHT_HOLD_S
        // Yaw noise is sampled away from corners (a strict straight is rare for a swinging bag); the 3 s mean inside
        // the estimator follows gentle road curvature.
        val calmYaw = !yawRate.isNaN() && abs(yawSlow.value) < YAW_NOISE_MAX_SLOW
        if (!yawRate.isNaN() && !v.isNaN() && v >= 5.0) yawNoise.onTick(dt, yawRate, calmYaw && !holdYaw)
        // The accelerometer bias (≈ 0.1 m/s² after OS calibration) is indistinguishable from tilt: ≈ 0.6° floor.
        val tiltSd = if (eskf.initialised) sqrt(sq(eskf.horizontalTiltSd()) + sq(ACCEL_BIAS_TILT_RAD)) else 0.2
        val yawSd = sqrt(
            sq(if (eskf.initialised) eskf.verticalBiasSd() else 0.02) + sq(yawNoise.sigma(params.bodyYawRate)) +
                sq(tiltSd * (omegaH?.norm() ?: 0.0)) + if (yawRaw.isNaN()) sq(0.05) else 0.0,
        )
        val aLat = if (yawRate.isNaN() || v.isNaN()) Double.NaN else v * yawRate
        val aLatSd = if (aLat.isNaN()) Double.NaN else LeanModel.latAccelSd(v, yawRate, vSd, yawSd)
        var leanKin = Double.NaN
        var leanKinSd = Double.NaN
        if (!aLat.isNaN() && v >= LeanModel.MIN_SPEED_MPS) {
            leanKin = atan(aLat / G0)
            if (!prevLean.isNaN()) leanRate = 0.7 * leanRate + 0.3 * (leanKin - prevLean) / dt
            prevLean = leanKin
            leanKinSd = LeanModel.leanSd(v, yawRate, vSd, yawSd, leanRate)
        } else {
            prevLean = Double.NaN
            leanRate = 0.0
        }
        val longAccelRaw = if (speed.initialised) speed.acceleration(if (aImu.isNaN()) 0.0 else aImu) else Double.NaN
        val longAccel = if (longAccelRaw.isNaN()) Double.NaN else longLpf.filter(longAccelRaw)
        val longSd = if (speed.mode == SpeedFilter.Mode.IMU_AIDED) {
            sqrt(sq(speed.secondSd) + sq(axisSd * (if (aLat.isNaN()) 0.0 else aLat)) + sq(params.longAccelNoise))
        } else {
            speed.secondSd
        }
        longHistory.addLast(longAccel)
        while (longHistory.size > JERK_TICKS + 1) longHistory.removeFirst()
        val jerk = if (longHistory.size == JERK_TICKS + 1 && !longAccel.isNaN() && !longHistory.first().isNaN()) {
            (longAccel - longHistory.first()) / (JERK_TICKS * dt)
        } else {
            Double.NaN
        }

        // 10. Mount reference and attitude lean (MOUNTED only).
        val placementNow = placementDetector.placement
        val steadyStraight = straightish && abs(aLat.takeIf { it.isFinite() } ?: 0.0) < 0.3 &&
            abs(longAccel.takeIf { it.isFinite() } ?: 0.0) < 0.3 && !v.isNaN() && v >= 5.0
        if (down != null && steadyStraight && eskf.initialised) mountReference.add(down, dt)
        var leanAtt = Double.NaN
        var leanAttSd = Double.NaN
        if (placementNow == Placement.MOUNTED && xHat != null && down != null && mountReference.ready && eskf.initialised) {
            val z0 = mountReference.down!!
            val xv = xHat.rejectFrom(z0).normalized()
            val y0 = z0 cross xv
            leanAtt = atan2(down dot y0, down dot z0)
            leanAttSd = sqrt(sq(eskf.tiltSdAbout(xv)) + sq(mountReference.sdRad) + sq(MOUNT_MODEL_SD))
        }

        // 11. Motion state, distance, time.
        walking.onTick(dt, fMean?.norm(), if (v.isNaN()) 0.0 else v)
        motion.onTick(dt, if (v.isNaN()) 0.0 else v, walking.walking, stopSpeed = MotionTracker.stopSpeedFor(recentSpeedSigma))
        val moving = motion.state == MotionState.MOVING
        if (moving) flags = flags or TickFlags.MOVING
        if (!v.isNaN()) {
            distanceAllM += v * dt
            if (moving) distanceMovingM += v * dt
        }
        if (lastSpeedAcceptNs != Long.MIN_VALUE && endNs - lastSpeedAcceptNs <= 1_500_000_000L) flags = flags or TickFlags.GNSS_FRESH
        if (axisValid) flags = flags or TickFlags.AXIS_VALID
        val gnssGap = gnss.activeFixAgeNs(endNs)?.let { it > 3_000_000_000L } ?: true
        if (gnssGap) flags = flags or TickFlags.GNSS_GAP
        // Distance dead-reckoned across a GNSS gap: its errors are correlated within the gap, so the gap adds
        // (∑ σ_v·dt)² to the distance variance — the same rule as the post-ride analysis.
        if (gnssGap) {
            if (moving && !v.isNaN()) openGapSdM += vSd * dt
        } else if (openGapSdM > 0) {
            closedGapVarM2 += sq(openGapSdM)
            openGapSdM = 0.0
        }
        if (mockSeen) flags = flags or TickFlags.MOCK

        // 12. Placement classification and step changes.
        if (moving && !v.isNaN() && v >= 5.0 && fMean != null && omegaH != null && down != null) {
            val rollKinRate = if (xHat != null) leanRate else 0.0
            val residual = if (xHat != null) omegaH - xHat * rollKinRate else omegaH
            placementDetector.onRidingTick(dt, withinVar, residual, down, straightRoad)
        }
        // Reference states are steady straight riding only (v0.3.2). Stops were references too, but a phone in a
        // trouser pocket tilts with the leg when the rider puts a foot down: field test 1 had a 26° difference between
        // riding and a traffic stop, a false placement change. A phone moved during a stop is still found at the first
        // steady straight afterwards, and by the rotation criterion while it is moved.
        val upright = down != null && steadyStraight
        var placementChanged = down != null && changeDetector.onTick(dt, down, upright)
        // Tilt-changing rotation relative to the bike (see PlacementChangeDetector). The roll term needs the forward
        // axis; without it (e.g. the regression has just noticed the move) the upright gating alone cancels the roll.
        if (!placementChanged && omegaH != null) {
            val bikeUpright = leanKin.isNaN() || abs(leanKin) < UPRIGHT_LEAN_RAD
            val residual = if (xHat != null) omegaH - xHat * leanRate else omegaH
            placementChanged = changeDetector.onRotation(dt, residual, bikeUpright)
        }
        if (moving) {
            if (firstMovingNs == Long.MIN_VALUE) firstMovingNs = endNs
            lastMovingNs = endNs
        }
        if (placementChanged) onPlacementStepChange(endNs)
        if (placementDetector.placement != lastPlacement) {
            if (lastPlacement != Placement.UNKNOWN) recordPlacementChange(endNs)
            lastPlacement = placementDetector.placement
            lastPlacementChangeNs = endNs
        }
        placementSeconds[placementNow] = (placementSeconds[placementNow] ?: 0.0) + if (moving) dt else 0.0
        val unsettled = placementNow == Placement.UNKNOWN ||
            lastPlacementChangeNs != Long.MIN_VALUE && endNs - lastPlacementChangeNs < 60_000_000_000L
        if (unsettled) flags = flags or TickFlags.PLACEMENT_UNSETTLED

        // 13. Live state machines and extremes.
        val gnssFresh = flags and TickFlags.GNSS_FRESH != 0
        corners.onTick(dt, if (v.isNaN()) 0.0 else v, if (yawRate.isNaN()) 0.0 else yawRate, if (aLat.isNaN()) 0.0 else aLat)
        braking.onTick(dt, longAccel.takeIf { it.isFinite() })
        val attitudeLean = placementNow == Placement.MOUNTED && !leanAtt.isNaN()
        val leanForMax = if (attitudeLean) leanAtt else leanKin
        val leanSdForMax = if (attitudeLean) leanAttSd else leanKinSd
        val imuCap = TickFlags.cap(flags)
        var leanCap = if (attitudeLean && config.mountIsHandlebar && !v.isNaN() && v < 8.0) imuCap.cap(Confidence.MEDIUM) else imuCap
        if (placementDetector.placement == Placement.BAG) {
            // audit H6: also the maxima set before the bag was detected (the phone was already in it)
            leanCap = leanCap.cap(Confidence.LOW)
            extremes.leanLeft.capConfidence(Confidence.LOW)
            extremes.leanRight.capConfidence(Confidence.LOW)
        }
        extremes.onTick(
            speed = v, speedSd = vSd, speedEligible = gnssFresh && vSd <= 1.0 && !mockSeen,
            lean = leanForMax, leanSd = leanSdForMax,
            leanEligible = !v.isNaN() && v >= LeanModel.LOW_CONFIDENCE_SPEED_MPS && !leanForMax.isNaN() &&
                leanSdForMax <= 0.087 && !bodyYaw,
            longAccel = longAccel, longSd = longSd, latAccel = aLat, latSd = aLatSd,
            accelEligible = moving && !v.isNaN(),
            speedCap = TickFlags.cap(flags, imu = false), leanCap = leanCap, imuCap = imuCap,
        )

        // 14. Crash state machine (speed: fresh GNSS Doppler when available).
        val fixAge = gnss.fixAgeS(endNs)
        val crashSpeed = gnss.lastFix?.speedMps?.takeIf { fixAge != null && fixAge < 2.0 } ?: (if (v.isNaN()) 0.0 else v)
        val ridingMotion = (gnss.lastFix?.speedMps ?: 0.0) > 2.0 && fixAge != null && fixAge < 2.0
        val rotationQuiet = !gyroMagLpf.value.isNaN() && gyroMagLpf.value < CRASH_QUIET_RATE
        crash.onTick(endNs, crashSpeed, still, rotationQuiet, ridingMotion, down, mockSeen)

        // 15. Trace row.
        trace.tNs.add(endNs)
        trace.dtS.add(dt)
        trace.flags.add(flags)
        trace.placement.add(placementNow.ordinal)
        trace.aImu.add(aImu)
        trace.yawRaw.add(yawInput)
        trace.yawSd.add(yawSd)
        trace.leanAtt.add(leanAtt)
        trace.leanAttSd.add(leanAttSd)
        trace.axisSd.add(axisSd)
        trace.hX.add(h?.x ?: Double.NaN); trace.hY.add(h?.y ?: Double.NaN); trace.hZ.add(h?.z ?: Double.NaN)
        trace.downX.add(down?.x ?: Double.NaN); trace.downY.add(down?.y ?: Double.NaN); trace.downZ.add(down?.z ?: Double.NaN)
        trace.tiltSd.add(if (eskf.initialised) tiltSd else Double.NaN)
        trace.omegaHorizontal.add(omegaH?.norm() ?: Double.NaN)

        signals = LiveSignals(
            tNs = endNs, speedMps = v, speedSd = vSd, yawRate = yawRate, yawSd = yawSd, latAccel = aLat,
            latAccelSd = aLatSd, leanKin = leanKin, leanKinSd = leanKinSd, leanAtt = leanAtt, leanAttSd = leanAttSd,
            longAccel = longAccel, longAccelSd = longSd, jerk = jerk, flags = flags, axis = xHat,
            leanRate = leanRate,
        )
        clearTickBlock()
    }

    private fun clearTickBlock() {
        accSum = Vec3.ZERO; accSq = Vec3.ZERO; accN = 0
        gyroSum = Vec3.ZERO; gyroN = 0
    }

    /**
     * Bike yaw rate about the vertical, ψ̇ = ω·d̂ − tan φ·(ω·ŷ_h), with ŷ_h = d̂ × x̂ (horizontal right).
     *
     * In a coordinated turn the angular velocity is ψ̇·d̂, so this is exact for any φ. Roll rate (about x̂) does not
     * enter. Its purpose is the rider's body: a pitch sway of a thigh or torso about the bike's lateral axis
     * y_b = cos φ·ŷ_h + sin φ·d̂ would leak sin φ·ω_s into the plain vertical projection ω·d̂ when leaned, and is
     * cancelled exactly here when φ is the chassis lean (equivalently, ψ̇ = ω·z_b / cos φ with z_b the bike's own
     * vertical axis). φ is the effective lean from the yaw rate smoothed over ≈ 0.3 s (so the rider's sway cannot feed
     * back through a noisy lean) raised by a nominal tyre-width factor (k = 0.15). Without a valid forward axis the plain
     * vertical projection is used.
     */
    private fun bikeYawRate(yawVertical: Double, omega: Vec3?, down: Vec3?, xHat: Vec3?, leanEff: Double): Double {
        if (yawVertical.isNaN() || omega == null || down == null || xHat == null || leanEff.isNaN()) return yawVertical
        val phi = LeanModel.chassisFromEffective(leanEff, tyreK)
        if (abs(phi) > MAX_AXIS_YAW_LEAN) return yawVertical
        val right = down cross xHat
        return yawVertical - kotlin.math.tan(phi) * (omega dot right)
    }

    /**
     * Bridge an IMU delivery gap. The rotation during the gap was not measured: it is integrated with the mean of
     * the rates on either side (linear interpolation), and the tilt covariance grows by the rotation that could have
     * been missed — the rate change across the gap plus unmeasured body/vehicle motion (σ_gap·Δt).
     * Gaps over [MAX_GAP_BRIDGE_S] are not integrated at all; the tilt is then re-learnt from the accelerometer.
     */
    private fun gapPropagate(w: Vec3, dt: Double) {
        val prev = lastGyroVec ?: w
        if (dt <= MAX_GAP_BRIDGE_S) eskf.propagate((prev + w) * 0.5, dt)
        val rateSd = if (placementDetector.placement == Placement.MOUNTED) GAP_RATE_SD_MOUNTED else GAP_RATE_SD_BODY
        val missed = minOf(0.5, dt * (rateSd + 0.5 * (w - prev).norm()))
        eskf.addTiltVariance(missed * missed)
        if (dt > MAX_GAP_BRIDGE_S) eskf.inflateTilt(minOf(0.05 + 0.02 * dt, 0.5), 0.005)
    }

    private fun noGyroDown(f: Vec3, dt: Double): Vec3 {
        val n = f.norm()
        val dir = if (n > 1e-3) -f / n else Vec3.Z
        val prev = noGyroDown
        noGyroDown = if (prev == null) dir else (prev * (1 - dt / 2.0) + dir * (dt / 2.0)).normalized()
        return noGyroDown!!
    }

    // ---------------------------------------------------------------- GNSS

    /**
     * Lag-compensated Doppler speed update. The filter state is at the last tick T; the speed is valid at
     * t_v = fix − τ. With delay d = T − t_v the model is z + ∫_{t_v}^{T} a_imu dt = v(T) + b·d (IMU mode). When the
     * fix is slightly ahead of T (d < 0, at most one tick) the integral is extrapolated with the latest a_imu.
     */
    private fun speedUpdate(fix: GnssFix): Boolean {
        val gnssSpeed = fix.speedMps?.takeIf { it.isFinite() && it >= 0 } ?: return false
        val lagNs = (lag.lagS * 1e9).roundToLong()
        val validNs = fix.tNs - lagNs
        val filterNs = lastTickEndNs
        val delayS = (filterNs - validNs) / 1e9
        val aNow = lastAImu.takeIf { it.isFinite() } ?: 0.0
        val dv = if (delayS >= 0) history.accelIntegral(validNs, filterNs) ?: aNow * delayS else aNow * delayS
        val sigma = fix.speedAccMps?.takeIf { it.isFinite() && it > 0 }?.coerceAtLeast(0.1) ?: 0.5
        recentSpeeds.addLast(gnssSpeed)
        while (recentSpeeds.size > 3) recentSpeeds.removeFirst()
        recentSpeedSigma = sigma
        val accepted = speed.gnssUpdate(gnssSpeed, sigma * sigma, delayS, dv)
        if (accepted) {
            lastSpeedAcceptNs = fix.tNs
            // Only a speed clearly above the receiver's own noise is evidence of riding (audit H5).
            if (gnssSpeed > max(1.0, FAST_SIGMAS * sigma)) lastGnssFastNs = fix.tNs
        }
        return accepted
    }

    private class PendingFix(val fix: GnssFix, val speedAccepted: Boolean, val params: PlacementParams)

    private fun afterFix(p: PendingFix) {
        val fix = p.fix
        val lagNs = (lag.lagS * 1e9).roundToLong()
        if (p.speedAccepted) {
            prevSpeedFix?.let { prev -> speedPair(prev, fix, fix.speedMps!!, fix.speedAccMps?.coerceAtLeast(0.1) ?: 0.5, lagNs, p.params) }
            prevSpeedFix = fix
        }
        courseRate(fix, lagNs, p.params)
    }

    /** Uses two consecutive accepted Doppler speeds: GNSS acceleration, forward-axis regression, lag estimation. */
    private fun speedPair(prev: GnssFix, fix: GnssFix, v1: Double, sigma: Double, lagNs: Long, params: PlacementParams) {
        val v0 = prev.speedMps ?: return
        val dtS = (fix.tNs - prev.tNs) / 1e9
        if (dtS < 0.5 || dtS > 1.6) return
        val a = (v1 - v0) / dtS
        gnssAccel = a
        gnssAccelStampNs = (prev.tNs + fix.tNs) / 2 - lagNs
        val from = prev.tNs - lagNs
        val to = fix.tNs - lagNs
        if (minOf(v0, v1) >= 3.0) {
            val meanH = history.mean(from, to) { it.h }
            val meanLat = history.mean(from, to) { it.latDown }
            val meanDown = history.mean(from, to) { it.down }
            if (meanH != null && meanLat != null && meanDown != null) {
                val sigmaA = sqrt(sq(params.unmodelledAccel) + 2 * sq(sigma / dtS))
                axis.addInterval(meanH, a, meanLat, meanDown, dtS, sigmaA)
            }
        }
        if (axis.isValid) {
            lag.addInterval(v1 - v0, dtS) { d ->
                val shift = (d * 1e9).roundToLong()
                history.accelIntegral(prev.tNs - shift, fix.tNs - shift)
            }
        }
    }

    /** GNSS course-rate update of the attitude filter's vertical gyro bias (research §2.2). */
    private fun courseRate(fix: GnssFix, lagNs: Long, params: PlacementParams) {
        val c1 = fix.courseRad
        val s1 = fix.speedMps
        val prev = prevCourseFix
        if (c1 == null || s1 == null || !c1.isFinite() || s1 < COURSE_MIN_SPEED) {
            prevCourseFix = null
            return
        }
        prevCourseFix = fix
        if (prev == null) return
        val c0 = prev.courseRad ?: return
        val dtS = (fix.tNs - prev.tNs) / 1e9
        if (dtS < 0.5 || dtS > 1.6) return
        val measured = wrapPi(c1 - c0) / dtS
        courseRateYaw = measured
        courseRateStampNs = fix.tNs
        val from = prev.tNs - lagNs
        val to = fix.tNs - lagNs
        val yawInt = history.yawIntegral(from, to) ?: return
        val meanOmega = history.mean(from, to) { it.omega } ?: return
        val meanDown = history.mean(from, to) { it.down } ?: return
        val sigmaCourse = fix.courseAccRad?.takeIf { it.isFinite() && it > 0 }
            ?: atan((fix.speedAccMps ?: 0.5) / s1)
        val variance = 2 * sq(sigmaCourse) / (dtS * dtS) + sq(params.bodyYawRate)
        eskf.yawRateUpdate(measured, yawInt / dtS, meanOmega, meanDown.normalized(), variance)
    }

    // ---------------------------------------------------------------- attitude update

    private fun attitudeUpdate(params: PlacementParams, xHat: Vec3?, down: Vec3?) {
        if (!eskf.initialised || updAccN == 0 || down == null) return
        val f = updAccSum / updAccN.toDouble()
        val m2 = updAccSq / updAccN.toDouble()
        val vibVar = ((m2.x - f.x * f.x) + (m2.y - f.y * f.y) + (m2.z - f.z * f.z)).coerceAtLeast(0.0) / 3.0
        // Vibration is periodic, not white: the block mean averages it less than 1/N would suggest.
        val sigmaVib2 = VIB_FACTOR * vibVar / updAccN
        val iso = sq(params.unmodelledAccel) + sigmaVib2 + sq(ACCEL_WHITE)
        val v = max(0.0, speed.v)
        val yaw = if (updYawN > 0) updYawSum / updYawN else Double.NaN
        val gnssAccelFresh = !gnssAccel.isNaN() && lastTickEndNs - gnssAccelStampNs < 2_500_000_000L
        if (xHat == null) {
            // Bootstrap: accept only straight, steady motion where the vehicle acceleration is ≈ 0.
            // GNSS acceleration is a 1 s difference of lagged Doppler speeds, so it reports a pull-away 1–2 s late,
            // and |f| ≈ g₀ even at 2 m/s². A real acceleration shows at once as a *change* of the horizontal specific
            // force h, whereas a tilt error is a constant offset of h (which is exactly what these updates must be
            // free to correct), so h must stay close to its slow mean. Without a fresh GNSS acceleration only a
            // standstill is accepted.
            val fix = gnss.lastFix
            val gnssSlow = fix?.speedMps?.let { it < 0.5 } == true && lastTickEndNs - fix.tNs < 1_500_000_000L
            val hBlock = f.rejectFrom(down)
            val calmH = hSlow?.let { (hBlock - it).norm() < BOOTSTRAP_MAX_H_CHANGE } ?: false
            val stationary = (stillS >= 1.0 || gnssSlow) && max(0.0, speed.v) < 0.5
            val steady = calmH && !yaw.isNaN() && abs(yaw) < 0.05 && abs(f.norm() - G0) < 0.5 &&
                (if (gnssAccelFresh) abs(gnssAccel) < 0.3 else stationary)
            if (!steady) return
            val r = Mat3.IDENTITY.toMatrix() * iso
            val rz = Mat3.outer(down, down).toMatrix() * sq(VERTICAL_SIGMA)
            eskf.accelUpdate(f, toMat3(r + rz))
            return
        }
        val yHat = down cross xHat
        val aLongComp = if (gnssAccelFresh) gnssAccel else 0.0
        val jerkLag = abs(signals.jerk.takeIf { it.isFinite() } ?: 0.0) * (lag.lagS + 0.75)
        val sigmaX2 = if (gnssAccelFresh) sq(0.15) + sq(jerkLag) + sq(0.3) else sq(2.0)
        // Centripetal acceleration at the phone, which rides h·sin φ inside the contact line's radius.
        val phi = if (prevLean.isNaN()) 0.0 else LeanModel.chassisFromEffective(prevLean, tyreK)
        val aLatComp = if (yaw.isNaN()) 0.0 else v * yaw - yaw * yaw * params.phoneHeightM * kotlin.math.sin(phi)
        val yawSd = signals.yawSd.takeIf { it.isFinite() } ?: 0.02
        val sigmaY2 = sq(yaw.takeIf { it.isFinite() } ?: 0.0) * sq(speed.speedSd) + sq(v * yawSd) +
            sq(LEVER_ARM_M * omegaDotH) + sq(0.1) + sq(yaw.takeIf { it.isFinite() }?.let { it * it * PHONE_HEIGHT_SD } ?: 0.0)
        val z = f - xHat * aLongComp - yHat * aLatComp
        val r = Mat3.IDENTITY.toMatrix() * iso +
            Mat3.outer(xHat, xHat).toMatrix() * sigmaX2 +
            Mat3.outer(yHat, yHat).toMatrix() * sigmaY2 +
            Mat3.outer(down, down).toMatrix() * sq(VERTICAL_SIGMA)
        eskf.accelUpdate(z, toMat3(r))
    }

    private fun toMat3(m: app.ridebuddy.core.math.Matrix) = Mat3(
        m[0, 0], m[0, 1], m[0, 2], m[1, 0], m[1, 1], m[1, 2], m[2, 0], m[2, 1], m[2, 2],
    )

    private fun onPlacementStepChange(tNs: Long) {
        val beforeRiding = placementDetector.onPlacementChanged()
        axis.reset(keepWeakPrior = true)
        mountReference.reset()
        eskf.inflateTilt(0.1, null)
        yawNoise.reset()
        recordPlacementChange(tNs)
        // Stowed where the rider declared it before riding: the placement is known, only R_vp is re-learnt.
        if (beforeRiding && placementDetector.placement != Placement.UNKNOWN) return
        lastPlacementChangeNs = tNs
        lastPlacement = Placement.UNKNOWN
    }

    private fun recordPlacementChange(tNs: Long) {
        placementChangesDetected++
        if (placementChangeTimesNs.size < MAX_PLACEMENT_CHANGES_KEPT) placementChangeTimesNs.add(tNs)
    }

    // ---------------------------------------------------------------- live head prediction

    /**
     * Predict the live signals forward from the committed state over IMU samples that are buffered but not yet
     * committed (they wait for possibly-late GNSS fixes). Only nominal states are propagated — attitude by the
     * gyro, speed by the IMU forward acceleration — on copies, so the committed pipeline is unaffected and replays
     * stay deterministic. Returns the committed signals when there is nothing to predict.
     */
    fun headPredict(gyro: List<GyroSample>, accel: List<AccelSample>): LiveSignals {
        if (!eskf.initialised || !speed.initialised || paused) return signals
        var q = eskf.q
        val b = eskf.bias
        val sp = speed.copyState()
        val yl = yawLpf.copyState()
        val ll = longLpf.copyState()
        var lastYaw = lastYawForLpf
        var prevALat = prevALatRaw
        var holdUntilNs = bodyYawUntilNs
        var holdRunS = bodyYawRunS
        var aSum = accSum
        var aN = accN
        var gSum = gyroSum
        var gN = gyroN
        var tickStart = lastTickEndNs
        var tickEnd = nextTickEndNs
        var lastG = lastGyroNs
        var out = signals
        val params = PlacementParams.of(placementDetector.placement)
        var gi = 0
        var ai = 0
        while (gi < gyro.size || ai < accel.size) {
            val takeGyro = ai >= accel.size || gi < gyro.size && gyro[gi].tNs <= accel[ai].tNs
            val t = if (takeGyro) gyro[gi].tNs else accel[ai].tNs
            while (t > tickEnd) {
                if (aN > 0 && gN > 0) {
                    val dt = (tickEnd - tickStart) / 1e9
                    val d = q.inverseRotate(Vec3.Z)
                    val w = gSum / gN.toDouble() - b
                    val f = aSum / aN.toDouble()
                    val h = f.rejectFrom(d)
                    val xHat = out.axis?.rejectFrom(d)?.takeIf { it.norm() > 1e-6 }?.normalized()
                    val yawRaw = bikeYawRate(w dot d, w, d, xHat, correctionLean)
                    val aImu = if (xHat != null) h dot xHat else 0.0
                    sp.predict(dt, aImu, params.speedAccelPsd)
                    val v = max(0.0, sp.v)
                    val aLatRaw = v * yawRaw
                    // Same body-motion hold as the committed pipeline (head checks must not reach the live lean).
                    if (!prevALat.isNaN() && v > 3.0 && abs(aLatRaw - prevALat) / dt > BODY_YAW_SLEW) {
                        holdUntilNs = tickEnd + BODY_YAW_HOLD_NS
                    }
                    prevALat = aLatRaw
                    val bodyYawNow = tickEnd <= holdUntilNs
                    holdRunS = if (bodyYawNow) holdRunS + dt else 0.0
                    if (!(bodyYawNow && holdRunS <= MAX_BODY_YAW_HOLD_S)) lastYaw = yawRaw
                    val yawRate = yl.filter(lastYaw)
                    val aLat = v * yawRate
                    val leanKin = if (v >= LeanModel.MIN_SPEED_MPS) atan(aLat / G0) else Double.NaN
                    val leanKinSd = if (leanKin.isNaN()) Double.NaN else {
                        LeanModel.leanSd(v, yawRate, sp.speedSd, out.yawSd.takeIf { it.isFinite() } ?: 0.02, out.leanRate)
                    }
                    val longAccel = ll.filter(sp.acceleration(aImu))
                    var leanAtt = Double.NaN
                    val ref = mountReference.down
                    if (placementDetector.placement == Placement.MOUNTED && xHat != null && ref != null && mountReference.ready) {
                        val xv = xHat.rejectFrom(ref).normalized()
                        leanAtt = atan2(d dot (ref cross xv), d dot ref)
                    }
                    val headSpeedSd = sqrt(sq(sp.speedSd) + sq(0.5 * lag.uncertaintyS * abs(longAccel)))
                    val headFlags = if (bodyYawNow) out.flags or TickFlags.BODY_YAW else out.flags and TickFlags.BODY_YAW.inv()
                    out = out.copy(
                        flags = headFlags,
                        tNs = tickEnd, speedMps = v, speedSd = headSpeedSd, yawRate = yawRate, latAccel = aLat,
                        latAccelSd = LeanModel.latAccelSd(v, yawRate, sp.speedSd, out.yawSd.takeIf { it.isFinite() } ?: 0.02),
                        leanKin = leanKin, leanKinSd = leanKinSd,
                        leanAtt = leanAtt, leanAttSd = if (leanAtt.isNaN()) Double.NaN else out.leanAttSd,
                        longAccel = longAccel,
                    )
                }
                aSum = Vec3.ZERO; aN = 0; gSum = Vec3.ZERO; gN = 0
                tickStart = tickEnd
                tickEnd += tickNs
            }
            if (takeGyro) {
                val g = gyro[gi++]
                val w = g.vec()
                if (lastG != Long.MIN_VALUE) {
                    val dt = minOf((g.tNs - lastG) / 1e9, IMU_GAP_S)
                    if (dt > 0) q = (q * app.ridebuddy.core.math.Quaternion.exp((w - b) * dt)).normalized()
                }
                lastG = g.tNs
                gSum += w
                gN++
            } else {
                val a = accel[ai++]
                aSum += a.vec()
                aN++
            }
        }
        return out
    }

    // ---------------------------------------------------------------- quality summaries

    fun accelRateHz(): Double = rate.accelRate()
    fun gyroRateHz(): Double = rate.gyroRate()
    fun currentLowRate(): Boolean = rate.lowRate()

    fun notes(): Set<DataQualityNote> {
        val n = LinkedHashSet<DataQualityNote>()
        if (gnss.longestGapWhileMovingS > 10.0) n.add(DataQualityNote.GNSS_GAP_TUNNEL)
        if (placementChanges > 0) n.add(DataQualityNote.PLACEMENT_CHANGED)
        if (lowRateTicks > 0) n.add(DataQualityNote.LOW_IMU_RATE)
        if (gyroCount == 0L) n.add(DataQualityNote.NO_GYRO)
        if (accelCount == 0L) n.add(DataQualityNote.NO_ACCEL)
        if (gnss.fixCount == 0) n.add(DataQualityNote.NO_GNSS)
        if (imuSaturated) n.add(DataQualityNote.IMU_SATURATION)
        if (lag.adopted && lag.lagS >= 0.1) n.add(DataQualityNote.GNSS_SPEED_LAG_ESTIMATED)
        if (gnss.positionRejections > 0 && gnss.positionRejections >= 0.01 * gnss.fixCount) {
            n.add(DataQualityNote.GNSS_OUTLIERS_REJECTED)
        }
        if (mockSeen) n.add(DataQualityNote.MOCK_LOCATION)
        if (bodyYawS > 0) n.add(DataQualityNote.BODY_MOTION_YAW_SUPPRESSED)
        return n
    }

    /** Confidence cap applying to IMU-derived metrics right now (CONTRACTS §3.2 caps). */
    fun liveCap(): Confidence {
        var c = Confidence.HIGH
        val f = signals.flags
        if (f and TickFlags.PLACEMENT_UNSETTLED != 0) c = c.cap(Confidence.MEDIUM)
        if (f and (TickFlags.LOW_IMU_RATE or TickFlags.IMU_UNRELIABLE) != 0) c = c.cap(Confidence.LOW)
        if (mockSeen) c = Confidence.LOW
        return c
    }

    private fun sq(x: Double) = x * x

    companion object {
        /** A Doppler speed counts as riding only above this many of its own σ (and above 1 m/s). */
        const val FAST_SIGMAS = 2.5
        const val IMU_GAP_S = 0.05
        const val MAX_GAP_BRIDGE_S = 1.0
        const val MAX_TICK_JUMP_NS = 3_600_000_000_000L
        const val CRASH_QUIET_RATE = 0.3 // rad/s, 0.5 s low-passed: the phone is lying still enough to read its rest attitude
        const val MAX_ACCEL_HOLD_S = 1.0
        const val HELD_ACCEL_NOISE_FACTOR = 3.0
        const val BOOTSTRAP_MAX_H_CHANGE = 0.8 // m/s², |h_block − h_slow| (pocket sway stays below ≈ 0.5)
        const val H_SLOW_TAU_S = 4.0
        const val GAP_RATE_SD_MOUNTED = 0.05 // rad/s of unmeasured rotation during a gap (estimate)
        const val GAP_RATE_SD_BODY = 0.2 // rad/s: thigh/torso sway (research §11: ±3–5° at 0.5–2 Hz)
        const val NO_GYRO_AFTER_NS = 2_000_000_000L
        const val UPDATE_TICKS = 2
        const val ZUPT_EVERY_TICKS = 10
        const val JERK_TICKS = 4
        const val BODY_YAW_SLEW = 40.0 // m/s³: faster than any bike roll-in (≈ 10–25 m/s³)
        const val BODY_YAW_HOLD_NS = 500_000_000L
        const val MAX_PLACEMENT_CHANGES_KEPT = 10_000
        const val STRAIGHT_YAW_SLOW = 0.05 // rad/s, 1 s-averaged yaw rate on a straight road
        const val STRAIGHT_HOLD_S = 2.0
        const val UPRIGHT_LEAN_RAD = 0.1 // ≈ 6°
        const val YAW_NOISE_MAX_SLOW = 0.1 // rad/s
        const val MAX_BODY_YAW_HOLD_S = 1.5 // a head check (≈ 0.6 s) plus the 0.5 s hold
        const val COURSE_MIN_SPEED = 5.0
        const val LEVER_ARM_M = 1.0
        const val ACCEL_BIAS_TILT_RAD = 0.01
        const val PHONE_HEIGHT_SD = 0.3 // m, uncertainty of PlacementParams.phoneHeightM
        const val VERTICAL_SIGMA = 1.0
        const val ACCEL_WHITE = 0.05
        const val VIB_FACTOR = 4.0
        const val MOUNT_MODEL_SD = 0.01 // rad: mount flex and road crown (estimate)
        const val MAX_AXIS_YAW_LEAN = 1.1 // rad (63°)
        const val MAX_CORRECTION_LEAN_RAD = 0.96 // 55°
        const val CORRECTION_LEAN_TAU_S = 0.3
    }
}

/** Snapshot of the committed live signals at the last tick. NaN = unavailable. */
internal data class LiveSignals(
    val tNs: Long,
    val speedMps: Double,
    val speedSd: Double,
    val yawRate: Double,
    val yawSd: Double,
    val latAccel: Double,
    val latAccelSd: Double,
    val leanKin: Double,
    val leanKinSd: Double,
    val leanAtt: Double,
    val leanAttSd: Double,
    val longAccel: Double,
    val longAccelSd: Double,
    val jerk: Double,
    val flags: Int,
    val axis: Vec3?,
    val leanRate: Double,
) {
    companion object {
        val EMPTY = LiveSignals(
            0L, Double.NaN, Double.NaN, Double.NaN, Double.NaN, Double.NaN, Double.NaN, Double.NaN, Double.NaN,
            Double.NaN, Double.NaN, Double.NaN, Double.NaN, Double.NaN, 0, null, 0.0,
        )
    }
}

/** Exponential smoother on irregular steps. */
internal class OnePole(private val tauS: Double) {
    var value = Double.NaN
        private set

    fun update(x: Double, dtS: Double): Double {
        value = if (value.isNaN()) x else value + (1 - exp(-dtS / tauS)) * (x - value)
        return value
    }
}

/**
 * Down vector of a rigidly mounted phone when the bike is upright (mean over straight, steady riding), which
 * removes the mount's own tilt from the attitude lean (research §3.1). Exponential average with τ = 60 s.
 */
internal class MountReference {
    var down: Vec3? = null
        private set
    private var seconds = 0.0
    private var spreadSq = 0.0

    val ready get() = seconds >= 10.0

    /** 1σ of the reference direction (rad), from the observed spread and the averaging time. */
    val sdRad: Double get() = sqrt(spreadSq / maxOf(1.0, seconds / 0.5)).coerceAtLeast(MIN_SD_RAD)

    companion object {
        /**
         * The reference averages the filter's down vector over steady straights, but that vector's error (accelerometer
         * bias, slow tilt drift, road crown) is correlated over minutes, so averaging hardly shrinks it: simulated
         * reference errors over 21 mounted seeds were 0.2–1.3° (RMS 0.7°) against 0.17° from the spread formula.
         */
        const val MIN_SD_RAD = 0.012
    }

    fun add(d: Vec3, dtS: Double) {
        val prev = down
        val a = dtS / 60.0
        if (prev == null) {
            down = d
        } else {
            val dev = (d - prev).norm()
            spreadSq = spreadSq * (1 - a) + dev * dev * a
            down = (prev * (1 - a) + d * a).normalized()
        }
        seconds += dtS
    }

    fun reset() {
        down = null
        seconds = 0.0
        spreadSq = 0.0
    }
}

/**
 * Online estimate of yaw-rate noise not explained by the bike (rider body motion, steering corrections), measured
 * away from corners as the deviation of the 1.5 Hz low-passed yaw rate from its 1 s mean (which follows gentle road
 * curvature but not body sway at ≥ 0.3 Hz). A robust scale, 1.4826 × the median absolute deviation over the last
 * minute of samples, is used so that the occasional turn-in transient does not inflate it. Feeds the lean
 * uncertainty.
 */
internal class YawNoiseEstimator {
    private var slowMean = 0.0
    private val deviations = ArrayDeque<Double>()
    private var seconds = 0.0
    private var sinceRefresh = 0
    private var sigma = Double.NaN

    fun onTick(dtS: Double, yawRate: Double, calm: Boolean) {
        slowMean += (dtS / MEAN_TAU_S).coerceAtMost(1.0) * (yawRate - slowMean)
        if (!calm) return
        deviations.addLast(abs(yawRate - slowMean))
        while (deviations.size > MAX_SAMPLES) deviations.removeFirst()
        seconds += dtS
        if (++sinceRefresh >= REFRESH_EVERY || sigma.isNaN()) {
            sinceRefresh = 0
            val sorted = deviations.sorted()
            sigma = MAD_TO_SIGMA * sorted[sorted.size / 2]
        }
    }

    /** Estimated σ (rad/s); falls back to the placement prior until 10 s of calm riding were seen. */
    fun sigma(prior: Double): Double = if (seconds < 10.0 || sigma.isNaN()) prior else sigma

    fun reset() {
        deviations.clear()
        seconds = 0.0
        sigma = Double.NaN
    }

    private companion object {
        const val MEAN_TAU_S = 1.0
        const val MAX_SAMPLES = 1200 // one minute at 20 Hz
        const val REFRESH_EVERY = 20
        const val MAD_TO_SIGMA = 1.4826
    }
}

/**
 * IMU sampling-rate monitor. The current rate of each stream is 1 / median inter-sample interval over the last 5 s:
 * a median ignores delivery gaps (reported separately as `imuGapS`) and batching jitter, so it measures the rate the
 * sensor actually samples at. Whole-ride averages (sample intervals / recording span) are reported in data quality;
 * the span excludes user pauses ([breakSpans]), during which no sample is recorded.
 */
internal class RateMonitor {
    private val accelTimes = ArrayDeque<Long>()
    private val gyroTimes = ArrayDeque<Long>()
    private val accelSpan = ActiveSpan()
    private val gyroSpan = ActiveSpan()
    private var firstNs = Long.MIN_VALUE
    private var lastEvaluationNs = Long.MIN_VALUE
    private var low = false

    /** Sum of inter-sample intervals of one stream, not bridging pauses. */
    private class ActiveSpan {
        private var lastNs = Long.MIN_VALUE
        private var spanNs = 0L
        private var intervals = 0L

        fun add(t: Long) {
            if (lastNs != Long.MIN_VALUE && t > lastNs) {
                spanNs += t - lastNs
                intervals++
            }
            lastNs = t
        }

        fun breakHere() {
            lastNs = Long.MIN_VALUE
        }

        fun rateHz(): Double = if (spanNs <= 0L) 0.0 else intervals / (spanNs / 1e9)
    }

    fun onAccel(t: Long) {
        accelTimes.addLast(t)
        accelSpan.add(t)
        if (firstNs == Long.MIN_VALUE) firstNs = t
    }

    fun onGyro(t: Long) {
        gyroTimes.addLast(t)
        gyroSpan.add(t)
        if (firstNs == Long.MIN_VALUE) firstNs = t
    }

    /** A user pause: the time until the next sample is not recording time. */
    fun breakSpans() {
        accelSpan.breakHere()
        gyroSpan.breakHere()
    }

    fun onTick(t: Long) {
        val cut = t - WINDOW_NS
        while (accelTimes.isNotEmpty() && accelTimes.first() < cut) accelTimes.removeFirst()
        while (gyroTimes.isNotEmpty() && gyroTimes.first() < cut) gyroTimes.removeFirst()
        if (lastEvaluationNs != Long.MIN_VALUE && t - lastEvaluationNs < EVALUATE_EVERY_NS) return
        lastEvaluationNs = t
        low = firstNs != Long.MIN_VALUE && t - firstNs >= WINDOW_NS &&
            (isLow(accelTimes) || isLow(gyroTimes))
    }

    /** A stream with no sample in the window is a gap, not a low rate; with samples, the median interval decides. */
    private fun isLow(times: ArrayDeque<Long>): Boolean {
        if (times.size < 3) return false
        val intervals = LongArray(times.size - 1) { times[it + 1] - times[it] }
        intervals.sort()
        val median = intervals[intervals.size / 2]
        return median > LOW_RATE_INTERVAL_NS
    }

    /** True when the accel or gyro sampling rate in the last 5 s is below 50 Hz (CONTRACTS §3.2 cap). */
    fun lowRate(): Boolean = low

    fun accelRate(): Double = accelSpan.rateHz()
    fun gyroRate(): Double = gyroSpan.rateHz()

    companion object {
        const val WINDOW_NS = 5_000_000_000L
        const val EVALUATE_EVERY_NS = 1_000_000_000L
        const val LOW_RATE_INTERVAL_NS = 20_000_000L // 50 Hz
    }
}

/**
 * Selects a window to initialise the attitude (research §2.2). Accelerometer samples are expressed in the phone
 * frame at the window start using the gyro-integrated rotation Δq(t), so a phone that sways or swings (a bag at a
 * standstill) is averaged correctly; the mean down vector is then rotated into the current frame. A quasi-static 1 s
 * window (|ω̄| < 0.1 rad/s, ||f̄| − g₀| < 0.3 m/s², low spread) gives a 5° initial tilt sd. If none appears within
 * 5 s, the last second is used with a 20° sd and the bootstrap updates converge from there.
 */
internal class InitWindow {
    private var firstNs = Long.MIN_VALUE
    private var windowStartNs = Long.MIN_VALUE
    private var sum = Vec3.ZERO
    private var sq = 0.0
    private var n = 0
    private var gyroSum = Vec3.ZERO
    private var gyroN = 0
    private var lastGyroNs = Long.MIN_VALUE
    private var delta = Quaternion.IDENTITY // maps current phone-frame vectors to the window-start frame

    fun addAccel(t: Long, f: Vec3) {
        if (firstNs == Long.MIN_VALUE) firstNs = t
        if (windowStartNs == Long.MIN_VALUE) windowStartNs = t
        val inStart = delta.rotate(f)
        sum += inStart
        sq += inStart.normSq()
        n++
    }

    fun addGyro(t: Long, w: Vec3) {
        if (windowStartNs != Long.MIN_VALUE && lastGyroNs != Long.MIN_VALUE) {
            val dt = (t - lastGyroNs) / 1e9
            if (dt > 0 && dt <= RidePipeline.MAX_GAP_BRIDGE_S) delta = (delta * Quaternion.exp(w * dt)).normalized()
        }
        lastGyroNs = t
        gyroSum += w
        gyroN++
    }

    fun tryInitialise(nowNs: Long, eskf: AttitudeEskf) {
        if (n == 0 || windowStartNs == Long.MIN_VALUE || nowNs - windowStartNs < 1_000_000_000L) return
        val mean = sum / n.toDouble()
        val spread = sqrt((sq / n - mean.normSq()).coerceAtLeast(0.0))
        val w = if (gyroN > 0) (gyroSum / gyroN.toDouble()).norm() else 0.0
        val quasiStatic = w < 0.1 && abs(mean.norm() - G0) < 0.3 && spread < 0.5
        val timedOut = nowNs - firstNs >= 5_000_000_000L
        if ((quasiStatic || timedOut) && mean.norm() > 1.0) {
            val tilt = if (quasiStatic) 5.0 else 20.0
            val downNow = delta.inverseRotate(-mean)
            eskf.initialise(downNow, tilt * kotlin.math.PI / 180, 0.5 * kotlin.math.PI / 180)
            return
        }
        windowStartNs = nowNs
        sum = Vec3.ZERO
        sq = 0.0
        n = 0
        gyroSum = Vec3.ZERO
        gyroN = 0
        delta = Quaternion.IDENTITY
    }
}
