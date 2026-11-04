package app.ridebuddy.engine.logic

import app.ridebuddy.core.model.Placement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class LogicTest {
    @Test
    fun uuid7IsVersionSevenTimeOrderedAndValid() {
        val a = Uuid7.generate(1_759_626_000_000L)
        val b = Uuid7.generate(1_759_626_000_001L)
        assertTrue(Uuid7.isValid(a))
        assertEquals('7', a[14])
        assertTrue(a[19] in "89ab")
        assertTrue(a < b)
        assertEquals("0199b1e1-f680", a.substring(0, 13))
        assertFalse(Uuid7.isValid("../../etc"))
        assertFalse(Uuid7.isValid(a.uppercase()))
    }

    @Test
    fun segmentPolicyRollsAtThirtyMinutesOrSixteenMebibytes() {
        val p = SegmentPolicy()
        assertFalse(p.shouldRoll(0, 30L * 60 * 1_000_000_000 - 1, 1000))
        assertTrue(p.shouldRoll(0, 30L * 60 * 1_000_000_000, 1000))
        assertTrue(p.shouldRoll(0, 1, 16L * 1024 * 1024))
    }

    @Test
    fun romDetectorReadsPropertiesThenFallsBackToTheMaker() {
        assertEquals(RomFamily.HYPEROS, RomDetector.detect("Xiaomi", "POCO", mapOf("ro.mi.os.version.name" to "OS2.0")).family)
        assertEquals(RomFamily.MIUI, RomDetector.detect("Xiaomi", "Redmi", mapOf("ro.miui.ui.version.name" to "V140")).family)
        assertEquals(RomInfo(RomFamily.ONEUI, "One UI", "6.1"), RomDetector.detect("samsung", "samsung", mapOf("ro.build.version.oneui" to "60100")))
        assertEquals(RomFamily.COLOROS, RomDetector.detect("realme", "realme", mapOf("ro.build.version.oplusrom" to "V14")).family)
        assertEquals(RomFamily.FUNTOUCH, RomDetector.detect("vivo", "iQOO", emptyMap()).family)
        assertEquals(RomFamily.MIUI, RomDetector.detect("Xiaomi", "POCO", mapOf("ro.mi.os.version.name" to "  ")).family)
        assertEquals(RomFamily.OTHER, RomDetector.detect("Google", "google", emptyMap()).family)
    }

    @Test
    fun liveThrottleAdmitsAtMostTheRate() {
        val t = LiveThrottle(5)
        var sent = 0
        for (i in 0 until 100) if (t.admit(i * 100_000_000L)) sent++ // 10 Hz for 10 s
        assertEquals(50, sent)
        t.rateHz = 1
        t.reset()
        sent = 0
        for (i in 0 until 100) if (t.admit(i * 100_000_000L)) sent++
        assertEquals(11, sent) // slots at 0, 1, …, 10 s; the last is taken at 9.9 s within the 10 % tolerance
        sent = 0
        for (i in 100 until 1100) if (t.admit(i * 100_000_000L)) sent++ // 100 s more: exactly the rate
        assertEquals(100, sent)
        try {
            t.rateHz = 3
            fail("3 Hz is not a live rate")
        } catch (e: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun storageBudgetDeletesOldestDeletableFirstAndNeverTheRest() {
        val rides = listOf(
            StorageBudget.RawRide("c", 3, 100, deletable = true),
            StorageBudget.RawRide("a", 1, 100, deletable = false),
            StorageBudget.RawRide("b", 2, 100, deletable = true),
        )
        assertEquals(listOf("b"), StorageBudget.toDelete(rides, 200))
        assertEquals(listOf("b", "c"), StorageBudget.toDelete(rides, 0))
        assertEquals(emptyList<String>(), StorageBudget.toDelete(rides, 300))
    }

    @Test
    fun warningGateSendsEdgesClearsAndRateLimits() {
        val g = WarningGate(30_000)
        assertNotNull(g.raise(WarningCode.LOW_BATTERY, Severity.WARN, "r", 0, mapOf("pct" to 15)))
        assertNull(g.raise(WarningCode.LOW_BATTERY, Severity.WARN, "r", 1_000))
        val esc = g.raise(WarningCode.LOW_BATTERY, Severity.CRITICAL, "r", 2_000, mapOf("pct" to 5))
        assertEquals(Severity.CRITICAL, esc?.severity) // escalation is never rate-limited
        val cleared = g.clear(WarningCode.LOW_BATTERY, "r", 3_000)!!
        assertEquals(Severity.INFO, cleared.severity)
        assertEquals(true, cleared.details["cleared"])
        assertNull(g.clear(WarningCode.LOW_BATTERY, "r", 4_000))
        assertNull(g.raise(WarningCode.LOW_BATTERY, Severity.WARN, "r", 5_000)) // within 30 s of the clear
        assertNotNull(g.raise(WarningCode.LOW_BATTERY, Severity.WARN, "r", 40_000))
        assertNotNull(g.once(WarningCode.IMU_GAP, Severity.WARN, "r", 0))
        assertNull(g.once(WarningCode.IMU_GAP, Severity.WARN, "r", 29_999))
        assertNotNull(g.once(WarningCode.IMU_GAP, Severity.WARN, "r", 30_000))
    }

    @Test
    fun warningJsonMatchesTheJsShape() {
        val w = WarningEvent(WarningCode.ENGINE_DISCONNECTED, Severity.CRITICAL, null, 42, mapOf("a" to 1, "b" to null, "c" to "x", "d" to true))
        assertEquals(
            """{"code":"engine_disconnected","severity":"critical","rideId":null,"atUtcMs":42,"details":{"a":1,"b":null,"c":"x","d":true}}""",
            w.toJson().toString(),
        )
    }

    @Test
    fun sensorHealthFindsGapsLowRatesAndLag() {
        val h = SensorHealth()
        var t = 0L
        repeat(2_000) { // 10 s at 200 Hz, delivered 50 ms late
            h.onSample(SensorHealth.Stream.ACCEL, t, t + 50_000_000L)
            t += 5_000_000L
        }
        t += 800_000_000L // a 0.8 s hole
        repeat(2_200) {
            h.onSample(SensorHealth.Stream.ACCEL, t, t + 900_000_000L)
            t += 10_000_000L // 100 Hz
        }
        val gaps = h.takeGaps()
        assertEquals(1, gaps.size)
        assertEquals(0.805, gaps[0].gapS, 1e-9)
        assertTrue(h.takeGaps().isEmpty())
        assertTrue(h.lowRate(SensorHealth.Stream.ACCEL))
        assertFalse(h.lowRate(SensorHealth.Stream.GYRO))
        assertTrue(h.lagging())
        assertTrue(h.silent(SensorHealth.Stream.ACCEL, t + 2_000_000_000L))
        assertFalse(h.silent(SensorHealth.Stream.GYRO, t + 2_000_000_000L)) // never seen
    }

    @Test
    fun gnssWatchReportsLossOnlyWhileMovingAndTheRegain() {
        val w = GnssWatch()
        w.onFix(0)
        assertNull(w.evaluate(4_000_000_000L, moving = true))
        assertNull(w.evaluate(9_000_000_000L, moving = false))
        val lost = w.evaluate(9_000_000_000L, moving = true)
        assertTrue(lost is GnssWatch.Lost)
        assertNull(w.evaluate(10_000_000_000L, moving = true))
        w.onFix(12_000_000_000L)
        val back = w.evaluate(12_500_000_000L, moving = true)
        assertEquals(12.0, (back as GnssWatch.Regained).gapS, 1e-9)
    }

    @Test
    fun bikeGeometryRoundTripsAndIsLenient() {
        val g = app.ridebuddy.core.model.BikeGeometry(120.0, 160.0, app.ridebuddy.core.model.LeanClass.STREET)
        val o = StartRideOptions("bike-1", null, true, null, false, FeatureFlags(), 5, bike = g)
        assertEquals(o, StartRideOptions.fromJson(o.toJson().toString()))
        // Odd values only lose precision of bike lean; they never block a ride.
        val odd = StartRideOptions.fromJson(
            """{"mountIsHandlebar":true,"featureFlags":{},"bike":{"tyreFrontWidthMm":9000,"tyreRearWidthMm":"x","leanClass":"HYPERBIKE"}}""",
        )
        assertEquals(null, odd.bike)
        val partial = StartRideOptions.fromJson("""{"featureFlags":{},"bike":{"tyreRearWidthMm":140,"leanClass":"RETRO"}}""")
        assertEquals(app.ridebuddy.core.model.BikeGeometry(null, 140.0, app.ridebuddy.core.model.LeanClass.RETRO), partial.bike)
        assertEquals(null, StartRideOptions.fromJson("""{"featureFlags":{}}""").bike)
    }

    @Test
    fun bikeOverrideIsStrictAndDistinguishesNoGeometry() {
        val g = app.ridebuddy.core.model.BikeGeometry(80.0, 100.0, app.ridebuddy.core.model.LeanClass.COMMUTER)
        assertEquals(
            BikeOverride("bike-2", g),
            BikeOverride.fromJson("""{"bikeId":"bike-2","bike":{"tyreFrontWidthMm":80,"tyreRearWidthMm":100,"leanClass":"COMMUTER"}}"""),
        )
        // "No bike" / a bike without known tyres: no geometry, core's default k.
        assertEquals(BikeOverride(null, null), BikeOverride.fromJson("""{"bikeId":null,"bike":null}"""))
        assertEquals(BikeOverride("b", null), BikeOverride.fromJson("""{"bikeId":"b","bike":{"tyreFrontWidthMm":null,"tyreRearWidthMm":null,"leanClass":null}}"""))
        assertEquals(
            BikeOverride("b", app.ridebuddy.core.model.BikeGeometry(null, 140.0, null)),
            BikeOverride.fromJson("""{"bikeId":"b","bike":{"tyreRearWidthMm":140}}"""),
        )
        val bad = listOf(
            "not json",
            "[]",
            """{"bike":null}""", // bikeId key required
            """{"bikeId":null}""", // bike key required
            """{"bikeId":7,"bike":null}""",
            """{"bikeId":"","bike":null}""",
            """{"bikeId":"b","bike":"STREET"}""",
            """{"bikeId":"b","bike":{"tyreFrontWidthMm":9000}}""",
            """{"bikeId":"b","bike":{"tyreFrontWidthMm":39.9}}""",
            """{"bikeId":"b","bike":{"tyreRearWidthMm":"140"}}""",
            """{"bikeId":"b","bike":{"tyreRearWidthMm":-120}}""",
            """{"bikeId":"b","bike":{"leanClass":"HYPERBIKE"}}""",
        )
        for (text in bad) {
            try {
                BikeOverride.fromJson(text)
                fail("accepted $text")
            } catch (e: EngineException) {
                assertEquals(text, ErrorCode.INVALID_ARGUMENT, e.code)
            }
        }
    }

    @Test
    fun startOptionsRoundTripAndRejectBadInput() {
        val o = StartRideOptions("bike-1", Placement.BODY, false, "{}", true, FeatureFlags(obdBikeHealth = true), 2)
        assertEquals(o, StartRideOptions.fromJson(o.toJson().toString()))
        val js = """{"bikeId":null,"declaredPlacement":null,"mountIsHandlebar":true,"baselineProfileJson":null,"selfTest":false,
            |"featureFlags":{"obd_bike_health":false,"crash_detection":false}}""".trimMargin()
        assertEquals(5, StartRideOptions.fromJson(js).liveRateHz)
        for (bad in listOf("[]", "not json", """{"declaredPlacement":"UNKNOWN"}""", """{"liveRateHz":3}""", """{"declaredPlacement":"POCKET"}""")) {
            try {
                StartRideOptions.fromJson(bad)
                fail("accepted $bad")
            } catch (e: EngineException) {
                assertEquals(ErrorCode.INVALID_ARGUMENT, e.code)
            }
        }
    }

    @Test
    fun engineExceptionCarriesDetailsForTheJsWrapper() {
        val e = EngineException(ErrorCode.PERMISSION_DENIED, "no location", mapOf("permission" to "location"))
        assertEquals("no location\n@details {\"permission\":\"location\"}", e.wireMessage())
        assertEquals("plain", EngineException(ErrorCode.INTERNAL, "plain").wireMessage())
        assertEquals(ErrorCode.INTERNAL, ErrorCode.parse("nope"))
    }

    @Test
    fun jsonHelpersReadTypedValues() {
        val o = J.parseObject("""{"s":"x","n":3,"d":2.5,"b":true,"z":null,"big":1e3,"o":{"k":1},"a":[1]}""")
        assertEquals("x", o.str("s"))
        assertNull(o.str("n"))
        assertEquals(3L, o.long("n"))
        assertEquals(1000L, o.long("big"))
        assertNull(o.long("d"))
        assertEquals(2.5, o.double("d")!!, 0.0)
        assertEquals(true, o.bool("b"))
        assertNull(o.bool("z"))
        assertEquals(1, o.obj("o")?.int("k"))
        assertEquals(1, o.arr("a")?.size)
        assertEquals("""{"nan":null,"list":[1,"a"]}""", J.obj("nan" to Double.NaN, "list" to listOf(1, "a")).toString())
    }
}
