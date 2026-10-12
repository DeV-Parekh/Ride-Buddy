package app.ridebuddy.core.estimation

import app.ridebuddy.core.model.MotionState
import kotlin.math.max

/**
 * MOVING/STOPPED state (CONTRACTS §4): STOPPED when speed < 0.5 m/s for ≥ 3 s; MOVING again once speed holds
 * ≥ 1.0 m/s for 2 s, or at once at ≥ 2.0 m/s. The hold keeps Doppler noise spikes at a standstill from counting as
 * riding (audit H5); the held seconds are then credited as moving, so a real start loses no time.
 * Walking with the phone (steps detected at < 2.5 m/s) does not count as riding (research §3.2, F5).
 */
class MotionTracker {
    var state = MotionState.STOPPED
        private set
    private var slowS = 0.0
    private var fastS = 0.0
    var movingTimeS = 0.0
        private set
    var stoppedTimeS = 0.0
        private set

    /** Back to STOPPED without touching the accumulated times (a pause breaks the chain). */
    fun reset() {
        state = MotionState.STOPPED
        slowS = 0.0
        fastS = 0.0
    }

    /**
     * [stopSpeed]: below it for [STOP_HOLD_S] means stopped. A receiver reports |v + noise|, so at rest a noisy
     * Doppler speed averages ≈ 0.8σ; callers pass [stopSpeedFor] σ so standstill noise is not riding (audit H5).
     */
    fun onTick(dtS: Double, speedMps: Double, walking: Boolean, stopSpeed: Double = STOP_SPEED) {
        when (state) {
            MotionState.STOPPED -> {
                if (speedMps >= MOVE_SPEED && !walking) fastS += dtS else fastS = 0.0
                if (!walking && (speedMps >= MOVE_NOW_SPEED || fastS >= MOVE_HOLD_S - EPS)) {
                    state = MotionState.MOVING
                    slowS = 0.0
                    // The hold so far was riding: move it from stopped to moving time (this tick is added below).
                    val credit = max(0.0, fastS - dtS)
                    stoppedTimeS -= credit
                    movingTimeS += credit
                    fastS = 0.0
                }
            }
            MotionState.MOVING -> {
                if (speedMps < stopSpeed || walking) slowS += dtS else slowS = 0.0
                if (slowS >= STOP_HOLD_S - EPS || walking && slowS >= WALK_HOLD_S - EPS) state = MotionState.STOPPED
            }
        }
        if (state == MotionState.MOVING) movingTimeS += dtS else stoppedTimeS += dtS
    }

    companion object {
        /** max(0.5, 1.2σ) with σ capped at 0.8 m/s, so a 1.2 m/s crawl always stays MOVING. */
        fun stopSpeedFor(dopplerSigma: Double): Double = max(STOP_SPEED, 1.2 * dopplerSigma.coerceIn(0.0, 0.8))
        const val STOP_SPEED = 0.5
        const val MOVE_SPEED = 1.0
        const val MOVE_HOLD_S = 2.0
        const val MOVE_NOW_SPEED = 2.0
        const val STOP_HOLD_S = 3.0
        const val WALK_HOLD_S = 4.0
        private const val EPS = 1e-6 // tick durations accumulate rounding error
    }
}

/**
 * Detects walking (the rider carrying the phone off the bike): a sustained 1.4–2.5 Hz step rhythm shows as a
 * large variance of the specific-force magnitude at low speed. Evaluated over 4 s windows.
 */
class WalkingDetector {
    private val window = ArrayDeque<Double>()
    private var windowS = 0.0
    private var dtS = 0.05

    var walking = false
        private set

    fun onTick(dt: Double, accelMagnitude: Double?, speedMps: Double) {
        dtS = dt
        if (accelMagnitude == null) return
        window.addLast(accelMagnitude)
        while (window.size * dtS > WINDOW_S) window.removeFirst()
        windowS = window.size * dtS
        if (windowS < WINDOW_S * 0.9 || speedMps >= MAX_WALK_SPEED) {
            walking = false
            return
        }
        val mean = window.sum() / window.size
        val sd = kotlin.math.sqrt(window.sumOf { (it - mean) * (it - mean) } / window.size)
        walking = sd >= STEP_SD
    }

    companion object {
        const val WINDOW_S = 4.0
        const val MAX_WALK_SPEED = 2.5
        const val STEP_SD = 1.5 // m/s², std of |f| at 20 Hz while walking (estimate; typical 2–4 m/s²)
    }
}
