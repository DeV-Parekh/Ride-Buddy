package app.ridebuddy.core.rbr

import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.RideResult

/**
 * Replays decoded segments through a fresh [RideProcessor] at their original `tNs` (no wall-clock pacing,
 * CONTRACTS §6.7). Samples of all streams and segments are merged in time order, user pause/resume and service
 * restarts and accelerometer/gyroscope accuracy changes are re-applied from the event log, and the ride ends at the last segment's END `lastTNs` (or the last
 * sample). The result is deterministic for a given core version.
 */
object RbrReplay {
    private class Item(val tNs: Long, val order: Int, val apply: (RideProcessor) -> Unit)

    fun replay(segments: List<RbrSegment>, config: RideConfig): RideResult {
        val ordered = segments.sortedBy { it.header.segmentIndex }
        val items = ArrayList<Item>()
        for (seg in ordered) {
            // Ties are broken like a live delivery would order them: events, context streams, then IMU.
            seg.events.forEach { e ->
                val t = seg.eventTNs(e)
                when (seg.eventType(e)) {
                    "user_pause" -> items.add(Item(t, 0) { it.pause(t) })
                    "user_resume" -> items.add(Item(t, 0) { it.resume(t) })
                    "service_restarted" -> items.add(Item(t, 0) { it.noteServiceRestart() })
                    RbrFormat.EVENT_SENSOR_ACCURACY -> RbrFormat.accuracyEvent(t, e)?.let { a -> items.add(Item(t, 0) { it.onAccuracy(a) }) }
                }
            }
            seg.gnss.forEach { s -> items.add(Item(s.tNs, 1) { it.onGnss(s) }) }
            seg.baro.forEach { s -> items.add(Item(s.tNs, 2) { it.onBaro(s) }) }
            seg.attitude.forEach { s -> items.add(Item(s.tNs, 3) { it.onAttitude(s) }) }
            seg.mag.forEach { s -> items.add(Item(s.tNs, 4) { it.onMag(s) }) }
            seg.obd.forEach { s -> items.add(Item(s.tNs, 5) { it.onObd(s) }) }
            seg.gyro.forEach { s -> items.add(Item(s.tNs, 6) { it.onGyro(s) }) }
            seg.accel.forEach { s -> items.add(Item(s.tNs, 7) { it.onAccel(s) }) }
        }
        items.sortWith(compareBy<Item>({ it.tNs }, { it.order }))
        val processor = RideProcessor(config)
        for (item in items) item.apply(processor)
        val endNs = ordered.lastOrNull()?.end?.lastTNs ?: items.lastOrNull()?.tNs ?: 0L
        return processor.finish(maxOf(endNs, items.lastOrNull()?.tNs ?: endNs))
    }

    /** A [RideConfig] for replaying [segments] when the device's own config is not at hand. */
    fun configFor(segments: List<RbrSegment>): RideConfig {
        val h = segments.minBy { it.header.segmentIndex }.header
        return RideConfig(rideId = h.rideId, bootToUtcOffsetNs = h.bootToUtcOffsetNs, timezone = h.timezone)
    }
}
