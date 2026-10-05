package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.Quaternion
import app.ridebuddy.core.math.Vec3
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Placement
import kotlin.math.acos
import kotlin.math.sqrt

/**
 * Classifies where the phone is (research §3.2) from 10 s windows of riding (v ≥ 5 m/s):
 *
 *  - F1, high-frequency vibration level: RMS of the accelerometer content inside each 50 ms tick (above ~10 Hz:
 *    engine orders and road texture). A rigid mount passes engine vibration (2–10 m/s² RMS on a handlebar); soft
 *    tissue and a bag damp it (≈ 0.1–1 m/s²). The absolute level is used, not a share of the total: on a steady
 *    straight the low-frequency content is tiny, so any share is dominated by noise.
 *  - F2, residual rotation on straights: RMS of the horizontal angular rate when the bike neither yaws nor rolls.
 *    A mount barely rotates (< 0.1 rad/s); a thigh or torso sways (≈ 0.15–0.5 rad/s); a backpack swings like a
 *    pendulum (≥ 0.6 rad/s).
 *  - F4, orientation stationarity on straights: angular spread of the down vector in the phone frame
 *    (mount < 1.5°, body 2–6°, bag larger).
 *
 * The thresholds are provisional engineering estimates and must be calibrated on recorded rides. A decision
 * needs 60 s of moving evidence before leaving UNKNOWN and 30 s of consistent contrary evidence to change.
 */
class PlacementDetector(declared: Placement?) {
    var placement: Placement = declared ?: Placement.UNKNOWN
        private set
    private var declaredPrior = declared

    private val evidenceS = mutableMapOf(Placement.MOUNTED to 0.0, Placement.BODY to 0.0, Placement.BAG to 0.0)
    private var contraryClass: Placement? = null
    private var contraryS = 0.0

    // Current window accumulators.
    private var windowS = 0.0
    private var hfVarSum = 0.0
    private var dynTicks = 0
    private var straightRotSq = 0.0
    private var straightDownSum = Vec3.ZERO
    private val straightDowns = ArrayList<Vec3>()
    private var straightTicks = 0

    /** Latest window features, for diagnostics and tests. */
    var lastFeatures: Features? = null
        private set

    data class Features(val hfRmsMps2: Double, val residualRotationRadps: Double?, val downSpreadRad: Double?)

    val confidence: Confidence
        get() {
            if (placement == Placement.UNKNOWN) return Confidence.LOW
            val total = evidenceS.values.sum()
            if (total <= 0.0) return if (declaredPrior != null) Confidence.MEDIUM else Confidence.LOW
            val share = (evidenceS[placement] ?: 0.0) / total
            return when {
                share >= 0.9 && total >= 120.0 -> Confidence.HIGH
                share >= 0.75 -> Confidence.MEDIUM
                else -> Confidence.LOW
            }
        }

    /**
     * Feed one tick while riding at ≥ 5 m/s. [withinTickAccelVar] = summed per-axis variance of the raw accel samples
     * inside the tick; [omegaHorizontal] the bias-corrected angular rate minus its vertical component and the
     * kinematic roll rate; [straight] true on a straight road (slow yaw rate small).
     */
    fun onRidingTick(
        dtS: Double,
        withinTickAccelVar: Double,
        omegaHorizontal: Vec3,
        down: Vec3,
        straight: Boolean,
    ) {
        windowS += dtS
        hfVarSum += withinTickAccelVar
        dynTicks++
        if (straight) {
            straightRotSq += omegaHorizontal.normSq()
            straightDownSum += down
            if (straightDowns.size < MAX_DOWN_SAMPLES) straightDowns.add(down)
            straightTicks++
        }
        if (windowS >= WINDOW_S) closeWindow()
    }

    /** A placement change was detected: forget the current class and restart from UNKNOWN. */
    fun onPlacementChanged() {
        placement = Placement.UNKNOWN
        declaredPrior = null
        for (k in evidenceS.keys) evidenceS[k] = 0.0
        contraryClass = null
        contraryS = 0.0
        resetWindow()
    }

    private fun closeWindow() {
        val hfRms = sqrt(hfVarSum / dynTicks)
        var rot: Double? = null
        var spread: Double? = null
        if (straightTicks >= MIN_STRAIGHT_TICKS) {
            rot = sqrt(straightRotSq / straightTicks)
            val meanDown = straightDownSum.normalized()
            spread = sqrt(straightDowns.sumOf { val a = acos((it dot meanDown).coerceIn(-1.0, 1.0)); a * a } / straightDowns.size)
        }
        lastFeatures = Features(hfRms, rot, spread)
        classify(hfRms, rot, spread)?.let { addEvidence(it, windowS) }
        resetWindow()
    }

    private fun classify(hfRms: Double, rot: Double?, spread: Double?): Placement? {
        if (rot == null || spread == null) return if (hfRms >= STRONG_VIBRATION_RMS) Placement.MOUNTED else null
        // Strong engine vibration is the most specific mount signature, so it counts twice; lane changes and lean
        // adjustments on a "straight" can inflate the rotation and spread of a mounted phone.
        var mountedVotes = 0
        if (hfRms >= STRONG_VIBRATION_RMS) mountedVotes += 2 else if (hfRms >= MOUNTED_MIN_VIBRATION_RMS) mountedVotes++
        if (rot <= MOUNTED_MAX_ROTATION) mountedVotes++
        if (spread <= MOUNTED_MAX_SPREAD) mountedVotes++
        return when {
            mountedVotes >= 2 -> Placement.MOUNTED
            rot >= BAG_ROTATION || spread >= BAG_SPREAD && rot >= BAG_MIN_ROTATION_WITH_SPREAD -> Placement.BAG
            else -> Placement.BODY
        }
    }

    private fun addEvidence(cls: Placement, seconds: Double) {
        evidenceS[cls] = (evidenceS[cls] ?: 0.0) + seconds
        if (placement == Placement.UNKNOWN) {
            val total = evidenceS.values.sum()
            val best = evidenceS.maxBy { it.value }
            if (total >= LEAVE_UNKNOWN_S && best.value / total >= 0.7) placement = best.key
            return
        }
        if (cls == placement) {
            contraryClass = null
            contraryS = 0.0
            return
        }
        if (cls == contraryClass) contraryS += seconds else {
            contraryClass = cls
            contraryS = seconds
        }
        // A user declaration is a strong prior: overturning it takes as much evidence as leaving UNKNOWN.
        val required = if (placement == declaredPrior) LEAVE_UNKNOWN_S else CHANGE_AFTER_S
        if (contraryS >= required) {
            placement = cls
            declaredPrior = null
            for (k in evidenceS.keys) if (k != cls) evidenceS[k] = evidenceS.getValue(k) * 0.25
            contraryClass = null
            contraryS = 0.0
        }
    }

    private fun resetWindow() {
        windowS = 0.0
        hfVarSum = 0.0
        dynTicks = 0
        straightRotSq = 0.0
        straightDownSum = Vec3.ZERO
        straightDowns.clear()
        straightTicks = 0
    }

    companion object {
        const val WINDOW_S = 10.0
        const val LEAVE_UNKNOWN_S = 60.0
        const val CHANGE_AFTER_S = 30.0
        const val STRONG_VIBRATION_RMS = 1.2 // m/s² (estimate)
        const val MOUNTED_MIN_VIBRATION_RMS = 0.9 // m/s² (estimate)
        const val MOUNTED_MAX_ROTATION = 0.1 // rad/s (estimate)
        val MOUNTED_MAX_SPREAD = 1.5 * kotlin.math.PI / 180 // rad (estimate)
        const val BAG_ROTATION = 0.6 // rad/s (estimate)
        val BAG_SPREAD = 10.0 * kotlin.math.PI / 180 // rad (estimate)
        const val BAG_MIN_ROTATION_WITH_SPREAD = 0.4 // rad/s (estimate)
        private const val MIN_STRAIGHT_TICKS = 40
        private const val MAX_DOWN_SAMPLES = 400
    }
}

/**
 * Detects a change of the phone's placement (research §3.2) with two independent criteria:
 *
 *  - rotation: the phone's rotation *relative to the bike* — the gyro rate minus the bike's yaw about the vertical
 *    and its roll about the forward axis — composed over the last 3 s exceeds 40° and stays above it for 0.5 s.
 *    Moving the phone between pockets or onto a mount turns it by tens of degrees; pocket sway is a few degrees and a
 *    head check returns within ≈ 0.6 s;
 *  - orientation: the down vector in the phone frame, measured in "reference" states where the bike is upright
 *    (straight and steady, or stopped), jumps by more than 25° between two reference states. Leaning in corners
 *    rotates d̂ too, so corners are never compared directly. This catches changes the gyro missed (e.g. during an
 *    IMU gap).
 */
class PlacementChangeDetector {
    private val window = ArrayDeque<Pair<Double, Quaternion>>()
    private var windowS = 0.0
    private var aboveS = 0.0

    /**
     * Feed the rotation of the phone relative to the bike over one tick: [residualRadps] = ω − ψ̇·d̂ − φ̇·x̂ (phone frame).
     * Returns true when a placement change is detected.
     */
    fun onRotation(dtS: Double, residualRadps: Vec3): Boolean {
        window.addLast(Pair(dtS, Quaternion.exp(residualRadps * dtS)))
        windowS += dtS
        while (windowS > ROTATION_WINDOW_S && window.size > 1) windowS -= window.removeFirst().first
        var q = Quaternion.IDENTITY
        for ((_, step) in window) q = q * step
        aboveS = if (q.normalized().angle() > ROTATION_THRESHOLD_RAD) aboveS + dtS else 0.0
        if (aboveS < ROTATION_HOLD_S) return false
        resetRotation()
        reference = null
        smoothed = null
        stableS = 0.0
        changes++
        return true
    }

    private fun resetRotation() {
        window.clear()
        windowS = 0.0
        aboveS = 0.0
    }

    private var reference: Vec3? = null
    private var smoothed: Vec3? = null
    private var stableS = 0.0

    var changes = 0
        private set

    /** Returns true when a placement change is detected on this tick. */
    fun onTick(dtS: Double, down: Vec3, uprightReference: Boolean): Boolean {
        if (!uprightReference) {
            stableS = 0.0
            smoothed = null
            return false
        }
        val s = smoothed
        smoothed = if (s == null) down else (s * (1 - SMOOTH) + down * SMOOTH).normalized()
        stableS += dtS
        if (stableS < STABLE_S) return false
        val current = smoothed!!
        val ref = reference
        if (ref == null) {
            reference = current
            return false
        }
        val angle = acos((ref dot current).coerceIn(-1.0, 1.0))
        if (angle > THRESHOLD_RAD) {
            reference = current
            changes++
            return true
        }
        // Follow slow drift (rider shifting) without accumulating it into a false step.
        reference = (ref * (1 - FOLLOW) + current * FOLLOW).normalized()
        return false
    }

    fun reset() {
        reference = null
        smoothed = null
        stableS = 0.0
        resetRotation()
    }

    companion object {
        val THRESHOLD_RAD = 25.0 * kotlin.math.PI / 180
        const val ROTATION_WINDOW_S = 3.0
        val ROTATION_THRESHOLD_RAD = 40.0 * kotlin.math.PI / 180
        const val ROTATION_HOLD_S = 0.5
        private const val STABLE_S = 0.5
        private const val SMOOTH = 0.2
        private const val FOLLOW = 0.01
    }
}
