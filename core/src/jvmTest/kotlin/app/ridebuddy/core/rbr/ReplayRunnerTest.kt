package app.ridebuddy.core.rbr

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
import app.ridebuddy.core.sensor.SensorAccuracy
import app.ridebuddy.core.sensor.SensorAccuracyEvent
import app.ridebuddy.core.sensor.SensorKind
import app.ridebuddy.core.sim.RideSimulator
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimSink
import kotlinx.serialization.builtins.ListSerializer
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * A ride recorded the way the engine does it — samples go through [RbrWriter] (segment rollover every 2 minutes,
 * pause/resume and sensor-accuracy events) and the *stored* samples and events are fed to the device's [RideProcessor] — replays from the files to
 * exactly the same RideResult (ARCHITECTURE §7, CONTRACTS §6.7).
 */
class ReplayRunnerTest {
    private fun json(r: RideResult) = RideJson.encodeToString(RideSummary.serializer(), r.summary) +
        RideJson.encodeToString(ListSerializer(Corner.serializer()), r.corners) +
        RideJson.encodeToString(RidingStyleProfile.serializer(), r.style)

    @Test
    fun replayReproducesTheDeviceResultExactly() {
        val dir = Files.createTempDirectory("rbr").toFile()
        try {
            val options = SimOptions(placement = SimPlacement.THIGH)
            val config = RideConfig("01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c9d", options.bootToUtcNs)
            val device = RideProcessor(config)
            var segment = 0
            var segmentStart = Long.MIN_VALUE
            var file: FileOutputStream? = null
            var writer: RbrWriter? = null
            val pauseAt = options.t0Ns + 200_000_000_000L
            val resumeAt = pauseAt + 30_000_000_000L
            var paused = false
            var resumed = false
            val unreliableAt = options.t0Ns + 100_000_000_000L
            val reliableAt = unreliableAt + 30_000_000_000L
            var unreliable = false
            var reliable = false
            fun open(t0: Long) {
                val f = FileOutputStream(File(dir, "%04d.rbr".format(segment)))
                file = f
                writer = RbrWriter(
                    RbrHeader(
                        rideId = config.rideId, segmentIndex = segment, createdAtUtcMs = (t0 + options.bootToUtcNs) / 1_000_000,
                        t0BootNs = t0, bootToUtcOffsetNs = options.bootToUtcNs, timezone = "Asia/Kolkata",
                        device = RbrDevice("sim", "sim", "android", "15", 35), app = RbrApp("test", "test", app.ridebuddy.core.CORE_VERSION),
                    ),
                ) { f.write(it) }
                segmentStart = t0
            }
            fun roll(t: Long, last: Boolean) {
                writer!!.close((t + options.bootToUtcNs) / 1_000_000, if (last) RbrEndReason.USER_STOP else RbrEndReason.SEGMENT_ROLLOVER, last)
                file!!.close()
                segment++
            }
            val truth = RideSimulator(Scenarios.twisty(13, 15), options, 13).run(object : SimSink {
                private fun before(t: Long) {
                    if (writer == null) open(t)
                    if (t - segmentStart >= 120_000_000_000L) {
                        roll(t, last = false)
                        open(t)
                    }
                    if (!unreliable && t >= unreliableAt) {
                        unreliable = true
                        device.onAccuracy(writer!!.addAccuracy(SensorAccuracyEvent(unreliableAt + 123, SensorKind.GYRO, SensorAccuracy.UNRELIABLE)))
                    }
                    if (unreliable && !reliable && t >= reliableAt) {
                        reliable = true
                        device.onAccuracy(writer!!.addAccuracy(SensorAccuracyEvent(reliableAt + 456, SensorKind.GYRO, SensorAccuracy.HIGH)))
                    }
                    if (!paused && t >= pauseAt) {
                        paused = true
                        writer!!.addEvent(pauseAt, "user_pause")
                        device.pause(pauseAt)
                    }
                    if (paused && !resumed && t >= resumeAt) {
                        resumed = true
                        writer!!.addEvent(resumeAt, "user_resume")
                        device.resume(resumeAt)
                    }
                }
                override fun onAccel(s: AccelSample) { before(s.tNs); writer!!.addAccel(s)?.let(device::onAccel) }
                override fun onGyro(s: GyroSample) { before(s.tNs); writer!!.addGyro(s)?.let(device::onGyro) }
                override fun onGnss(f: GnssFix) { before(f.tNs); writer!!.addGnss(f)?.let(device::onGnss) }
                override fun onClock(nowNs: Long) { writer?.flushDue(nowNs) }
            })
            val end = truth.endNs
            roll(end, last = true)
            val onDevice = device.finish(RbrReader.read(File(dir, "%04d.rbr".format(segment - 1)).readBytes()).end!!.lastTNs)
            val files = dir.listFiles()!!.toList()
            assertTrue(files.size >= 4, "segments ${files.size}")
            val replayed = ReplayRunner.replay(files.shuffled(java.util.Random(1)), config)
            assertEquals(json(onDevice), json(replayed))
            assertTrue(onDevice.summary.durations.userPausedS in 29.9..30.1)
            val segments = files.map { RbrReader.read(it.readBytes()) }
            val accuracyEvents = segments.flatMap { seg -> seg.events.filter { seg.eventType(it) == RbrFormat.EVENT_SENSOR_ACCURACY } }
            assertEquals(2, accuracyEvents.size)
            // Replaying twice is deterministic too.
            assertEquals(json(replayed), json(ReplayRunner.replayDirectory(dir, config)))
        } finally {
            dir.deleteRecursively()
        }
    }
}
