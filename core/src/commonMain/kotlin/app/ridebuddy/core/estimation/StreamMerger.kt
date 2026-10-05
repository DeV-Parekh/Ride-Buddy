package app.ridebuddy.core.estimation

import app.ridebuddy.core.sensor.SampleStatus
import app.ridebuddy.core.sensor.SensorKind
import kotlin.math.abs

/**
 * Merges independently delivered sensor streams into one strictly time-ordered sequence (CONTRACTS §2:
 * "core owns cross-stream reordering").
 *
 * Every stream is buffered in its own time-sorted queue. Samples are released only up to a *watermark*: the
 * latest time before which no further sample can still arrive. For a stream that delivers in real time, the
 * watermark is its newest sample. A stream may lag the IMU by at most `maxLatenessNs` (GNSS: 2.5 s), so a
 * missing late sample older than `now − maxLateness` is assumed lost. The released order depends only on the
 * sample times (ties broken by a fixed stream priority), so an out-of-order delivery produces exactly the same
 * processing order as an in-order one — replays stay deterministic.
 *
 * Within a stream, out-of-order samples are sorted and exact duplicates (same `tNs`) are dropped. A sample older
 * than what was already released is too late and is dropped (counted in [lateDropped]).
 *
 * **Implausible future timestamps.** The watermark follows the newest time seen, so one sample stamped far in the
 * future (a clock mix-up in the engine, e.g. a BLE callback stamped with another clock) would push it ahead and make
 * every later on-time sample "late": one bad OBD sample once lost two thirds of a ride's GNSS fixes. A sample more
 * than [futureBoundNs] ahead of everything seen so far (and of the last [noteResume]) is therefore held back as a
 * *candidate jump* and dropped ([futureDropped]). A genuine discontinuity — every stream resuming after the service
 * was stopped — is confirmed by the next sample that agrees with the jump (within [futureBoundNs]) and comes from
 * another stream, or from the same stream when no other sample was accepted in between (a single-stream ride);
 * only the first sample after such a jump is lost.
 */
class StreamMerger<T>(
    private val maxLatenessNs: Map<SensorKind, Long>,
    private val futureBoundNs: Long = DEFAULT_FUTURE_BOUND_NS,
    private val timeOf: (T) -> Long,
) {
    private class Queue<T> {
        val items = ArrayList<T>()
        var head = 0
        var newestNs = Long.MIN_VALUE
        var releasedUpToNs = Long.MIN_VALUE
        val size get() = items.size - head

        fun compact() {
            if (head > 4096 && head * 2 > items.size) {
                items.subList(0, head).clear()
                head = 0
            }
        }
    }

    private val queues = LinkedHashMap<SensorKind, Queue<T>>()
    private var nowNs = Long.MIN_VALUE
    private var lastReleasedNs = Long.MIN_VALUE
    private var floorNs = Long.MIN_VALUE

    /** The last rejected far-future sample: its stream, time and the accepted-sample count when it was seen. */
    private var jumpKind: SensorKind? = null
    private var jumpNs = 0L
    private var jumpAcceptedMark = 0L
    private var acceptedCount = 0L

    var lateDropped = 0L
        private set
    var duplicatesDropped = 0L
        private set
    var futureDropped = 0L
        private set

    /** The recording resumes at [tNs] (user resume): samples up to [futureBoundNs] after it are plausible. */
    fun noteResume(tNs: Long) {
        if (tNs > floorNs) floorNs = tNs
    }

    /**
     * Declare a stream before its first sample arrives, so the watermark already waits for it. Without this a late
     * *first* GNSS fix would find the IMU already released past its time and be dropped.
     */
    fun expect(kind: SensorKind) {
        queues.getOrPut(kind) { Queue() }
    }

    /** Add a sample; anything but [SampleStatus.ACCEPTED] means it was dropped (and counted). */
    fun add(kind: SensorKind, sample: T): SampleStatus {
        val t = timeOf(sample)
        if (implausiblyFarAhead(kind, t)) return count(SampleStatus.IMPLAUSIBLE_TIME)
        val q = queues.getOrPut(kind) { Queue() }
        if (t <= q.releasedUpToNs) return count(if (t == q.releasedUpToNs) SampleStatus.DUPLICATE else SampleStatus.LATE)
        // Other streams have already been processed past this instant.
        if (t < lastReleasedNs) return count(SampleStatus.LATE)
        if (t >= q.newestNs || q.size == 0) {
            if (t == q.newestNs) return count(SampleStatus.DUPLICATE)
            q.items.add(sample)
        } else {
            // Rare: out of order within a stream. Insert in sorted position, searching from the tail.
            var i = q.items.size - 1
            while (i >= q.head && timeOf(q.items[i]) > t) i--
            if (i >= q.head && timeOf(q.items[i]) == t) return count(SampleStatus.DUPLICATE)
            q.items.add(i + 1, sample)
        }
        if (t > q.newestNs) q.newestNs = t
        if (t > nowNs) nowNs = t
        acceptedCount++
        return SampleStatus.ACCEPTED
    }

    /** Count a dropped sample (also used by a replay for drops the device logged, see [SampleStatus]). */
    fun count(status: SampleStatus): SampleStatus {
        when (status) {
            SampleStatus.DUPLICATE -> duplicatesDropped++
            SampleStatus.LATE -> lateDropped++
            SampleStatus.IMPLAUSIBLE_TIME -> futureDropped++
            SampleStatus.ACCEPTED, SampleStatus.INVALID -> Unit
        }
        return status
    }

    /** See the class comment: true = drop [t] as a (so far unconfirmed) jump into the future. */
    private fun implausiblyFarAhead(kind: SensorKind, t: Long): Boolean {
        val reference = maxOf(nowNs, floorNs)
        if (reference == Long.MIN_VALUE || t - reference <= futureBoundNs) return false
        val pending = jumpKind
        val agrees = pending != null && abs(t - jumpNs) <= futureBoundNs &&
            (pending != kind || t > jumpNs && acceptedCount == jumpAcceptedMark)
        if (agrees) {
            jumpKind = null
            return false
        }
        jumpKind = kind
        jumpNs = t
        jumpAcceptedMark = acceptedCount
        return true
    }

    /** Watermark: every sample with time ≤ this value has arrived (or is considered lost). */
    fun watermarkNs(): Long {
        if (queues.isEmpty()) return Long.MIN_VALUE
        var w = Long.MAX_VALUE
        for ((kind, q) in queues) {
            val lateness = maxLatenessNs[kind] ?: DEFAULT_LATENESS_NS
            val horizon = maxOf(q.newestNs, if (nowNs == Long.MIN_VALUE) Long.MIN_VALUE else nowNs - lateness)
            if (horizon < w) w = horizon
        }
        return w
    }

    /**
     * Release all samples with time ≤ [upToNs] (default: the watermark) in time order, calling [sink] for each.
     * Ties are broken by the insertion order of the stream kinds, which is fixed by [priority].
     */
    fun drain(upToNs: Long = watermarkNs(), sink: (SensorKind, T) -> Unit) {
        val kinds = queues.keys.sortedBy { priority.indexOf(it) }
        while (true) {
            var bestKind: SensorKind? = null
            var bestT = Long.MAX_VALUE
            for (k in kinds) {
                val q = queues.getValue(k)
                if (q.size == 0) continue
                val t = timeOf(q.items[q.head])
                if (t <= upToNs && t < bestT) {
                    bestT = t
                    bestKind = k
                }
            }
            val k = bestKind ?: break
            val q = queues.getValue(k)
            val s = q.items[q.head]
            q.head++
            q.releasedUpToNs = bestT
            lastReleasedNs = bestT
            q.compact()
            sink(k, s)
        }
    }

    /** Samples of [kind] buffered but not yet released (oldest first). Used for the live head prediction. */
    fun pending(kind: SensorKind): List<T> {
        val q = queues[kind] ?: return emptyList()
        return q.items.subList(q.head, q.items.size)
    }

    fun newestNs(): Long = nowNs

    companion object {
        const val DEFAULT_LATENESS_NS = 500_000_000L
        const val DEFAULT_FUTURE_BOUND_NS = 10_000_000_000L

        /** Fixed tie-break order: slower context streams first so a tick sees the newest fix/baro value. */
        val priority = listOf(
            SensorKind.GNSS, SensorKind.BARO, SensorKind.ATTITUDE, SensorKind.MAG, SensorKind.OBD,
            SensorKind.GYRO, SensorKind.ACCEL,
        )
    }
}
