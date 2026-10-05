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
 * (countdown expired). The rider can cancel at any time during POST_EVENT/COUNTDOWN/ALERT.
 *
 * False-positive sources and their rejection: a pothole or speed breaker keeps the bike moving (no speed
 * collapse); a hard stop has no impact/tumble trigger; a phone dropped while parked happens when not armed; a
 * pothole followed by a normal stop fails the severity test (no tumble, no orientation change, and a braking
 * deceleration below 1.2 g). Known limits: a phone falling out of a pocket while riding looks like a crash from
 * phone data alone (the countdown alarm is cancellable), and low-speed tip-overs below 15 km/h are not detected.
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
    )

    data class Rejection(val tNs: Long, val trigger: Trigger, val reason: RejectReason)

    var state = State.IDLE
        private set
    var event: CrashEvent? = null
        private set
    val rejections = ArrayList<Rejection>()
    var confirmedCount = 0
        private set

    private var lastTickNs = Long.MIN_VALUE
    private var armSinceNs = Long.MIN_VALUE
    private var lastFastNs = Long.MIN_VALUE
    private var lastFastSpeed = 0.0

    // Raw-sample trigger tracking.
    private var highGRun = 0
    private var highGPeak = 0.0
    private var saturatedInRun = false
    private var freeFallStartNs = Long.MIN_VALUE
    private var spinStartNs = Long.MIN_VALUE
    private var spinDownAtStart: Vec3? = null

    // Candidate bookkeeping.
    private var trigger: Trigger? = null
    private var triggerNs = 0L
    private var peak = 0.0
    private var saturated = false
    private var speedBefore = 0.0
    private var downBefore: Vec3? = null
    private var tumbleSeen = false
    private var slowSinceNs = Long.MIN_VALUE
    private var stillSinceNs = Long.MIN_VALUE
    private var countdownStartNs = 0L
    private var collapseNs = 0L

    // Rolling mean of d̂ over the last ~1 s of riding, the "before" orientation.
    private var ridingDown: Vec3? = null
    private var restDown: Vec3? = null

    val crashCandidate: Boolean get() = state == State.COUNTDOWN || state == State.ALERT

    /** Seconds left in the countdown, or null when not counting down. */
    fun countdownRemainingS(nowNs: Long): Double? =
        if (state == State.COUNTDOWN) (countdownS - (nowNs - countdownStartNs) / 1e9).coerceAtLeast(0.0) else null

    /** The rider cancelled the alert ("I'm OK"). Detection re-arms after riding resumes. */
    fun cancel() {
        if (state == State.POST_EVENT || state == State.COUNTDOWN || state == State.ALERT || state == State.CANDIDATE) {
            state = State.CANCELLED
        }
    }

    /** Raw accelerometer sample (specific force magnitude matters; frame does not). */
    fun onAccel(tNs: Long, f: Vec3) {
        if (state != State.ARMED && state != State.CANDIDATE) return
        val mag = f.norm()
        val satLimit = accelMaxRangeMps2?.let { it * 0.95 }
        val isSaturated = satLimit != null && f.maxAbs() >= satLimit
        if (mag >= IMPACT_G * G0 || isSaturated) {
            highGRun++
            if (mag > highGPeak) highGPeak = mag
            if (isSaturated) saturatedInRun = true
            if (state == State.CANDIDATE && mag > peak) {
                peak = mag
                saturated = saturated || isSaturated
            }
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
            if (state == State.ARMED && tNs - freeFallStartNs >= FREE_FALL_NS) {
                startCandidate(tNs, Trigger.FREE_FALL, mag, false)
            }
        } else {
            freeFallStartNs = Long.MIN_VALUE
        }
    }

    /** Raw gyro sample plus the current down vector (phone frame) for the tumble trigger. */
    fun onGyro(tNs: Long, omega: Vec3, down: Vec3?) {
        if (state != State.ARMED && state != State.CANDIDATE) return
        if (omega.norm() >= TUMBLE_RATE) {
            if (spinStartNs == Long.MIN_VALUE) {
                spinStartNs = tNs
                spinDownAtStart = down
            }
            val spinS = (tNs - spinStartNs) / 1e9
            val start = spinDownAtStart
            if (spinS >= TUMBLE_MIN_S && down != null && start != null && angle(start, down) >= TUMBLE_ROTATION_RAD) {
                if (state == State.ARMED) startCandidate(tNs, Trigger.TUMBLE, 0.0, false)
                tumbleSeen = true
            }
        } else if (spinStartNs != Long.MIN_VALUE && (tNs - spinStartNs) > 1_000_000_000L) {
            spinStartNs = Long.MIN_VALUE
            spinDownAtStart = null
        } else if (omega.norm() < TUMBLE_RATE * 0.5) {
            spinStartNs = Long.MIN_VALUE
            spinDownAtStart = null
        }
    }

    /**
     * Tick-rate input. [speedMps] = best current speed (GNSS when fresh), [gnssFresh] whether it comes from a
     * recent fix, [still] = IMU stillness evidence, [ridingMotion] = sustained riding-like motion, [down] = d̂,
     * [mock] = mock location (detection disabled).
     */
    fun onTick(tNs: Long, speedMps: Double, still: Boolean, ridingMotion: Boolean, down: Vec3?, mock: Boolean) {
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
                if (down != null && speedMps >= ARM_SPEED) {
                    ridingDown = ridingDown?.let { (it * 0.95 + down * 0.05).normalized() } ?: down
                }
                if (tNs - lastFastNs > DISARM_AFTER_NS) {
                    state = State.IDLE
                    armSinceNs = Long.MIN_VALUE
                }
            }
            State.CANDIDATE -> evaluateCandidate(tNs, speedMps, still, down)
            State.POST_EVENT -> {
                if (ridingMotion || speedMps > RESUME_SPEED) {
                    reject(tNs, RejectReason.RIDING_RESUMED)
                    return
                }
                if (tNs - collapseNs >= NO_RIDING_NS) {
                    state = State.COUNTDOWN
                    countdownStartNs = tNs
                    confirmedCount++
                }
            }
            State.COUNTDOWN -> {
                if (tNs - countdownStartNs >= (countdownS * 1e9).toLong()) state = State.ALERT
            }
            State.ALERT -> Unit
        }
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
        downBefore = ridingDown
        tumbleSeen = t == Trigger.TUMBLE
        slowSinceNs = Long.MIN_VALUE
        stillSinceNs = Long.MIN_VALUE
        restDown = null
    }

    private fun evaluateCandidate(tNs: Long, speedMps: Double, still: Boolean, down: Vec3?) {
        if (speedMps < COLLAPSE_SPEED) {
            if (slowSinceNs == Long.MIN_VALUE) slowSinceNs = tNs
        } else {
            slowSinceNs = Long.MIN_VALUE
        }
        if (still && down != null) restDown = restDown?.let { (it * 0.9 + down * 0.1).normalized() } ?: down
        val collapsed = slowSinceNs != Long.MIN_VALUE && tNs - slowSinceNs >= COLLAPSE_SUSTAIN_NS
        if (collapsed) {
            val orientationChange = orientationChange()
            val timeToStopS = ((slowSinceNs - triggerNs) / 1e9).coerceAtLeast(0.05)
            val impactDecelG = speedBefore / timeToStopS / G0
            val strongImpact = peak >= SEVERE_G * G0 || saturated
            val severe = tumbleSeen || trigger == Trigger.FREE_FALL && (orientationChange ?: 0.0) >= ORIENTATION_CHANGE_RAD ||
                strongImpact && ((orientationChange ?: 0.0) >= ORIENTATION_CHANGE_RAD || impactDecelG >= COLLISION_DECEL_G)
            if (!severe) {
                reject(tNs, RejectReason.NOT_SEVERE)
                return
            }
            state = State.POST_EVENT
            collapseNs = tNs
            event = CrashEvent(triggerNs, trigger!!, peak, saturated, speedBefore, orientationChange)
            return
        }
        if (tNs - triggerNs > CONFIRM_WINDOW_NS) reject(tNs, RejectReason.NO_SPEED_COLLAPSE)
    }

    private fun orientationChange(): Double? {
        val before = downBefore ?: return null
        val after = restDown ?: return null
        return angle(before, after)
    }

    private fun reject(tNs: Long, reason: RejectReason) {
        rejections.add(Rejection(tNs, trigger ?: Trigger.IMPACT, reason))
        state = if (tNs - lastFastNs <= DISARM_AFTER_NS) State.ARMED else State.IDLE
        trigger = null
        highGRun = 0
        freeFallStartNs = Long.MIN_VALUE
        spinStartNs = Long.MIN_VALUE
    }

    private fun angle(a: Vec3, b: Vec3) = acos((a.normalized() dot b.normalized()).coerceIn(-1.0, 1.0))

    companion object {
        const val ARM_SPEED = 4.2 // m/s (15 km/h)
        const val ARM_SUSTAIN_NS = 5_000_000_000L
        const val DISARM_AFTER_NS = 10_000_000_000L
        const val BEFORE_WINDOW_NS = 3_000_000_000L
        const val IMPACT_G = 4.0
        const val IMPACT_SAMPLES = 3
        const val SEVERE_G = 6.0
        const val FREE_FALL_G = 0.3
        const val FREE_FALL_NS = 150_000_000L
        const val TUMBLE_RATE = 4.0 // rad/s
        const val TUMBLE_MIN_S = 0.3
        val TUMBLE_ROTATION_RAD = 60.0 * kotlin.math.PI / 180
        val ORIENTATION_CHANGE_RAD = 45.0 * kotlin.math.PI / 180
        const val COLLISION_DECEL_G = 1.2
        const val COLLAPSE_SPEED = 1.5 // m/s
        const val COLLAPSE_SUSTAIN_NS = 4_000_000_000L
        const val CONFIRM_WINDOW_NS = 10_000_000_000L
        const val NO_RIDING_NS = 15_000_000_000L
        const val RESUME_SPEED = 2.0
    }
}
