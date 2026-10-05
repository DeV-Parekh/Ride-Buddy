package app.ridebuddy.core.events

import app.ridebuddy.core.model.CornerPhase
import app.ridebuddy.core.model.LiveCorner
import app.ridebuddy.core.model.TurnDirection
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sign

/**
 * Causal corner state machine for LiveMetrics (research §6.2, live thresholds). The post-ride analysis refines
 * entry/apex/exit with zero-phase signals; this tracker only answers "is a corner in progress, and which phase".
 *
 * Start: |a_lat| ≥ 1.0 m/s², |ψ̇| ≥ 0.05 rad/s and v ≥ 3 m/s held for 0.3 s. End: |a_lat| < 0.6 m/s² for 0.3 s,
 * or ψ̇ changes sign (an S-bend starts a new corner). A finished interval counts as a corner only when the
 * heading change reaches 0.35 rad (CONTRACTS §5.2), so lane changes are not counted.
 */
class LiveCornerTracker {
    private var candidateS = 0.0
    private var candidateSign = 0.0
    private var active = false
    private var sign = 0.0
    private var quietS = 0.0
    private var headingChange = 0.0
    private var maxCurvature = 0.0
    private var phase = CornerPhase.ENTRY

    var completedCount = 0
        private set

    val current: LiveCorner?
        get() = if (active && abs(headingChange) >= MIN_HEADING_FOR_DISPLAY) {
            LiveCorner(completedCount, if (sign > 0) TurnDirection.RIGHT else TurnDirection.LEFT, phase)
        } else {
            null
        }

    val inCorner get() = active

    fun onTick(dtS: Double, speedMps: Double, yawRate: Double, latAccel: Double) {
        val turning = abs(latAccel) >= START_LAT && abs(yawRate) >= START_YAW && speedMps >= START_SPEED
        if (!active) {
            if (turning && (candidateSign == 0.0 || sign(yawRate) == candidateSign)) {
                candidateSign = sign(yawRate)
                candidateS += dtS
                headingChange += yawRate * dtS
                if (candidateS >= HOLD_S) begin(candidateSign)
            } else {
                candidateS = 0.0
                candidateSign = 0.0
                headingChange = 0.0
            }
            return
        }
        headingChange += yawRate * dtS
        val curvature = abs(yawRate) / max(speedMps, 1.0)
        if (curvature > maxCurvature) maxCurvature = curvature
        updatePhase(curvature)
        val signFlip = sign(yawRate) == -sign && abs(yawRate) >= START_YAW && abs(latAccel) >= START_LAT
        if (abs(latAccel) < END_LAT) quietS += dtS else quietS = 0.0
        if (quietS >= HOLD_S || signFlip) {
            finish()
            if (signFlip) {
                candidateSign = sign(yawRate)
                candidateS = dtS
                headingChange = yawRate * dtS
            }
        }
    }

    /** ENTRY until curvature stops rising (falls 5 % below its peak), APEX until it is 20 % below, then EXIT. */
    private fun updatePhase(curvature: Double) {
        when (phase) {
            CornerPhase.ENTRY -> if (curvature < 0.95 * maxCurvature) phase = CornerPhase.APEX
            CornerPhase.APEX -> if (curvature < 0.8 * maxCurvature) phase = CornerPhase.EXIT
            CornerPhase.EXIT -> Unit
        }
    }

    private fun begin(s: Double) {
        active = true
        sign = s
        quietS = 0.0
        maxCurvature = 0.0
        phase = CornerPhase.ENTRY
    }

    private fun finish() {
        if (abs(headingChange) >= MIN_HEADING_RAD) completedCount++
        active = false
        candidateS = 0.0
        candidateSign = 0.0
        headingChange = 0.0
    }

    companion object {
        const val START_LAT = 1.0
        const val START_YAW = 0.05
        const val START_SPEED = 3.0
        const val END_LAT = 0.6
        const val HOLD_S = 0.3
        const val MIN_HEADING_RAD = 0.35
        private const val MIN_HEADING_FOR_DISPLAY = 0.1
    }
}

/** Causal braking state for LiveMetrics: active when longAccel ≤ −1.0 m/s² held 0.3 s; ends above −0.3 m/s². */
class LiveBrakingTracker {
    private var belowS = 0.0
    var active = false
        private set

    fun onTick(dtS: Double, longAccel: Double?) {
        if (longAccel == null) {
            belowS = 0.0
            active = false
            return
        }
        if (longAccel <= START) belowS += dtS else belowS = 0.0
        if (!active && belowS >= HOLD_S) active = true
        if (active && longAccel > END) active = false
    }

    companion object {
        const val START = -1.0
        const val END = -0.3
        const val HOLD_S = 0.3
    }
}
