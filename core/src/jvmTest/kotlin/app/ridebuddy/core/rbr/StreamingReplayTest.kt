package app.ridebuddy.core.rbr

import app.ridebuddy.core.CORE_VERSION
import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.RideResult
import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.model.RideSummary
import app.ridebuddy.core.model.RidingStyleProfile
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.SampleStatus
import app.ridebuddy.core.sensor.SensorKind
import app.ridebuddy.core.sim.Route
import app.ridebuddy.core.sim.RideSimulator
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimSink
import kotlinx.serialization.builtins.ListSerializer
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The streaming replay ([RbrReplay.restoreStreaming], research note R1) applies the same items in the same order as the
 * original whole-ride replay, so results are identical; a processor restored from the files of an interrupted ride and
 * then fed the live samples (the engine's crash recovery) ends with the same result as a replay of all segments.
 */
class StreamingReplayTest {
    private fun json(r: RideResult) = RideJson.encodeToString(RideSummary.serializer(), r.summary) +
        RideJson.encodeToString(ListSerializer(Corner.serializer()), r.corners) +
        RideJson.encodeToString(RidingStyleProfile.serializer(), r.style)

    /** Records a simulated ride the way the engine does: arrival order, stored samples fed to [device], rollover by arrival time. */
    private class Recorder(
        val dir: File,
        val config: RideConfig,
        val options: SimOptions,
        val segmentNs: Long,
        val device: RideProcessor?,
    ) {
        var segment = 0
        private var segmentStart = Long.MIN_VALUE
        private var out: ByteArrayOutputStream? = null
        var writer: RbrWriter? = null
        var lastArrival = 0L

        fun open(t0: Long) {
            val buf = ByteArrayOutputStream()
            out = buf
            writer = RbrWriter(
                RbrHeader(
                    rideId = config.rideId, segmentIndex = segment, createdAtUtcMs = (t0 + options.bootToUtcNs) / 1_000_000,
                    t0BootNs = t0, bootToUtcOffsetNs = options.bootToUtcNs, timezone = "Asia/Kolkata",
                    device = RbrDevice("sim", "sim", "android", "15", 35), app = RbrApp("test", "test", CORE_VERSION),
                ),
            ) { buf.write(it) }
            segmentStart = t0
        }

        fun close(t: Long, last: Boolean) {
            writer!!.close((t + options.bootToUtcNs) / 1_000_000, if (last) RbrEndReason.USER_STOP else RbrEndReason.SEGMENT_ROLLOVER, last)
            File(dir, "%04d.rbr".format(segment)).writeBytes(out!!.toByteArray())
            segment++
        }

        /** Writes what was flushed so far without an END record (a process killed mid-segment). */
        fun abandon() {
            File(dir, "%04d.rbr".format(segment)).writeBytes(out!!.toByteArray())
            segment++
            writer = null
        }

        fun before(t: Long) {
            lastArrival = maxOf(lastArrival, t)
            if (writer == null) open(t)
            if (t - segmentStart >= segmentNs) {
                close(t, last = false)
                open(t)
            }
        }

        private fun note(kind: SensorKind, tNs: Long, st: SampleStatus?) {
            if (st != null) writer!!.addRejection(kind, tNs, st)
        }

        fun sink(target: () -> RideProcessor?) = object : SimSink {
            override fun onAccel(s: AccelSample) { before(s.tNs); writer!!.addAccel(s)?.let { note(SensorKind.ACCEL, it.tNs, target()?.onAccel(it)) } }
            override fun onGyro(s: GyroSample) { before(s.tNs); writer!!.addGyro(s)?.let { note(SensorKind.GYRO, it.tNs, target()?.onGyro(it)) } }
            override fun onGnss(f: GnssFix) { before(f.tNs); writer!!.addGnss(f)?.let { note(SensorKind.GNSS, it.tNs, target()?.onGnss(it)) } }
            override fun onClock(nowNs: Long) { writer?.flushDue(nowNs) }
        }
    }

    private fun lastTNs(dir: File): Long =
        ReplayRunner.segmentFiles(dir).map(ReplayRunner::readSegment).maxBy { it.header.segmentIndex }.end!!.lastTNs

    @Test
    fun streamingReplayEqualsTheWholeRideReplayAndTheDevice() {
        val dir = Files.createTempDirectory("rbr-stream").toFile()
        try {
            // GNSS arrives up to 1.9 s late, so with 45 s segments some fixes land in a later segment than samples
            // recorded after them: the cross-segment merge is exercised.
            val options = SimOptions(placement = SimPlacement.THIGH, gnssLatencyMaxS = 1.2, gnssLatencyRareMaxS = 1.9)
            val config = RideConfig("01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c01", options.bootToUtcNs)
            val device = RideProcessor(config)
            val rec = Recorder(dir, config, options, 45_000_000_000L, device)
            val truth = RideSimulator(Scenarios.twisty(21, 14), options, 21).run(rec.sink { device })
            rec.close(truth.endNs, last = true)
            val onDevice = device.finish(lastTNs(dir), rawSegmentCount = rec.segment)

            val files = ReplayRunner.segmentFiles(dir)
            assertTrue(files.size >= 8, "segments ${files.size}")
            val segments = files.map(ReplayRunner::readSegment).sortedBy { it.header.segmentIndex }
            val crossing = segments.zipWithNext().count { (a, b) -> b.gnss.isNotEmpty() && b.gnss.first().tNs < a.end!!.lastTNs }
            assertTrue(crossing > 0, "no GNSS fix crossed a segment boundary; the test would not exercise the merge")

            val legacy = LegacyReplay.replay(segments, config)
            val streamed = ReplayRunner.replay(files.shuffled(java.util.Random(7)), config)
            val fromDecoded = RbrReplay.replay(segments.shuffled(java.util.Random(8)), config)
            assertEquals(json(legacy), json(streamed))
            assertEquals(json(legacy), json(fromDecoded))
            assertEquals(json(onDevice), json(streamed))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun aRideRestoredAfterAKillAndContinuedEqualsTheReplayOfAllItsSegments() {
        val dir = Files.createTempDirectory("rbr-restore").toFile()
        try {
            val options = SimOptions(placement = SimPlacement.THIGH)
            val config = RideConfig("01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c02", options.bootToUtcNs)
            var processor: RideProcessor? = RideProcessor(config)
            val rec = Recorder(dir, config, options, 60_000_000_000L, null)
            val killAt = options.t0Ns + 150_000_000_000L
            val restartAt = killAt + 40_000_000_000L
            var killed = false
            var restarted = false
            var restartTNs = Long.MAX_VALUE
            val inner = rec.sink { processor }
            // The live engine: samples go to the processor; between the kill and the restart nothing is recorded.
            val sink = object : SimSink {
                private fun gate(t: Long): Boolean {
                    if (!killed && t >= killAt) {
                        killed = true
                        rec.abandon() // the last flushed bytes stay; the in-memory tail and the processor are lost
                        processor = null
                    }
                    if (killed && !restarted && t >= restartAt) {
                        restarted = true
                        val restored = ReplayRunner.restore(ReplayRunner.segmentFiles(dir), config)
                        assertTrue(restored.lastSegmentOpen)
                        processor = restored.processor
                        rec.open(t)
                        // The engine's recovery order: event and processor note first, then live samples ≥ t only.
                        rec.writer!!.addEvent(t, "service_restarted")
                        restored.processor.noteServiceRestart(t)
                        restartTNs = t
                    }
                    return !killed || (restarted && t >= restartTNs)
                }
                override fun onAccel(s: AccelSample) { if (gate(s.tNs)) inner.onAccel(s) }
                override fun onGyro(s: GyroSample) { if (gate(s.tNs)) inner.onGyro(s) }
                override fun onGnss(f: GnssFix) { if (gate(f.tNs)) inner.onGnss(f) }
                override fun onClock(nowNs: Long) { if (!killed || restarted) inner.onClock(nowNs) }
            }
            val truth = RideSimulator(Scenarios.twisty(22, 10), options, 22).run(sink)
            assertTrue(restarted)
            rec.close(truth.endNs, last = true)
            val onDevice = processor!!.finish(lastTNs(dir), rawSegmentCount = rec.segment)
            val replayed = ReplayRunner.replay(ReplayRunner.segmentFiles(dir), config)
            assertEquals(json(onDevice), json(replayed))
            assertEquals(1, onDevice.summary.dataQuality.serviceRestarts)
            assertTrue(onDevice.summary.durations.elapsedS > 0)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun aLongRideReplaysInA256MbHeap() {
        // Research note R1: the whole-ride replay ran out of memory at -Xmx512m on a ~2.8 h ride. The ride is recorded
        // here, then replayed in a child JVM limited to 256 MB (a typical Android heap without largeHeap).
        val dir = Files.createTempDirectory("rbr-long").toFile()
        try {
            val options = SimOptions(placement = SimPlacement.THIGH)
            val config = RideConfig("01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c03", options.bootToUtcNs)
            val rec = Recorder(dir, config, options, 30 * 60_000_000_000L, null)
            val route: Route = Scenarios.twisty(23, LONG_RIDE_CORNERS)
            val truth = RideSimulator(route, options, 23).run(rec.sink { null })
            rec.close(truth.endNs, last = true)
            val durationS = (truth.endNs - options.t0Ns) / 1e9
            assertTrue(durationS >= 3 * 3600, "simulated ride is only ${durationS}s")

            val java = File(System.getProperty("java.home"), "bin/java").path
            val process = ProcessBuilder(
                java, "-Xmx256m", "-cp", System.getProperty("java.class.path"),
                LongReplayMain::class.java.name, dir.absolutePath,
            ).redirectErrorStream(true).start()
            val output = process.inputStream.bufferedReader().readText()
            val exit = process.waitFor()
            assertEquals(0, exit, "replay under -Xmx256m failed:\n$output")
            assertTrue(output.contains("corners="), output)
            println("long ride ${durationS}s, ${ReplayRunner.segmentFiles(dir).sumOf { it.length() } / 1048576} MB raw: $output")
        } finally {
            dir.deleteRecursively()
        }
    }

    companion object {
        /** ≈ 3.1 h of the twisty scenario (≈ 21 s per corner). */
        const val LONG_RIDE_CORNERS = 540
    }
}

/** Child-JVM entry point of [StreamingReplayTest.aLongRideReplaysInA256MbHeap]. */
object LongReplayMain {
    @JvmStatic
    fun main(args: Array<String>) {
        val t0 = System.nanoTime()
        val r = ReplayRunner.replayDirectory(File(args[0]))
        val rt = Runtime.getRuntime()
        println(
            "corners=${r.corners.size} elapsedS=${r.summary.durations.elapsedS} replayS=${(System.nanoTime() - t0) / 1e9} " +
                "maxHeapMb=${rt.maxMemory() / 1048576} usedMb=${(rt.totalMemory() - rt.freeMemory()) / 1048576}",
        )
    }
}

/** The replay as it was before streaming (core 0.1.0 at CONTRACTS v1.6), kept as the reference for item order. */
private object LegacyReplay {
    private class Item(val tNs: Long, val order: Int, val dropped: Boolean = false, val apply: (RideProcessor) -> Unit)

    fun replay(segments: List<RbrSegment>, config: RideConfig): RideResult {
        val ordered = segments.sortedBy { it.header.segmentIndex }
        val items = ArrayList<Item>()
        for (seg in ordered) {
            val rejected = HashMap<Pair<SensorKind, Long>, ArrayDeque<SampleStatus>>()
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
}
