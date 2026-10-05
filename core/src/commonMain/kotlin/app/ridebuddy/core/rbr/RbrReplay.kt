package app.ridebuddy.core.rbr

import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.RideResult
import app.ridebuddy.core.sensor.SampleStatus
import app.ridebuddy.core.sensor.SensorKind
import kotlinx.serialization.json.JsonObject

/**
 * Replays decoded segments through a fresh [RideProcessor] at their original `tNs` (no wall-clock pacing,
 * CONTRACTS §6.7). Samples of all streams and segments are merged in time order; user pause/resume, service
 * restarts, accelerometer/gyroscope accuracy changes, OBD trouble codes and a sent SOS are re-applied from the event
 * log; samples the device dropped because of their arrival order (`sample_rejected`) are dropped again; and the ride
 * ends at the last segment's END `lastTNs` (or the last sample). The result is deterministic for a given core
 * version and equals the device's result.
 *
 * Memory: segments are decoded lazily and released once merged ([restoreStreaming]), so a long ride needs about two
 * decoded segments at a time instead of the whole ride (a 3 h ride did not fit a 512 MB heap when every sample of
 * every segment was materialised at once).
 *
 * Order: items are applied in the order (tNs, kind order, segment index, position in the segment's list) — the
 * stable sort of all items by (tNs, kind order) over the segments in index order. Kind order breaks ties like a live
 * delivery would: events, then GNSS, baro, attitude, mag, OBD, gyro, accel.
 */
object RbrReplay {
    /** A processor restored from recorded segments, not yet finished, plus what [RideProcessor.finish] needs. */
    class Restored(
        val processor: RideProcessor,
        /** The ride's end: the last segment's END `lastTNs`, else the newest applied (not dropped) item. */
        val endTNs: Long,
        val segmentCount: Int,
        /** Newest applied (not dropped) sample or event time; null when nothing was applied. */
        val lastItemTNs: Long?,
        /** Index of the highest segment (by `segmentIndex`), or -1 without segments. */
        val lastSegmentIndex: Int,
        /** True when the last segment had no END record (the recording was interrupted). */
        val lastSegmentOpen: Boolean,
    ) {
        /** Finish the ride at the recorded end (what [replay] returns). */
        fun finish(): RideResult = processor.finish(maxOf(endTNs, lastItemTNs ?: endTNs), rawSegmentCount = segmentCount)
    }

    /** Replay and finish (the device result of a completed ride). */
    fun replay(segments: List<RbrSegment>, config: RideConfig): RideResult = restore(segments, config).finish()

    /** Replay and finish, decoding one segment at a time (see [restoreStreaming]). */
    fun replayStreaming(sources: List<() -> RbrSegment>, config: RideConfig): RideResult = restoreStreaming(sources, config).finish()

    /** Feed already-decoded segments into a fresh processor without finishing it (crash recovery continues it). */
    fun restore(segments: List<RbrSegment>, config: RideConfig): Restored = restoreStreaming(segments.map { s -> { s } }, config)

    /**
     * Feed every segment into a fresh processor without finishing it. Each source decodes one segment and may be
     * called twice (a first pass reads each segment's time span to know when the next one must be loaded); decoded
     * segments are released as soon as their items are applied.
     */
    fun restoreStreaming(sources: List<() -> RbrSegment>, config: RideConfig): Restored {
        // Pass 1: index and earliest item time of each segment (a late GNSS fix can precede the previous segment's end).
        class Meta(val source: () -> RbrSegment, val index: Int, val minTNs: Long)
        val metas = sources.map { src ->
            val seg = src()
            Meta(src, seg.header.segmentIndex, SegmentItems(seg, 0).minTNs())
        }.sortedBy { it.index }
        // Earliest item time of every not-yet-loaded segment: suffixMin[k] = min(minTNs of segments k..).
        val suffixMin = LongArray(metas.size + 1) { Long.MAX_VALUE }
        for (k in metas.indices.reversed()) suffixMin[k] = minOf(metas[k].minTNs, suffixMin[k + 1])

        val processor = RideProcessor(config)
        val loaded = ArrayList<SegmentItems>()
        var next = 0
        var lastApplied: Long? = null
        var lastEnd: RbrEnd? = null
        var lastOpen = false
        fun load() {
            val m = metas[next]
            val seg = m.source()
            loaded.add(SegmentItems(seg, next))
            if (next == metas.lastIndex) {
                lastEnd = seg.end
                lastOpen = seg.end == null
            }
            next++
        }
        while (true) {
            // Load every segment whose earliest item could come before (or tie with) the best loaded item.
            while (next < metas.size) {
                val best = loaded.minWithOrNull(SegmentItems.HEAD_ORDER)?.takeIf { it.hasNext() }
                if (best == null || suffixMin[next] <= best.headTNs()) load() else break
            }
            loaded.removeAll { !it.hasNext() }
            val best = loaded.minWithOrNull(SegmentItems.HEAD_ORDER) ?: break
            val t = best.headTNs()
            if (best.applyHead(processor)) lastApplied = maxOf(lastApplied ?: t, t)
        }
        val endNs = lastEnd?.lastTNs ?: lastApplied ?: 0L
        return Restored(
            processor = processor,
            endTNs = endNs,
            segmentCount = metas.size,
            lastItemTNs = lastApplied,
            lastSegmentIndex = metas.lastOrNull()?.index ?: -1,
            lastSegmentOpen = lastOpen,
        )
    }

    /** A [RideConfig] for replaying [segments] when the device's own config is not at hand. */
    fun configFor(segments: List<RbrSegment>): RideConfig = configFor(segments.minBy { it.header.segmentIndex }.header)

    fun configFor(firstHeader: RbrHeader): RideConfig =
        RideConfig(rideId = firstHeader.rideId, bootToUtcOffsetNs = firstHeader.bootToUtcOffsetNs, timezone = firstHeader.timezone)

    /**
     * The items of one segment as per-kind cursors in kind order. Each list is stable-sorted by time (a no-op for the
     * strictly increasing streams the engine writes), so merging the cursors by (tNs, kind order) gives the same order
     * as a stable sort of the whole segment.
     */
    private class SegmentItems(private val seg: RbrSegment, val ordinal: Int) {
        private val rejected = HashMap<Pair<SensorKind, Long>, ArrayDeque<SampleStatus>>()
        private val cursors: List<Cursor<*>>

        init {
            val applicable = ArrayList<JsonObject>()
            for (e in seg.events) {
                when (seg.eventType(e)) {
                    "user_pause", "user_resume", "service_restarted", RbrFormat.EVENT_OBD_DTCS, RbrFormat.EVENT_SOS_SENT,
                    -> applicable.add(e)
                    RbrFormat.EVENT_SENSOR_ACCURACY -> if (RbrFormat.accuracyEvent(seg.eventTNs(e), e) != null) applicable.add(e)
                    RbrFormat.EVENT_SAMPLE_REJECTED -> RbrFormat.rejection(e)?.let { r ->
                        rejected.getOrPut(Pair(r.stream, seg.header.t0BootNs + r.sampleTUs * 1000)) { ArrayDeque() }.addLast(r.status)
                    }
                }
            }
            cursors = listOf(
                Cursor(0, null, applicable, seg::eventTNs) { p, e -> applyEvent(p, e) },
                Cursor(1, SensorKind.GNSS, seg.gnss, { it.tNs }) { p, s -> p.onGnss(s) },
                Cursor(2, SensorKind.BARO, seg.baro, { it.tNs }) { p, s -> p.onBaro(s) },
                Cursor(3, null, seg.attitude, { it.tNs }) { p, s -> p.onAttitude(s) },
                Cursor(4, null, seg.mag, { it.tNs }) { p, s -> p.onMag(s) },
                Cursor(5, SensorKind.OBD, seg.obd, { it.tNs }) { p, s -> p.onObd(s) },
                Cursor(6, SensorKind.GYRO, seg.gyro, { it.tNs }) { p, s -> p.onGyro(s) },
                Cursor(7, SensorKind.ACCEL, seg.accel, { it.tNs }) { p, s -> p.onAccel(s) },
            )
        }

        private fun applyEvent(p: RideProcessor, e: JsonObject) {
            val t = seg.eventTNs(e)
            when (seg.eventType(e)) {
                "user_pause" -> p.pause(t)
                "user_resume" -> p.resume(t)
                "service_restarted" -> p.noteServiceRestart(t)
                RbrFormat.EVENT_SENSOR_ACCURACY -> RbrFormat.accuracyEvent(t, e)?.let(p::onAccuracy)
                RbrFormat.EVENT_OBD_DTCS -> p.onDtcs(RbrFormat.dtcCodes(e))
                RbrFormat.EVENT_SOS_SENT -> p.noteSosSent()
            }
        }

        fun minTNs(): Long = cursors.filter { it.hasNext() }.minOfOrNull { it.headTNs() } ?: Long.MAX_VALUE

        private var head: Cursor<*>? = null

        private fun head(): Cursor<*>? {
            head?.let { if (it.hasNext()) return it }
            var best: Cursor<*>? = null
            for (c in cursors) {
                if (!c.hasNext()) continue
                if (best == null || c.headTNs() < best.headTNs()) best = c // kind order wins ties (list order)
            }
            head = best
            return best
        }

        fun hasNext(): Boolean = head() != null
        fun headTNs(): Long = head()!!.headTNs()
        fun headOrder(): Int = head()!!.order

        /** Applies the head item; false when it was a sample the device had dropped (re-counted, not processed). */
        fun applyHead(p: RideProcessor): Boolean {
            val c = head()!!
            head = null
            return c.applyNext(p, rejected)
        }

        companion object {
            /** Order of the segments' next items: (tNs, kind order, segment index). */
            val HEAD_ORDER: Comparator<SegmentItems> = Comparator { a, b ->
                val ah = a.hasNext()
                val bh = b.hasNext()
                when {
                    !ah && !bh -> 0
                    !ah -> 1
                    !bh -> -1
                    else -> compareValuesBy(a, b, { it.headTNs() }, { it.headOrder() }, { it.ordinal })
                }
            }
        }
    }

    private class Cursor<S>(
        val order: Int,
        private val kind: SensorKind?,
        list: List<S>,
        private val tOf: (S) -> Long,
        private val feed: (RideProcessor, S) -> Unit,
    ) {
        private val items: List<S> = if (isSorted(list)) list else list.sortedBy(tOf) // sortedBy is stable
        private var i = 0

        private fun isSorted(list: List<S>): Boolean {
            for (k in 1 until list.size) if (tOf(list[k]) < tOf(list[k - 1])) return false
            return true
        }

        fun hasNext() = i < items.size
        fun headTNs(): Long = tOf(items[i])

        fun applyNext(p: RideProcessor, rejected: HashMap<Pair<SensorKind, Long>, ArrayDeque<SampleStatus>>): Boolean {
            val s = items[i++]
            val drop = kind?.let { rejected[Pair(it, tOf(s))]?.removeFirstOrNull() }
            if (drop != null) {
                p.replayDroppedSample(drop)
                return false
            }
            feed(p, s)
            return true
        }
    }
}
