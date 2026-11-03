package app.ridebuddy.engine.logic

/**
 * Edge-triggered warnings (PHASE2_PLAN §1.3, §1.9): a condition warning is sent when it is raised (or its severity
 * changes) and once more with `severity: info, details.cleared: true` when it ends; one-shot warnings are sent as they
 * happen. A code is never sent more than once per [minIntervalMs] (a flapping condition is re-sent when it settles).
 */
class WarningGate(private val minIntervalMs: Long = 30_000) {
    private val active = HashMap<WarningCode, Severity>()
    private val lastSentMs = HashMap<WarningCode, Long>()

    fun isActive(code: WarningCode): Boolean = code in active

    /** Raise or update a condition. Returns the event to send, or null (unchanged or rate-limited). */
    fun raise(code: WarningCode, severity: Severity, rideId: String?, nowUtcMs: Long, details: Map<String, Any?> = emptyMap()): WarningEvent? {
        if (active[code] == severity) return null
        val escalation = active[code]?.let { severity.ordinal > it.ordinal } ?: false
        if (!escalation && !allowed(code, nowUtcMs)) return null
        active[code] = severity
        lastSentMs[code] = nowUtcMs
        return WarningEvent(code, severity, rideId, nowUtcMs, details)
    }

    /** End a condition; returns the "cleared" event, or null when it was not active. */
    fun clear(code: WarningCode, rideId: String?, nowUtcMs: Long, details: Map<String, Any?> = emptyMap()): WarningEvent? {
        active.remove(code) ?: return null
        lastSentMs[code] = nowUtcMs
        return WarningEvent(code, Severity.INFO, rideId, nowUtcMs, details + ("cleared" to true))
    }

    /** A one-shot warning (no active state), rate-limited per code. */
    fun once(code: WarningCode, severity: Severity, rideId: String?, nowUtcMs: Long, details: Map<String, Any?> = emptyMap()): WarningEvent? {
        if (!allowed(code, nowUtcMs)) return null
        lastSentMs[code] = nowUtcMs
        return WarningEvent(code, severity, rideId, nowUtcMs, details)
    }

    private fun allowed(code: WarningCode, nowUtcMs: Long): Boolean {
        val last = lastSentMs[code] ?: return true
        return nowUtcMs - last >= minIntervalMs
    }
}

/**
 * Sensor delivery health from sample times and arrival times (research §4.2): IMU gaps > 0.5 s, the delivered rate
 * over 10 s windows (< 150 Hz → `low_sensor_rate`), and delivery lag p95 (> 500 ms → `engine_lag`). Pure; the session
 * turns its findings into warnings.
 */
class SensorHealth(
    private val gapNs: Long = 500_000_000L,
    private val windowNs: Long = 10_000_000_000L,
    private val minRateHz: Double = 150.0,
    private val maxLagP95Ns: Long = 500_000_000L,
) {
    enum class Stream { ACCEL, GYRO }

    class Gap(val stream: Stream, val gapS: Double)

    private class Window(var startNs: Long = Long.MIN_VALUE, var count: Int = 0)

    private val lastT = LongArray(2) { Long.MIN_VALUE }
    private val windows = Array(2) { Window() }
    private val lags = LongArray(4096)
    private var lagCount = 0
    private var lagWindowStartNs = Long.MIN_VALUE
    private val pendingGaps = ArrayList<Gap>()

    /** Rates of the last completed window (null until one completed). */
    val rateHz = arrayOfNulls<Double>(2)
    var lagP95Ns: Long? = null
        private set
    var totalImuGapS = 0.0
        private set

    /** An IMU sample with sensor time [tNs] arrived at [arrivalNs]. */
    fun onSample(stream: Stream, tNs: Long, arrivalNs: Long) {
        val i = stream.ordinal
        val prev = lastT[i]
        if (prev != Long.MIN_VALUE && tNs - prev > gapNs) {
            val g = (tNs - prev) / 1e9
            totalImuGapS += g
            pendingGaps.add(Gap(stream, g))
        }
        lastT[i] = tNs
        val w = windows[i]
        if (w.startNs == Long.MIN_VALUE) w.startNs = tNs
        if (tNs - w.startNs >= windowNs) {
            rateHz[i] = w.count / ((tNs - w.startNs) / 1e9)
            w.startNs = tNs
            w.count = 0
        }
        w.count++
        if (lagWindowStartNs == Long.MIN_VALUE) lagWindowStartNs = arrivalNs
        if (lagCount < lags.size) lags[lagCount++] = arrivalNs - tNs
        if (arrivalNs - lagWindowStartNs >= windowNs) {
            lagP95Ns = p95(lags, lagCount)
            lagCount = 0
            lagWindowStartNs = arrivalNs
        }
    }

    /** Gaps found since the last call. */
    fun takeGaps(): List<Gap> = ArrayList(pendingGaps).also { pendingGaps.clear() }

    private var armedNs = Long.MIN_VALUE

    /**
     * The sensors were registered at [nowNs]: from then on a stream that never delivers a single sample also counts as
     * silent (after [NEVER_SEEN_GRACE_NS]), so a failed registration or an OS that withholds the IMU is reported
     * instead of recording a ride without motion data in silence.
     */
    fun arm(nowNs: Long) {
        armedNs = nowNs
    }

    /** The stream is silent at [nowNs] (no sample for longer than a gap plus the 200 ms batch latency). */
    fun silent(stream: Stream, nowNs: Long): Boolean {
        val t = lastT[stream.ordinal]
        if (t == Long.MIN_VALUE) return armedNs != Long.MIN_VALUE && nowNs - armedNs > NEVER_SEEN_GRACE_NS
        return nowNs - t > gapNs + 200_000_000L + 500_000_000L
    }

    /** Delivered rates, lag p95 and total gap time, for the periodic `sensor_health` diagnostics line. */
    fun snapshot(): Map<String, Any?> = mapOf(
        "accelHz" to rateHz[Stream.ACCEL.ordinal]?.let { Math.round(it * 10) / 10.0 },
        "gyroHz" to rateHz[Stream.GYRO.ordinal]?.let { Math.round(it * 10) / 10.0 },
        "lagP95Ms" to lagP95Ns?.let { it / 1_000_000 },
        "imuGapS" to Math.round(totalImuGapS * 100) / 100.0,
    )

    companion object {
        /** How long after [arm] a stream may stay without its first sample (HAL warm-up plus batching). */
        const val NEVER_SEEN_GRACE_NS = 3_000_000_000L
    }

    fun lowRate(stream: Stream): Boolean = rateHz[stream.ordinal]?.let { it < minRateHz } ?: false

    fun lagging(): Boolean = lagP95Ns?.let { it > maxLagP95Ns } ?: false

    private fun p95(values: LongArray, n: Int): Long? {
        if (n == 0) return null
        val sorted = values.copyOf(n).also { it.sort() }
        return sorted[((n - 1) * 0.95).toInt()]
    }
}

/**
 * GNSS loss while moving (PHASE2_PLAN §1.3: `gnss_lost` after > 5 s without a fix while moving, `gnss_regained` when
 * fixes return). Times are boot-time ns.
 */
class GnssWatch(private val lostAfterNs: Long = 5_000_000_000L) {
    private var lastFixNs = Long.MIN_VALUE
    private var lostSinceNs = Long.MIN_VALUE
    var lost = false
        private set

    /** Sample time of the newest fix, or null before the first one. */
    val lastFixTNs: Long? get() = lastFixNs.takeIf { it != Long.MIN_VALUE }

    fun onFix(tNs: Long) {
        lastFixNs = maxOf(lastFixNs, tNs)
    }

    sealed interface Change
    data class Lost(val sinceS: Double) : Change
    data class Regained(val gapS: Double) : Change

    /** Evaluated once per second; [moving] is core's motion state. */
    fun evaluate(nowNs: Long, moving: Boolean): Change? {
        if (lost) {
            if (lastFixNs != Long.MIN_VALUE && nowNs - lastFixNs <= 1_500_000_000L) {
                lost = false
                return Regained((lastFixNs - lostSinceNs) / 1e9)
            }
            return null
        }
        if (!moving || lastFixNs == Long.MIN_VALUE) return null
        if (nowNs - lastFixNs > lostAfterNs) {
            lost = true
            lostSinceNs = lastFixNs
            return Lost((nowNs - lastFixNs) / 1e9)
        }
        return null
    }
}
