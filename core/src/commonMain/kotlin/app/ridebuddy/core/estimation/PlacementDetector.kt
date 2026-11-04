package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.Vec3
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Placement
import kotlin.math.acos
import kotlin.math.sqrt

/**
 * Classifies where the phone is (research §3.2, docs/research/field-test-1.md) from 10 s windows of riding (v ≥ 5 m/s):
 *
 *  - F2, residual rotation on straights: median |ω_h| of the horizontal angular rate (tick means, so engine vibration
 *    above ≈ 20 Hz averages out) minus the bike's kinematic roll rate, over ticks on a straight road. Medians, because
 *    a straight still holds the first tenths of a second of each turn-in, where a mount rolls with the bike. A rigid
 *    mount rotates only with the chassis; a thigh pocket sways and resonates (field test 1: 0.070–0.25 rad/s, median
 *    0.10, most energy at 5–10 Hz, the seated body's vertical resonance); a backpack swings like a pendulum.
 *  - F4, orientation stationarity on straights: median angle of the down vector (phone frame) from its median
 *    direction. Not specific on its own: a thigh pressed on a commuter's tank gave 0.5–2.4°, median 0.9°.
 *  - F1, high-frequency vibration (RMS of the accelerometer inside each 50 ms tick) is computed for diagnostics but
 *    does **not** vote (v0.3.2): it depends on the engine and on how hard the legs grip the tank. A 113 cc single
 *    gave 1.2–3.4 m/s² through the rider's thigh, as much as a handlebar mount (field test 1).
 *
 * A MOUNTED vote needs rigidity evidence: F2 ≤ 0.04 rad/s **and** F4 ≤ 1.5° on the same window. A window without
 * straight riding does not vote. A user declaration is overturned only by "clear" contrary windows (a mount: F2 ≤
 * 0.025 rad/s and F4 ≤ 1.0°; a body: F2 ≥ 0.08 rad/s or F4 ≥ 3°; a bag: its own thresholds) for 60 s in a row, so
 * the declaration wins while the evidence is ambiguous. Misreading a pocket as a mount makes lean and acceleration look
 * more certain than they are; the reverse only widens the error bars, so ambiguity resolves towards BODY.
 *
 * The mount threshold has a 43 % margin below the field pocket minimum (0.070 rad/s over 38 windows). No mount has
 * been recorded yet: its side is from simulation (≤ 0.03 rad/s with chassis micro-motion) and must be checked on the
 * first mounted field ride. A decision needs 60 s of moving evidence before leaving UNKNOWN and 30 s of consistent
 * contrary evidence to change (60 s against a declaration).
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
    private val straightRates = ArrayList<Double>()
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
            if (straightRates.size < MAX_DOWN_SAMPLES) straightRates.add(omegaHorizontal.norm())
            if (straightDowns.size < MAX_DOWN_SAMPLES) straightDowns.add(down)
            straightTicks++
        }
        if (windowS >= WINDOW_S) closeWindow()
    }

    /**
     * A placement change was detected: forget the evidence. Before any riding (less than one window at ≥ 5 m/s since
     * the start) the change is the phone being stowed where the rider declared it (field test 1: both rides were
     * started in the hand and pocketed while standing), so a declaration is kept; otherwise the class restarts from
     * UNKNOWN. Returns true when the change came before riding.
     */
    fun onPlacementChanged(): Boolean {
        val beforeRiding = ridingS < WINDOW_S
        if (!beforeRiding || declaredPrior == null) {
            placement = Placement.UNKNOWN
            declaredPrior = null
        }
        for (k in evidenceS.keys) evidenceS[k] = 0.0
        contraryClass = null
        contraryS = 0.0
        resetWindow()
        return beforeRiding
    }

    private fun closeWindow() {
        val hfRms = sqrt(hfVarSum / dynTicks)
        var rot: Double? = null
        var spread: Double? = null
        if (straightTicks >= MIN_STRAIGHT_TICKS) {
            // Medians, not RMS (v0.3.2): a "straight" still contains the first tenths of a second of each turn-in,
            // where a mount rolls with the bike at up to 0.5 rad/s; a sway or a resonance is present all the time.
            rot = median(straightRates)
            val ref = Vec3(median(straightDowns.map { it.x }), median(straightDowns.map { it.y }), median(straightDowns.map { it.z })).normalized()
            spread = median(straightDowns.map { acos((it dot ref).coerceIn(-1.0, 1.0)) })
        }
        val features = Features(hfRms, rot, spread)
        lastFeatures = features
        val vote = classify(rot, spread)
        vote?.let { addEvidence(it, windowS) }
        if (log.size < MAX_WINDOW_LOG) log.add(WindowRecord(ridingS, features, vote?.placement, placement))
        resetWindow()
    }

    /** A window's vote; [clear] = strong enough to count against a user declaration. */
    data class Vote(val placement: Placement, val clear: Boolean)

    private fun classify(rot: Double?, spread: Double?): Vote? {
        // Without straight riding there is no rigidity evidence; vibration alone is not a placement signature.
        if (rot == null || spread == null) return null
        return when {
            rot >= BAG_ROTATION || spread >= BAG_SPREAD && rot >= BAG_MIN_ROTATION_WITH_SPREAD -> Vote(Placement.BAG, true)
            rot <= MOUNTED_MAX_ROTATION && spread <= MOUNTED_MAX_SPREAD ->
                Vote(Placement.MOUNTED, rot <= CLEAR_MOUNT_ROTATION && spread <= CLEAR_MOUNT_SPREAD)
            else -> Vote(Placement.BODY, rot >= CLEAR_BODY_ROTATION || spread >= CLEAR_BODY_SPREAD)
        }
    }

    private fun addEvidence(vote: Vote, seconds: Double) {
        val cls = vote.placement
        // Against a standing declaration only clear windows count; ambiguous ones neither add nor reset.
        if (placement == declaredPrior && cls != placement && !vote.clear) return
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
        // A user declaration is a strong prior: overturning it takes as much clear evidence as leaving UNKNOWN.
        val required = if (placement == declaredPrior) LEAVE_UNKNOWN_S else CHANGE_AFTER_S
        if (contraryS >= required) {
            placement = cls
            declaredPrior = null
            for (k in evidenceS.keys) if (k != cls) evidenceS[k] = evidenceS.getValue(k) * 0.25
            contraryClass = null
            contraryS = 0.0
        }
    }

    private fun median(x: List<Double>): Double {
        val sorted = x.sorted()
        val m = sorted.size / 2
        return if (sorted.size % 2 == 1) sorted[m] else 0.5 * (sorted[m - 1] + sorted[m])
    }

    private fun resetWindow() {
        windowS = 0.0
        hfVarSum = 0.0
        dynTicks = 0
        straightRates.clear()
        straightDowns.clear()
        straightTicks = 0
    }

    companion object {
        const val WINDOW_S = 10.0
        const val LEAVE_UNKNOWN_S = 60.0
        const val CHANGE_AFTER_S = 30.0
        /** Rigidity for a MOUNTED vote: median |ω_h| (v0.3.2; was an RMS ≤ 0.1 rad/s or vibration). */
        const val MOUNTED_MAX_ROTATION = 0.04 // rad/s
        val MOUNTED_MAX_SPREAD = 1.5 * kotlin.math.PI / 180 // rad (estimate)
        /** Clear rigidity, needed to overturn a BODY/BAG declaration. */
        const val CLEAR_MOUNT_ROTATION = 0.025 // rad/s
        val CLEAR_MOUNT_SPREAD = 1.0 * kotlin.math.PI / 180 // rad
        /** Clear non-rigidity, needed to overturn a MOUNTED declaration (field pocket median 0.10 rad/s). */
        const val CLEAR_BODY_ROTATION = 0.08 // rad/s
        val CLEAR_BODY_SPREAD = 3.0 * kotlin.math.PI / 180 // rad
        const val BAG_ROTATION = 0.55 // rad/s, median (sim: thigh ≤ 0.47, bag ≥ 0.66)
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
 *    upright (steady straight riding; v0.3.2: no longer stops, where a pocket tilts with the leg as a foot goes
 *    down), differs by more than 25° between two reference states. Leaning in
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

    /** Angle of the last change found by the orientation criterion (rad; diagnostics). */
    var lastOrientationChangeRad = Double.NaN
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
            lastOrientationChangeRad = angle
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
