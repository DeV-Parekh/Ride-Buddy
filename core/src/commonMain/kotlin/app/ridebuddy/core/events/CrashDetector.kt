package app.ridebuddy.core.events

import app.ridebuddy.core.math.G0
import app.ridebuddy.core.math.Vec3
import kotlin.math.acos

/**
 * Rule-based crash / fall detector (research §7.2). No machine learning in v1. Every threshold is provisional and
 * the feature flag `crash_detection` stays off until validated on recorded rides (ARCHITECTURE §8).
 *
 * States: IDLE → ARMED (riding ≥ 15 km/h for 5 s) → CANDIDATE (impact, tumble or free fall) → POST_EVENT (speed
 * collapsed and the event was severe) → COUNTDOWN (no riding motion for 15 s; `crashCandidate` = true) → ALERT
 * (countdown expired). The rider can cancel at any time from CANDIDATE on.
 *
 * Resumed riding also cancels: in POST_EVENT any riding motion does; in COUNTDOWN and ALERT the phone must move at
 * riding speed (≥ 15 km/h) for [RESUME_SUSTAIN_NS] — a rider who picked the bike up and rode off without hearing the
 * alarm must not trigger an SOS, while a bystander walking or jogging with the phone, or a single Doppler spike,
 * must not silence one. The detector then goes to CANCELLED (a [RejectReason.RIDING_RESUMED] rejection is recorded)
 * and re-arms like after a manual cancel. From ALERT this does not retract an SOS that was already sent — the
 * engine decides what to tell the contacts ("the phone is moving again"; it may also be in an ambulance).
 *
 * Triggers (any of):
 *  - IMPACT: |f| ≥ 4 g₀ for ≥ 3 samples, or the accelerometer clipping (≥ 95 % of its range);
 *  - TUMBLE: ≥ 1.5 rad (86°) of rotation accumulated within 1.5 s at ≥ 2 rad/s (riding roll rates stay < 1 rad/s, a
 *    head check peaks at ≈ 1.6 rad/s, a pothole pitch spike lasts ≈ 0.1 s);
 *  - FREE_FALL: |f| ≤ 0.3 g₀ for ≥ 0.15 s (rider thrown, highside).
 *
 * Confirmation (within 10 s): the speed collapses (< 1.5 m/s for 4 s, having been ≥ 15 km/h within 3 s before the
 * trigger) **and** the event was severe: a tumble, or a free fall or strong impact (≥ 6 g₀ or clipped) followed by
 * an orientation change ≥ 45° between riding and rest, or a strong impact with a stop harder than any brake (≥ 1.2 g).
 * The rest orientation is the mean down vector while the phone is rotationally quiet after the event.
 *
 * False-positive sources and their rejection: a pothole or speed breaker keeps the bike moving (no speed collapse);
 * a hard stop has no trigger; a phone dropped while parked happens when not armed; a pothole followed by a normal
 * stop fails the severity test. Known limits: a phone falling out of a pocket while riding looks like a crash from
 * phone data alone (the countdown alarm is cancellable), and low-speed tip-overs below 15 km/h are not detected.
 * Phone accelerometers clip at ±8 or ±16 g, so [CrashEvent.peakAccelMps2] is a lower bound when [CrashEvent.saturated].
 */
class CrashDetector(
    private val accelMaxRangeMps2: Double? = null,
    private val countdownS: Double = 30.0,
) {
    enum class State { IDLE, ARMED, CANDIDATE, POST_EVENT, COUNTDOWN, ALERT, CANCELLED }

    enum class Trigger { IMPACT, TUMBLE, FREE_FALL }

    enum class RejectReason { NO_SPEED_COLLAPSE, NOT_SEVERE, RIDING_RESUMED, MOCK_LOCATION }

    data class CrashEvent(
        val tNs: Long,
        val trigger: Trigger,
        val peakAccelMps2: Double,
        /** True when the accelerometer clipped: the peak is a lower bound. */
        val saturated: Boolean,
        val speedBeforeMps: Double,
        val orientationChangeRad: Double?,
        val tumbled: Boolean,
    )

    data class Rejection(val tNs: Long, val trigger: Trigger, val reason: RejectReason)

    var state = State.IDLE
        private set
    var event: CrashEvent? = null
        private set
    val rejections = ArrayList<Rejection>()
    var confirmedCount = 0
        private set

    private var armSinceNs = Long.MIN_VALUE
    private var lastFastNs = Long.MIN_VALUE
    private var lastFastSpeed = 0.0

    // Raw-sample trigger tracking.
    private var highGRun = 0
    private var highGPeak = 0.0
    private var saturatedInRun = false
    private var freeFallStartNs = Long.MIN_VALUE
    private var spinStartNs = Long.MIN_VALUE
    private var spinLastFastNs = Long.MIN_VALUE
    private var spinAngle = 0.0
    private var lastGyroNs = Long.MIN_VALUE

    // Candidate bookkeeping.
    private var trigger: Trigger? = null
    private var triggerNs = 0L
    private var peak = 0.0
    private var saturated = false
    private var speedBefore = 0.0
    private var downBefore: Vec3? = null
    private var tumbleSeen = false
    private var slowSinceNs = Long.MIN_VALUE
    private var countdownStartNs = 0L
    private var collapseNs = 0L
    private var restDown: Vec3? = null
    private var restQuietS = 0.0
    private var lastTickNs = Long.MIN_VALUE
    private var movingAgainSinceNs = Long.MIN_VALUE

    /** Down vectors of the last few seconds of riding (tick rate), to know the orientation *before* an event. */
    private val ridingDowns = ArrayDeque<Pair<Long, Vec3>>()

    val crashCandidate: Boolean get() = state == State.COUNTDOWN || state == State.ALERT

    /** Seconds left in the countdown, or null when not counting down. */
    fun countdownRemainingS(nowNs: Long): Double? =
        if (state == State.COUNTDOWN) (countdownS - (nowNs - countdownStartNs) / 1e9).coerceAtLeast(0.0) else null

    /** The rider cancelled the alert ("I'm OK"). Detection re-arms after riding resumes. */
    fun cancel() {
        if (state == State.POST_EVENT || state == State.COUNTDOWN || state == State.ALERT || state == State.CANDIDATE) {
            state = State.CANCELLED
            armSinceNs = Long.MIN_VALUE
        }
    }

    /** Raw accelerometer sample (only the magnitude and clipping matter; the frame does not). */
    fun onAccel(tNs: Long, f: Vec3) {
        if (state != State.ARMED && state != State.CANDIDATE) return
        val mag = f.norm()
        val satLimit = accelMaxRangeMps2?.let { it * SATURATION_FRACTION }
        val isSaturated = satLimit != null && f.maxAbs() >= satLimit
        if (mag >= IMPACT_G * G0 || isSaturated) {
            highGRun++
            if (mag > highGPeak) highGPeak = mag
            if (isSaturated) saturatedInRun = true
            if (state == State.CANDIDATE && mag > peak) peak = mag
            if (state == State.CANDIDATE && isSaturated) saturated = true
            if (state == State.ARMED && (highGRun >= IMPACT_SAMPLES || isSaturated)) {
                startCandidate(tNs, Trigger.IMPACT, highGPeak, saturatedInRun)
            }
        } else {
            highGRun = 0
            highGPeak = 0.0
            saturatedInRun = false
        }
        if (mag <= FREE_FALL_G * G0) {
            if (freeFallStartNs == Long.MIN_VALUE) freeFallStartNs = tNs
            if (state == State.ARMED && tNs - freeFallStartNs >= FREE_FALL_NS) startCandidate(tNs, Trigger.FREE_FALL, mag, false)
        } else {
            freeFallStartNs = Long.MIN_VALUE
        }
    }

    /** Raw gyro sample (bias-corrected rad/s); accumulates fast rotation for the tumble trigger. */
    fun onGyro(tNs: Long, omega: Vec3) {
        val prev = lastGyroNs
        lastGyroNs = tNs
        if (state != State.ARMED && state != State.CANDIDATE) return
        val dt = if (prev == Long.MIN_VALUE) 0.0 else ((tNs - prev) / 1e9).coerceIn(0.0, 0.05)
        val rate = omega.norm()
        if (rate >= TUMBLE_MIN_RATE) {
            if (spinStartNs == Long.MIN_VALUE || tNs - spinLastFastNs > SPIN_PAUSE_NS) {
                spinStartNs = tNs
                spinAngle = 0.0
            }
            spinLastFastNs = tNs
            spinAngle += rate * dt
            if (spinAngle >= TUMBLE_ANGLE_RAD && tNs - spinStartNs <= TUMBLE_WINDOW_NS) {
                tumbleSeen = tumbleSeen || state == State.CANDIDATE
                if (state == State.ARMED) startCandidate(tNs, Trigger.TUMBLE, 0.0, false)
            }
        }
    }

    /**
     * Tick-rate input. [speedMps] = best current speed (GNSS Doppler when fresh), [still] = IMU stillness evidence,
     * [quiet] = the phone is not rotating (lying somewhere), [ridingMotion] = sustained riding-like motion,
     * [down] = d̂ in the phone frame, [mock] = mock location (detection disabled).
     */
    fun onTick(tNs: Long, speedMps: Double, still: Boolean, quiet: Boolean, ridingMotion: Boolean, down: Vec3?, mock: Boolean) {
        val dt = if (lastTickNs == Long.MIN_VALUE) 0.0 else (tNs - lastTickNs) / 1e9
        lastTickNs = tNs
        if (mock) {
            if (state == State.CANDIDATE || state == State.POST_EVENT) reject(tNs, RejectReason.MOCK_LOCATION)
            if (state == State.ARMED) state = State.IDLE
            armSinceNs = Long.MIN_VALUE
            return
        }
        if (speedMps >= ARM_SPEED) {
            lastFastNs = tNs
            lastFastSpeed = speedMps
        }
        when (state) {
            State.IDLE, State.CANCELLED -> {
                if (speedMps >= ARM_SPEED) {
                    if (armSinceNs == Long.MIN_VALUE) armSinceNs = tNs
                    if (tNs - armSinceNs >= ARM_SUSTAIN_NS) state = State.ARMED
                } else {
                    armSinceNs = Long.MIN_VALUE
                }
            }
            State.ARMED -> {
                if (down != null) {
                    ridingDowns.addLast(Pair(tNs, down))
                    while (ridingDowns.isNotEmpty() && tNs - ridingDowns.first().first > RIDING_DOWN_KEEP_NS) ridingDowns.removeFirst()
                }
                if (tNs - lastFastNs > DISARM_AFTER_NS) {
                    state = State.IDLE
                    armSinceNs = Long.MIN_VALUE
                }
            }
            State.CANDIDATE -> evaluateCandidate(tNs, dt, speedMps, still || quiet, down)
            State.POST_EVENT -> {
                if (ridingMotion || speedMps > RESUME_SPEED) {
                    reject(tNs, RejectReason.RIDING_RESUMED)
                    return
                }
                if (tNs - collapseNs >= NO_RIDING_NS) {
                    state = State.COUNTDOWN
                    countdownStartNs = tNs
                    movingAgainSinceNs = Long.MIN_VALUE
                    confirmedCount++
                }
            }
            State.COUNTDOWN, State.ALERT -> {
                if (movingAgain(tNs, speedMps)) {
                    rejections.add(Rejection(tNs, trigger ?: Trigger.IMPACT, RejectReason.RIDING_RESUMED))
                    state = State.CANCELLED
                    armSinceNs = Long.MIN_VALUE
                    clearTriggers()
                    return
                }
                if (state == State.COUNTDOWN && tNs - countdownStartNs >= (countdownS * 1e9).toLong()) state = State.ALERT
            }
        }
    }

    /** Riding speed held for [RESUME_SUSTAIN_NS] (see the class comment for why it must be sustained). */
    private fun movingAgain(tNs: Long, speedMps: Double): Boolean {
        if (speedMps < ARM_SPEED) {
            movingAgainSinceNs = Long.MIN_VALUE
            return false
        }
        if (movingAgainSinceNs == Long.MIN_VALUE) movingAgainSinceNs = tNs
        return tNs - movingAgainSinceNs >= RESUME_SUSTAIN_NS
    }

    private fun startCandidate(tNs: Long, t: Trigger, peakMag: Double, sat: Boolean) {
        // Speed before the event: must have been riding (≥ 15 km/h) within the last 3 s.
        if (tNs - lastFastNs > BEFORE_WINDOW_NS) return
        state = State.CANDIDATE
        trigger = t
        triggerNs = tNs
        peak = peakMag
        saturated = sat
        speedBefore = lastFastSpeed
        // Orientation while still riding normally: the newest down vector at least 1 s before the trigger.
        downBefore = ridingDowns.lastOrNull { tNs - it.first >= PRE_EVENT_NS }?.second ?: ridingDowns.firstOrNull()?.second
        tumbleSeen = t == Trigger.TUMBLE
        slowSinceNs = Long.MIN_VALUE
        restDown = null
        restQuietS = 0.0
    }

    private fun evaluateCandidate(tNs: Long, dt: Double, speedMps: Double, quiet: Boolean, down: Vec3?) {
        if (speedMps < COLLAPSE_SPEED) {
            if (slowSinceNs == Long.MIN_VALUE) slowSinceNs = tNs
        } else {
            slowSinceNs = Long.MIN_VALUE
        }
        if (quiet && down != null && tNs - triggerNs >= SETTLE_NS) {
            restDown = restDown?.let { (it * (1 - REST_SMOOTHING) + down * REST_SMOOTHING).normalized() } ?: down
            restQuietS += dt
        }
        val collapsed = slowSinceNs != Long.MIN_VALUE && tNs - slowSinceNs >= COLLAPSE_SUSTAIN_NS
        val windowEnding = tNs - triggerNs >= CONFIRM_WINDOW_NS
        if (collapsed && (restQuietS >= REST_MIN_S || tumbleSeen || windowEnding)) {
            val orientationChange = orientationChange()
            val timeToStopS = ((slowSinceNs - triggerNs) / 1e9).coerceAtLeast(0.05)
            val stopDecelG = speedBefore / timeToStopS / G0
            val strongImpact = peak >= SEVERE_G * G0 || saturated
            val turnedOver = (orientationChange ?: 0.0) >= ORIENTATION_CHANGE_RAD
            val severe = tumbleSeen ||
                trigger == Trigger.FREE_FALL && turnedOver ||
                strongImpact && (turnedOver || stopDecelG >= COLLISION_DECEL_G)
            if (!severe) {
                reject(tNs, RejectReason.NOT_SEVERE)
                return
            }
            state = State.POST_EVENT
            collapseNs = tNs
            event = CrashEvent(triggerNs, trigger!!, peak, saturated, speedBefore, orientationChange, tumbleSeen)
            return
        }
        if (windowEnding) reject(tNs, RejectReason.NO_SPEED_COLLAPSE)
    }

    private fun orientationChange(): Double? {
        val before = downBefore ?: return null
        val after = restDown ?: return null
        return acos((before.normalized() dot after.normalized()).coerceIn(-1.0, 1.0))
    }

    private fun reject(tNs: Long, reason: RejectReason) {
        rejections.add(Rejection(tNs, trigger ?: Trigger.IMPACT, reason))
        state = if (tNs - lastFastNs <= DISARM_AFTER_NS) State.ARMED else State.IDLE
        clearTriggers()
    }

    private fun clearTriggers() {
        trigger = null
        highGRun = 0
        freeFallStartNs = Long.MIN_VALUE
        spinStartNs = Long.MIN_VALUE
        spinAngle = 0.0
    }

    companion object {
        const val ARM_SPEED = 4.2 // m/s (15 km/h)
        const val ARM_SUSTAIN_NS = 5_000_000_000L
        const val DISARM_AFTER_NS = 10_000_000_000L
        const val BEFORE_WINDOW_NS = 3_000_000_000L
        const val PRE_EVENT_NS = 1_000_000_000L
        const val RIDING_DOWN_KEEP_NS = 3_000_000_000L
        const val IMPACT_G = 4.0
        const val IMPACT_SAMPLES = 3
        const val SATURATION_FRACTION = 0.95
        const val SEVERE_G = 6.0
        const val FREE_FALL_G = 0.3
        const val FREE_FALL_NS = 150_000_000L
        const val TUMBLE_MIN_RATE = 2.0 // rad/s
        const val TUMBLE_ANGLE_RAD = 1.5 // rad (86°)
        const val TUMBLE_WINDOW_NS = 1_500_000_000L
        const val SPIN_PAUSE_NS = 200_000_000L
        val ORIENTATION_CHANGE_RAD = 45.0 * kotlin.math.PI / 180
        const val COLLISION_DECEL_G = 1.2
        const val COLLAPSE_SPEED = 1.5 // m/s
        const val COLLAPSE_SUSTAIN_NS = 4_000_000_000L
        const val CONFIRM_WINDOW_NS = 10_000_000_000L
        const val SETTLE_NS = 1_000_000_000L
        const val REST_MIN_S = 0.5
        const val REST_SMOOTHING = 0.2
        const val NO_RIDING_NS = 15_000_000_000L
        const val RESUME_SPEED = 2.0
        const val RESUME_SUSTAIN_NS = 5_000_000_000L
    }
}
