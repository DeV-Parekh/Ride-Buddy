package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.Wgs84
import app.ridebuddy.core.math.bearingOf
import app.ridebuddy.core.math.wrapPi
import app.ridebuddy.core.sensor.GnssFix
import kotlin.math.abs
import kotlin.math.sin
import kotlin.math.sqrt

/** A GNSS fix as kept for post-ride analysis. [positionAccepted] = passed the position plausibility gate. */
data class FixRecord(
    val tNs: Long,
    val lat: Double,
    val lon: Double,
    val hAccM: Double?,
    val speedMps: Double?,
    val speedAccMps: Double?,
    val speedAccepted: Boolean,
    val courseRad: Double?,
    val positionAccepted: Boolean,
)

/**
 * GNSS bookkeeping: gaps (CONTRACTS §5.1 `gnssGapS`/`gnssGapCount`), boot→UTC offset (median of the last 30 fixes,
 * CONTRACTS §1.2), and a position plausibility gate that rejects multipath jumps from the route (research
 * pitfall 12). The gate compares each step with the distance travelled according to the speed filter and, at
 * speed, its direction with the Doppler course.
 */
class GnssTracker(initialBootToUtcNs: Long?) {
    val fixes = ArrayList<FixRecord>()
    var lastFix: GnssFix? = null
        private set
    var fixCount = 0
        private set
    var gapS = 0.0
        private set
    var gapCount = 0
        private set
    var longestGapWhileMovingS = 0.0
        private set
    var mock = false
        private set
    var positionRejections = 0
        private set

    private val utcOffsets = ArrayDeque<Long>()
    private var configOffset = initialBootToUtcNs
    private var lastAccepted: FixRecord? = null
    private var distanceAtLastAccepted = 0.0
    private var consecutiveRejections = 0

    // User pauses are not GNSS gaps: paused time since the last fix is excluded from the gap measurement.
    private var pausedAtNs = Long.MIN_VALUE
    private var pausedNsSinceLastFix = 0L

    fun onPause(tNs: Long) {
        if (pausedAtNs == Long.MIN_VALUE) pausedAtNs = tNs
    }

    fun onResume(tNs: Long) {
        if (pausedAtNs == Long.MIN_VALUE) return
        if (lastFix != null) pausedNsSinceLastFix += (tNs - pausedAtNs).coerceAtLeast(0L)
        pausedAtNs = Long.MIN_VALUE
    }

    /**
     * Recording time (ns) since the last fix at [nowNs], excluding user pauses; null before the first fix. This is
     * the age that decides a GNSS gap (CONTRACTS §3.2 cap), whereas [fixAgeS] is the plain age of the last fix.
     */
    fun activeFixAgeNs(nowNs: Long): Long? {
        val last = lastFix ?: return null
        val end = if (pausedAtNs != Long.MIN_VALUE) minOf(nowNs, pausedAtNs) else nowNs
        return end - last.tNs - pausedNsSinceLastFix
    }

    fun bootToUtcNs(): Long? {
        if (utcOffsets.isEmpty()) return configOffset
        return utcOffsets.sorted()[utcOffsets.size / 2]
    }

    /**
     * Register a fix. [travelledM] is the speed-filter distance integral (all motion, not only MOVING) at the fix
     * time; [moving] the motion state. Returns the record.
     */
    fun onFix(fix: GnssFix, travelledM: Double, moving: Boolean, speedAccepted: Boolean): FixRecord {
        if (fix.isMock) mock = true
        utcOffsets.addLast(fix.utcMs * 1_000_000L - fix.tNs)
        if (utcOffsets.size > 30) utcOffsets.removeFirst()
        activeFixAgeNs(fix.tNs)?.let { recordGap(it / 1e9, moving) }
        lastFix = fix
        pausedNsSinceLastFix = 0L
        fixCount++
        val accepted = positionPlausible(fix, travelledM)
        val record = FixRecord(fix.tNs, fix.lat, fix.lon, fix.hAccM, fix.speedMps, fix.speedAccMps, speedAccepted, fix.courseRad, accepted)
        fixes.add(record)
        if (accepted) {
            lastAccepted = record
            distanceAtLastAccepted = travelledM
        }
        return record
    }

    /** Close the ride: a trailing gap after the last fix also counts (a pause at the end does not). */
    fun finish(endNs: Long, moving: Boolean) {
        activeFixAgeNs(endNs)?.let { recordGap(it / 1e9, moving) }
    }

    private fun recordGap(gap: Double, moving: Boolean) {
        if (gap <= GAP_S) return
        gapS += gap
        gapCount++
        if (moving && gap > longestGapWhileMovingS) longestGapWhileMovingS = gap
    }

    fun fixAgeS(nowNs: Long): Double? = lastFix?.let { (nowNs - it.tNs) / 1e9 }

    private fun positionPlausible(fix: GnssFix, travelledM: Double): Boolean {
        if (!fix.lat.isFinite() || !fix.lon.isFinite() || abs(fix.lat) > 90 || abs(fix.lon) > 180) return false
        val prev = lastAccepted ?: return true
        val dtS = (fix.tNs - prev.tNs) / 1e9
        if (dtS > 10.0) {
            consecutiveRejections = 0
            return true // after a long gap there is nothing reliable to compare with
        }
        val (dn, de) = Wgs84.stepNe(prev.lat, prev.lon, fix.lat, fix.lon)
        val chord = sqrt(dn * dn + de * de)
        val path = (travelledM - distanceAtLastAccepted).coerceAtLeast(0.0)
        val sigmaAxis = sqrt(sq((fix.hAccM ?: 10.0) / 1.51) + sq((prev.hAccM ?: 10.0) / 1.51))
        val tolerance = 4.0 * sigmaAxis + 0.1 * path + 3.0
        var ok = abs(chord - path) <= tolerance
        val course = fix.courseRad
        if (ok && course != null && (fix.speedMps ?: 0.0) >= 5.0 && chord > 1.0) {
            val crossTrack = abs(chord * sin(wrapPi(bearingOf(dn, de) - course)))
            ok = crossTrack <= tolerance + 0.1 * chord
        }
        if (ok) {
            consecutiveRejections = 0
            return true
        }
        positionRejections++
        consecutiveRejections++
        if (consecutiveRejections >= MAX_CONSECUTIVE_REJECTIONS) {
            // Persistent disagreement: the reference was probably the outlier. Re-anchor.
            consecutiveRejections = 0
            return true
        }
        return false
    }

    private fun sq(x: Double) = x * x

    companion object {
        const val GAP_S = 3.0
        const val MAX_CONSECUTIVE_REJECTIONS = 8
    }
}
