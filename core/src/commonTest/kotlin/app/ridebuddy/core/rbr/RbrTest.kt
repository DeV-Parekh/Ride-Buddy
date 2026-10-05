package app.ridebuddy.core.rbr

import app.ridebuddy.core.math.DeterministicRandom
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.AttitudeSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.MagSample
import app.ridebuddy.core.sensor.ObdSample
import app.ridebuddy.core.sensor.ObdSignal
import app.ridebuddy.core.sim.RideSimulator
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimSink
import kotlinx.serialization.json.JsonPrimitive
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RbrBytesTest {
    @Test
    fun crcMatchesTheStandardCheckValue() {
        assertEquals(0xCBF43926L, Crc32.of("123456789".encodeToByteArray()))
    }

    @Test
    fun zigzagVarintsRoundTrip() {
        val values = listOf(0L, 1L, -1L, 63L, -64L, 64L, 300L, -300L, Int.MAX_VALUE.toLong(), Long.MAX_VALUE, Long.MIN_VALUE)
        val b = ByteBuilder()
        values.forEach { b.zigzagVarint(it) }
        val c = ByteCursor(b.toByteArray())
        assertEquals(values, values.map { c.zigzagVarint() })
        assertEquals(0, c.remaining)
        // ZigZag keeps small negatives small: −1 → 1 byte.
        assertEquals(1, ByteBuilder().also { it.zigzagVarint(-1) }.size)
    }

    @Test
    fun deflateRoundTrip() {
        val data = ByteArray(5000) { (it % 17).toByte() }
        val packed = deflateRaw(data)
        assertTrue(packed.size < data.size / 5)
        assertTrue(inflateRaw(packed, data.size).contentEquals(data))
    }
}

class RbrRoundTripTest {
    private val t0 = 5_000_000_000_000L

    private fun header(segment: Int = 0, streams: List<RbrStream> = RbrFormat.STREAMS_V1) = RbrHeader(
        rideId = "01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8c9d", segmentIndex = segment, createdAtUtcMs = 1_759_626_000_000L,
        t0BootNs = t0, bootToUtcOffsetNs = 1_759_626_000_000_000_000L - t0, timezone = "Asia/Kolkata",
        device = RbrDevice("Xiaomi", "22101320I", "android", "15", 35), app = RbrApp("0.2.0", "0.2.0", "0.1.0"),
        sensors = listOf(RbrSensor(1, 1, "lsm6dso", "ST", 1, 0.0024, 78.4, 2500, 200.0, 0)),
        streams = streams, featureFlags = mapOf("obd_bike_health" to false),
    )

    private class Written(val bytes: ByteArray, val stored: List<Any>, val originals: List<Any>)

    /** Writes ~20 s of every stream (with nulls in GNSS), an event and an END record. */
    private fun writeAll(): Written {
        val out = ByteBuilder()
        val w = RbrWriter(header()) { out.bytes(it) }
        val r = DeterministicRandom(4)
        val stored = ArrayList<Any>()
        val originals = ArrayList<Any>()
        for (i in 0 until 4000) {
            val t = t0 + i * 5_000_123L
            val a = AccelSample(t, r.gaussian(3.0), r.gaussian(3.0), 9.81 + r.gaussian(1.0))
            val g = GyroSample(t + 777, r.gaussian(0.5), r.gaussian(0.5), r.gaussian(0.5))
            originals += a; originals += g
            stored += w.addAccel(a)!!; stored += w.addGyro(g)!!
            if (i % 200 == 0) {
                val f = GnssFix(
                    tNs = t + 3, utcMs = 1_759_626_000_000L + i * 5, lat = 12.9716 + i * 1e-6, lon = 77.5946 - i * 1e-6,
                    altEllM = if (i % 400 == 0) null else 812.3456, altMslM = 900.1, hAccM = 3.21, vAccM = if (i % 600 == 0) null else 5.5,
                    speedMps = 13.37, speedAccMps = 0.25, courseRad = 1.234567, courseAccRad = 0.0123,
                    satellitesUsed = if (i % 400 == 0) null else 17, isMock = i % 800 == 0,
                )
                originals += f
                stored += w.addGnss(f)!!
                val m = MagSample(t + 5, 20.123, -5.456, 40.789)
                val b = BaroSample(t + 9, 91234.56)
                val q = AttitudeSample(t + 11, 0.9, 0.1, 0.2, 0.3)
                val o = ObdSample(t + 13, ObdSignal.COOLANT_TEMP, 87.6543)
                originals.addAll(listOf(m, b, q, o))
                stored += w.addMag(m)!!; stored += w.addBaro(b)!!; stored += w.addAttitude(q)!!; stored += w.addObd(o)!!
            }
            if (i == 1000) w.addEvent(t, "placement_changed", mapOf("from" to JsonPrimitive("BODY"), "to" to JsonPrimitive("MOUNTED")))
        }
        w.close(1_759_626_020_000L, RbrEndReason.USER_STOP, isLastSegment = true)
        return Written(out.toByteArray(), stored, originals)
    }

    @Test
    fun everyStreamRoundTripsExactlyAsStored() {
        val written = writeAll()
        val seg = RbrReader.read(written.bytes)
        assertFalse(seg.truncated)
        assertEquals(header(), seg.header)
        val read = (seg.accel + seg.gyro + seg.gnss + seg.mag + seg.baro + seg.attitude + seg.obd).toSet()
        assertEquals(written.stored.toSet(), read, "decoded samples equal what the writer said it stored")
        assertEquals(written.stored.size, read.size)
        val end = assertNotNull(seg.end)
        assertEquals(RbrEndReason.USER_STOP, end.endReason)
        assertTrue(end.isLastSegment)
        assertEquals(4000L, end.sampleCounts["1"])
        assertEquals("placement_changed", seg.eventType(seg.events.single()))
        assertEquals(t0 + 1000 * 5_000_123L / 1000 * 1000, seg.eventTNs(seg.events.single()))
        // Nullable GNSS columns survive as nulls; mock flag in bit 0.
        assertNull(seg.gnss.first().altEllM)
        assertNull(seg.gnss.first().satellitesUsed)
        assertTrue(seg.gnss.first().isMock)
        assertFalse(seg.gnss[1].isMock)
    }

    @Test
    fun quantisationIsWithinHalfAStep() {
        val written = writeAll()
        for ((o, s) in written.originals.zip(written.stored)) {
            when (o) {
                is AccelSample -> {
                    s as AccelSample
                    assertTrue(abs(o.x - s.x) <= 0.0005 + 1e-12 && abs(o.z - s.z) <= 0.0005 + 1e-12)
                    assertTrue(o.tNs - s.tNs in 0 until 1000, "time is stored in whole µs")
                }
                is GyroSample -> assertTrue(abs(o.y - (s as GyroSample).y) <= 0.00005 + 1e-12)
                is GnssFix -> {
                    s as GnssFix
                    assertTrue(abs(o.lat - s.lat) <= 0.5e-7 + 1e-12 && abs(o.lon - s.lon) <= 0.5e-7 + 1e-12)
                    assertEquals(o.utcMs, s.utcMs)
                    assertEquals(o.satellitesUsed, s.satellitesUsed)
                }
            }
        }
    }

    @Test
    fun truncationKeepsEverythingBeforeTheCut() {
        val full = RbrReader.read(writeAll().bytes)
        val bytes = writeAll().bytes
        val r = DeterministicRandom(9)
        repeat(20) {
            val cut = 2000 + r.nextInt(bytes.size - 2000)
            val seg = RbrReader.read(bytes.copyOf(cut))
            assertTrue(seg.truncated || seg.end == null, "cut at $cut")
            assertNull(seg.end)
            assertTrue(full.accel.take(seg.accel.size) == seg.accel, "a prefix of the full accel stream")
        }
    }

    @Test
    fun corruptRecordEndsReadingAndKeepsEarlierData() {
        val bytes = writeAll().bytes
        val corrupt = bytes.copyOf()
        corrupt[bytes.size / 2] = (corrupt[bytes.size / 2].toInt() xor 0x55).toByte()
        val seg = RbrReader.read(corrupt)
        assertTrue(seg.truncated)
        assertTrue(seg.accel.isNotEmpty() && seg.accel.size < 4000)
        assertNull(seg.end)
    }

    @Test
    fun aCorruptRecordHeaderNeverAllocatesWhatItClaims() {
        // Audit finding: the CRC covers only the payload, so count = rawLen = 0x7FFFFFFF in a record header made the
        // reader allocate gigabytes (OutOfMemoryError) instead of reporting a truncated file.
        val bytes = writeAll().bytes
        val headerLen = (bytes[12].toInt() and 0xFF) or ((bytes[13].toInt() and 0xFF) shl 8) or ((bytes[14].toInt() and 0xFF) shl 16)
        val record = 16 + headerLen + 4 // magic 8, version 4, length 4, header JSON, header CRC 4
        val reference = RbrReader.read(bytes)
        fun withU32(offset: Int, value: Long) = bytes.copyOf().also { b ->
            for (k in 0 until 4) b[offset + k] = (value shr (8 * k)).toByte()
        }
        val cases = mapOf(
            "count = 2³¹−1" to withU32(record + 4, 0x7FFFFFFFL),
            "count = 2³²−1" to withU32(record + 4, 0xFFFFFFFFL),
            "count = 60 000 (fits the limit, not the payload)" to withU32(record + 4, 60_000L),
            "rawLen = 2³¹−1" to withU32(record + 8, 0x7FFFFFFFL),
            "rawLen = 30 MiB (beyond the DEFLATE ratio)" to withU32(record + 8, 30L * 1024 * 1024),
        )
        for ((name, corrupt) in cases) {
            val seg = RbrReader.read(corrupt)
            assertTrue(seg.truncated, "$name: reported as truncated")
            assertTrue(seg.accel.size < reference.accel.size, "$name")
        }
    }

    @Test
    fun unknownStreamsAreSkipped() {
        val extra = RbrStream(9, "wheel_speed", listOf(RbrColumn("t", 1.0, "us"), RbrColumn("rpm", 1.0, "rpm")))
        val out = ByteBuilder()
        val w = RbrWriter(header(streams = RbrFormat.STREAMS_V1 + extra)) { out.bytes(it) }
        w.addAccel(AccelSample(t0 + 1000, 1.0, 2.0, 3.0))
        w.flush()
        // A record of the future stream 9 (one sample: t = 5 µs, rpm = 1234), written by hand.
        val payload = ByteBuilder().also { it.zigzagVarint(5); it.zigzagVarint(1234) }.toByteArray()
        out.u8(RbrFormat.RECORD_DATA); out.u8(9); out.u8(RbrFormat.CODEC_NONE); out.u8(0)
        out.u32(1); out.u32(payload.size.toLong()); out.u32(payload.size.toLong()); out.u32(Crc32.of(payload)); out.bytes(payload)
        w.addAccel(AccelSample(t0 + 2000, 1.0, 2.0, 3.0))
        w.close(0, RbrEndReason.USER_STOP, true)
        val seg = RbrReader.read(out.toByteArray())
        assertEquals(setOf(9), seg.skippedStreamIds)
        assertEquals(2, seg.accel.size)
        assertFalse(seg.truncated)
    }

    @Test
    fun foreignFilesAreRejected() {
        assertFailsWith<RbrFormatException> { RbrReader.read("not a ride file at all".encodeToByteArray()) }
        val bytes = writeAll().bytes.copyOf()
        bytes[8] = 2 // major version 2
        assertFailsWith<RbrFormatException> { RbrReader.read(bytes) }
        val badCrc = writeAll().bytes.copyOf()
        badCrc[20] = (badCrc[20].toInt() xor 1).toByte()
        assertFailsWith<RbrFormatException> { RbrReader.read(badCrc) }
    }

    @Test
    fun aRideHourFitsTheSizeBudgetAndRecordsAreFlushedEveryFiveSeconds() {
        // CONTRACTS §6.5: about 8–10 MB per hour with accel and gyro at 200 Hz plus GNSS. Measured on ≈ 10 minutes of
        // simulated riding (sensor noise and engine vibration included) and scaled to an hour.
        val options = SimOptions(placement = SimPlacement.THIGH)
        val out = ByteBuilder(1 shl 20)
        val w = RbrWriter(header().copy(t0BootNs = options.t0Ns, bootToUtcOffsetNs = options.bootToUtcNs)) { out.bytes(it) }
        val route = Scenarios.twisty(3, 25)
        RideSimulator(route, options, 3).run(object : SimSink {
            override fun onAccel(s: AccelSample) { w.addAccel(s) }
            override fun onGyro(s: GyroSample) { w.addGyro(s) }
            override fun onGnss(f: GnssFix) { w.addGnss(f) }
            override fun onClock(nowNs: Long) = w.flushDue(nowNs)
        })
        w.close(0, RbrEndReason.USER_STOP, true)
        val durationS = route.durationS + options.extraTailS
        val mbPerHour = out.size / 1e6 / (durationS / 3600.0)
        println("rbr size: $mbPerHour MB per riding hour")
        assertTrue(mbPerHour <= 12.0, "$mbPerHour MB/h")
        val seg = RbrReader.read(out.toByteArray())
        assertFalse(seg.truncated)
        // Three streams, each flushed at least every 5 s.
        assertTrue(seg.end!!.recordCount >= 3 * (durationS / 5.0).toLong() - 3, "records ${seg.end!!.recordCount} for $durationS s")
    }
}
