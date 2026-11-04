package app.ridebuddy.core.estimation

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

    /** One closed window: its features, the class it voted for (null = no vote) and the placement after it. */
    data class WindowRecord(val ridingS: Double, val features: Features, val vote: Placement?, val placementAfter: Placement)

    /** Closed windows, oldest first, at most [MAX_WINDOW_LOG] (≈ 5.5 h of riding); for diagnostics and field analysis. */
    val windowLog: List<WindowRecord> get() = log
    private val log = ArrayList<WindowRecord>()
    private var ridingS = 0.0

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
        ridingS += dtS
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
        val features = Features(hfRms, rot, spread)
        lastFeatures = features
        val vote = classify(hfRms, rot, spread)
        vote?.let { addEvidence(it, windowS) }
        if (log.size < MAX_WINDOW_LOG) log.add(WindowRecord(ridingS, features, vote, placement))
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
        const val MAX_WINDOW_LOG = 2000
    }
}

/**
 * Detects a change of the phone's placement (research §3.2) with two independent criteria, both on orientations
 * averaged over ≈ 1 s so that a backpack swinging like a pendulum (0.6–1.2 Hz, ±15°) or a head check (out and back
 * in ≈ 0.6 s) does not count:
 *
 *  - rotation: the tilt-changing rotation of the phone relative to the bike — the horizontal gyro rate minus the
 *    bike's kinematic roll rate about the forward axis — accumulated as a rotation vector; the mean over the newest
 *    second differs from the mean over the second 4–5 s earlier by more than 40° for 0.5 s, with the bike upright in
 *    both seconds (so roll-in and roll-out cancel). Moving the phone between pockets or onto a mount tilts it by tens
 *    of degrees for good. Rotation about the vertical is indistinguishable from the bike yawing with the phone's gyro
 *    alone; a pure twist in the pocket is absorbed by the forward-axis regression's forgetting instead;
 *  - orientation: the down vector in the phone frame, smoothed over ≈ 1.5 s in "reference" states where the bike is
 *    upright (straight and steady, or stopped), differs by more than 25° between two reference states. Leaning in
 *    corners rotates d̂ too, so corners are never compared directly. This catches changes the gyro missed (e.g.
 *    during an IMU gap).
 */
class PlacementChangeDetector {
    private class Entry(val ageBaseS: Double, val cumulative: Vec3, val upright: Boolean)

    private val window = ArrayDeque<Entry>()
    private var clockS = 0.0
    private var cumulative = Vec3.ZERO
    private var aboveS = 0.0

    private var reference: Vec3? = null
    private var smoothed: Vec3? = null
    private var stableS = 0.0

    var changes = 0
        private set

    /** Changes found by the rotation and by the orientation criterion (diagnostics). */
    var rotationChanges = 0
        private set
    var orientationChanges = 0
        private set

    /** Last evaluated rotation between the averaged ends of the window (rad); NaN when not evaluated (diagnostics). */
    var lastRotationRad = Double.NaN
        private set

    /**
     * Feed the tilt-changing rotation of the phone relative to the bike over one tick: [residualRadps] = ω_h − x̂·φ̇
     * (horizontal angular rate minus the bike's roll rate, phone frame); [upright] = the bike is not leaned.
     * Returns true when a placement change is detected.
     */
    fun onRotation(dtS: Double, residualRadps: Vec3, upright: Boolean): Boolean {
        clockS += dtS
        cumulative += residualRadps * dtS
        window.addLast(Entry(clockS, cumulative, upright))
        while (window.isNotEmpty() && clockS - window.first().ageBaseS > ROTATION_WINDOW_S) window.removeFirst()
        if (window.isEmpty() || clockS - window.first().ageBaseS < ROTATION_WINDOW_S - 0.1) return false
        val oldSecond: (Entry) -> Boolean = { clockS - it.ageBaseS >= ROTATION_WINDOW_S - AVERAGE_S }
        val newSecond: (Entry) -> Boolean = { clockS - it.ageBaseS <= AVERAGE_S }
        // Compare only upright ends: the bike's roll-in and roll-out cancel between them, so an imperfect removal of
        // the bike's roll cannot accumulate into a false change.
        if (window.any { (oldSecond(it) || newSecond(it)) && !it.upright }) {
            aboveS = 0.0
            lastRotationRad = Double.NaN
            return false
        }
        val old = mean(oldSecond)
        val new = mean(newSecond)
        lastRotationRad = if (old != null && new != null) (new - old).norm() else Double.NaN
        aboveS = if (lastRotationRad > ROTATION_THRESHOLD_RAD) aboveS + dtS else 0.0
        if (aboveS < ROTATION_HOLD_S) return false
        resetRotation()
        reference = null
        smoothed = null
        stableS = 0.0
        changes++
        rotationChanges++
        return true
    }

    private fun mean(select: (Entry) -> Boolean): Vec3? {
        var sum = Vec3.ZERO
        var n = 0
        for (e in window) if (select(e)) {
            sum += e.cumulative
            n++
        }
        return if (n == 0) null else sum / n.toDouble()
    }

    private fun resetRotation() {
        window.clear()
        cumulative = Vec3.ZERO
        aboveS = 0.0
    }

    /** Orientation criterion; returns true when a placement change is detected on this tick. */
    fun onTick(dtS: Double, down: Vec3, uprightReference: Boolean): Boolean {
        if (!uprightReference) {
            stableS = 0.0
            smoothed = null
            return false
        }
        val s = smoothed
        val a = (dtS / SMOOTH_TAU_S).coerceAtMost(1.0)
        smoothed = if (s == null) down else (s * (1 - a) + down * a).normalized()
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
            orientationChanges++
            resetRotation()
            return true
        }
        // Follow slow drift (rider shifting) without accumulating it into a false step.
        val f = (dtS / FOLLOW_TAU_S).coerceAtMost(1.0)
        reference = (ref * (1 - f) + current * f).normalized()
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
        const val ROTATION_WINDOW_S = 5.0 // brackets a move of up to ≈ 3 s with an averaged second on each side
        const val AVERAGE_S = 1.0
        val ROTATION_THRESHOLD_RAD = 40.0 * kotlin.math.PI / 180
        const val ROTATION_HOLD_S = 0.5
        private const val STABLE_S = 2.0
        private const val SMOOTH_TAU_S = 1.5
        private const val FOLLOW_TAU_S = 5.0
    }
}
