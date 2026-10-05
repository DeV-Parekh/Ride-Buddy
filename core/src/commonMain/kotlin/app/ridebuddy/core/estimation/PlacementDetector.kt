package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.Vec3
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Placement
import kotlin.math.acos
import kotlin.math.sqrt

/**
 * Classifies where the phone is (research §3.2) from 10 s windows of riding (v ≥ 5 m/s):
 *
 *  - F1, high-frequency vibration share: within-tick accel variance (content above ~10 Hz: engine and road
 *    vibration) over total dynamic variance. A rigid mount passes engine vibration; soft tissue damps it.
 *  - F2, residual rotation on straights: RMS of the horizontal angular rate when the bike neither yaws nor rolls.
 *    A mount barely rotates; a thigh or torso sways; a backpack swings like a pendulum.
 *  - F4, orientation stationarity on straights: angular spread of the down vector in the phone frame.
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
    private var lfSum = Vec3.ZERO
    private var lfSqSum = 0.0
    private var dynTicks = 0
    private var straightRotSq = 0.0
    private var straightDownSum = Vec3.ZERO
    private val straightDowns = ArrayList<Vec3>()
    private var straightTicks = 0

    /** Latest window features, for diagnostics and tests. */
    var lastFeatures: Features? = null
        private set

    data class Features(val hfShare: Double, val residualRotationRadps: Double?, val downSpreadRad: Double?)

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
     * inside the tick; [meanAccel] the tick-mean specific force; [omegaHorizontal] the bias-corrected angular rate
     * minus its vertical component; [straight] true when |ψ̇| and lean rate are small.
     */
    fun onRidingTick(
        dtS: Double,
        withinTickAccelVar: Double,
        meanAccel: Vec3,
        omegaHorizontal: Vec3,
        down: Vec3,
        straight: Boolean,
    ) {
        windowS += dtS
        hfVarSum += withinTickAccelVar
        lfSum += meanAccel
        lfSqSum += meanAccel.normSq()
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
        val n = dynTicks.toDouble()
        val hf = hfVarSum / n
        val meanF = lfSum / n
        val lf = (lfSqSum / n - meanF.normSq()).coerceAtLeast(0.0)
        val hfShare = if (hf + lf > 0) hf / (hf + lf) else 0.0
        var rot: Double? = null
        var spread: Double? = null
        if (straightTicks >= MIN_STRAIGHT_TICKS) {
            rot = sqrt(straightRotSq / straightTicks)
            val meanDown = straightDownSum.normalized()
            spread = sqrt(straightDowns.sumOf { val a = acos((it dot meanDown).coerceIn(-1.0, 1.0)); a * a } / straightDowns.size)
        }
        lastFeatures = Features(hfShare, rot, spread)
        classify(hfShare, rot, spread)?.let { addEvidence(it, windowS) }
        resetWindow()
    }

    private fun classify(hfShare: Double, rot: Double?, spread: Double?): Placement? {
        if (rot == null || spread == null) {
            return when {
                hfShare >= 0.8 -> Placement.MOUNTED
                hfShare <= 0.3 -> Placement.BODY
                else -> null
            }
        }
        if (rot >= BAG_ROTATION && hfShare < 0.4) return Placement.BAG
        var mountedVotes = 0
        if (hfShare >= 0.6) mountedVotes++
        if (rot <= MOUNTED_MAX_ROTATION) mountedVotes++
        if (spread <= MOUNTED_MAX_SPREAD) mountedVotes++
        return if (mountedVotes >= 2) Placement.MOUNTED else Placement.BODY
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
        lfSum = Vec3.ZERO
        lfSqSum = 0.0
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
        const val MOUNTED_MAX_ROTATION = 0.06 // rad/s (estimate)
        val MOUNTED_MAX_SPREAD = 1.0 * kotlin.math.PI / 180 // rad (estimate)
        const val BAG_ROTATION = 0.25 // rad/s (estimate)
        private const val MIN_STRAIGHT_TICKS = 40
        private const val MAX_DOWN_SAMPLES = 400
    }
}

/**
 * Detects a step change of the phone's placement (research §3.2): the down vector in the phone frame, measured in
 * "reference" states where the bike is upright (straight and steady, or stopped), jumps by more than 25° between
 * two reference states. Leaning in corners rotates d̂ too, so corners are never compared directly.
 */
class PlacementChangeDetector {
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
    }

    companion object {
        val THRESHOLD_RAD = 25.0 * kotlin.math.PI / 180
        private const val STABLE_S = 0.5
        private const val SMOOTH = 0.2
        private const val FOLLOW = 0.01
    }
}
