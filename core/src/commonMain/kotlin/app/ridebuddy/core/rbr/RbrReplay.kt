package app.ridebuddy.core.rbr

import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.RideResult
import app.ridebuddy.core.sensor.SampleStatus
import app.ridebuddy.core.sensor.SensorKind

/**
 * Replays decoded segments through a fresh [RideProcessor] at their original `tNs` (no wall-clock pacing,
 * CONTRACTS §6.7). Samples of all streams and segments are merged in time order; user pause/resume, service
 * restarts, accelerometer/gyroscope accuracy changes, OBD trouble codes and a sent SOS are re-applied from the event
 * log; samples the device dropped because of their arrival order (`sample_rejected`) are dropped again; and the ride
 * ends at the last segment's END `lastTNs` (or the last sample). The result is deterministic for a given core
 * version and equals the device's result.
 */
object RbrReplay {
    /** [dropped] = a sample the device dropped; its (possibly bogus) time does not extend the ride. */
    private class Item(val tNs: Long, val order: Int, val dropped: Boolean = false, val apply: (RideProcessor) -> Unit)

    fun replay(segments: List<RbrSegment>, config: RideConfig): RideResult {
        val ordered = segments.sortedBy { it.header.segmentIndex }
        val items = ArrayList<Item>()
        for (seg in ordered) {
            val rejected = HashMap<Pair<SensorKind, Long>, ArrayDeque<SampleStatus>>()
            // Ties are broken like a live delivery would order them: events, context streams, then IMU.
            seg.events.forEach { e ->
                val t = seg.eventTNs(e)
                when (seg.eventType(e)) {
                    "user_pause" -> items.add(Item(t, 0) { it.pause(t) })
                    "user_resume" -> items.add(Item(t, 0) { it.resume(t) })
                    "service_restarted" -> items.add(Item(t, 0) { it.noteServiceRestart() })
                    RbrFormat.EVENT_SENSOR_ACCURACY -> RbrFormat.accuracyEvent(t, e)?.let { a -> items.add(Item(t, 0) { it.onAccuracy(a) }) }
                    RbrFormat.EVENT_OBD_DTCS -> RbrFormat.dtcCodes(e).let { codes -> items.add(Item(t, 0) { it.onDtcs(codes) }) }
                    RbrFormat.EVENT_SOS_SENT -> items.add(Item(t, 0) { it.noteSosSent() })
                    RbrFormat.EVENT_SAMPLE_REJECTED -> RbrFormat.rejection(e)?.let { r ->
                        rejected.getOrPut(Pair(r.stream, seg.header.t0BootNs + r.sampleTUs * 1000)) { ArrayDeque() }.addLast(r.status)
                    }
                }
            }
            /** The sample itself, or — when the device logged it as dropped — the same drop. */
            fun <S> add(kind: SensorKind, order: Int, samples: List<S>, tOf: (S) -> Long, feed: (RideProcessor, S) -> Unit) {
                for (s in samples) {
                    val t = tOf(s)
                    val drop = rejected[Pair(kind, t)]?.removeFirstOrNull()
                    items.add(if (drop != null) Item(t, order, dropped = true) { it.replayDroppedSample(drop) } else Item(t, order) { feed(it, s) })
                }
            }
            add(SensorKind.GNSS, 1, seg.gnss, { it.tNs }) { p, s -> p.onGnss(s) }
            add(SensorKind.BARO, 2, seg.baro, { it.tNs }) { p, s -> p.onBaro(s) }
            seg.attitude.forEach { s -> items.add(Item(s.tNs, 3) { it.onAttitude(s) }) }
            seg.mag.forEach { s -> items.add(Item(s.tNs, 4) { it.onMag(s) }) }
            add(SensorKind.OBD, 5, seg.obd, { it.tNs }) { p, s -> p.onObd(s) }
            add(SensorKind.GYRO, 6, seg.gyro, { it.tNs }) { p, s -> p.onGyro(s) }
            add(SensorKind.ACCEL, 7, seg.accel, { it.tNs }) { p, s -> p.onAccel(s) }
        }
        items.sortWith(compareBy<Item>({ it.tNs }, { it.order }))
        val processor = RideProcessor(config)
        for (item in items) item.apply(processor)
        val lastItemNs = items.lastOrNull { !it.dropped }?.tNs
        val endNs = ordered.lastOrNull()?.end?.lastTNs ?: lastItemNs ?: 0L
        return processor.finish(maxOf(endNs, lastItemNs ?: endNs), rawSegmentCount = ordered.size)
    }

    /** A [RideConfig] for replaying [segments] when the device's own config is not at hand. */
    fun configFor(segments: List<RbrSegment>): RideConfig {
        val h = segments.minBy { it.header.segmentIndex }.header
        return RideConfig(rideId = h.rideId, bootToUtcOffsetNs = h.bootToUtcOffsetNs, timezone = h.timezone)
    }
}
