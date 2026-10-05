package app.ridebuddy.core.estimation

import app.ridebuddy.core.model.MotionState

/**
 * MOVING/STOPPED state (CONTRACTS §4): STOPPED when speed < 0.5 m/s for ≥ 3 s, MOVING again at ≥ 1.0 m/s.
 * Walking with the phone (steps detected at < 2.5 m/s) does not count as riding (research §3.2, F5).
 */
class MotionTracker {
    var state = MotionState.STOPPED
        private set
    private var slowS = 0.0
    var movingTimeS = 0.0
        private set
    var stoppedTimeS = 0.0
        private set

    fun onTick(dtS: Double, speedMps: Double, walking: Boolean) {
        when (state) {
            MotionState.STOPPED -> if (speedMps >= MOVE_SPEED && !walking) {
                state = MotionState.MOVING
                slowS = 0.0
            }
            MotionState.MOVING -> {
                if (speedMps < STOP_SPEED || walking) slowS += dtS else slowS = 0.0
                if (slowS >= STOP_HOLD_S - EPS || walking && slowS >= WALK_HOLD_S - EPS) state = MotionState.STOPPED
            }
        }
        if (state == MotionState.MOVING) movingTimeS += dtS else stoppedTimeS += dtS
    }

    companion object {
        const val STOP_SPEED = 0.5
        const val MOVE_SPEED = 1.0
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
