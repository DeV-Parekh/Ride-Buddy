package app.ridebuddy.engine.logic

import app.ridebuddy.engine.logic.CrashAlarm.Action
import app.ridebuddy.engine.logic.CrashAlarm.CrashInput
import app.ridebuddy.engine.logic.CrashAlarm.EndReason
import app.ridebuddy.engine.logic.CrashAlarm.Phase
import app.ridebuddy.engine.record.SosStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.nio.file.Files

/** The crash alarm state machine and SOS texts (docs/research/engine.md §15). */
class CrashAlarmTest {
    private val armed = CrashInput(candidate = false, eventTNs = null, coreState = "ARMED")
    private fun candidate(ev: Long = 42L) = CrashInput(candidate = true, eventTNs = ev, coreState = "COUNTDOWN")

    @Test
    fun countdownExpiresIntoOneSosAndKeepsSoundingThenSilences() {
        val a = CrashAlarm()
        assertTrue(a.tick(0, armed).isEmpty())
        assertEquals(listOf(Action.StartAlarm(CrashAlarm.Cause.CRASH, 42L)), a.tick(1_000, candidate()))
        assertEquals(30, a.remainingS(1_000))
        assertEquals(1, a.remainingS(30_500))
        assertTrue(a.tick(30_999, candidate()).isEmpty())
        assertEquals(listOf(Action.SendSos), a.tick(31_000, candidate()))
        assertEquals(Phase.SENDING, a.phase)
        assertTrue(a.tick(32_000, candidate()).isEmpty()) // never twice
        a.onSosResult(sent = 2, failedCount = 0, composer = false)
        assertEquals(Phase.SENT, a.phase)
        assertTrue(a.tick(31_000 + CrashAlarm.SOUND_AFTER_SOS_MS - 1, candidate()).isEmpty())
        assertEquals(listOf(Action.Silence), a.tick(31_000 + CrashAlarm.SOUND_AFTER_SOS_MS, candidate()))
        assertTrue(a.active)
    }

    @Test
    fun imOkCancelsAndTheSameEventDoesNotRingAgainButANewOneDoes() {
        val a = CrashAlarm()
        a.tick(0, candidate(7))
        assertEquals(listOf(Action.StopAlarm(EndReason.USER_OK)), a.userOk(5_000))
        assertEquals(Phase.CANCELLED, a.phase)
        // core keeps reporting the same candidate until riding resumes: no new alarm
        assertTrue(a.tick(6_000, candidate(7)).isEmpty())
        assertTrue(a.tick(40_000, candidate(7)).isEmpty())
        // riding resumed in core, then a new event later
        assertTrue(a.tick(50_000, armed).isEmpty())
        assertEquals(listOf(Action.StartAlarm(CrashAlarm.Cause.CRASH, 99L)), a.tick(60_000, candidate(99)))
    }

    @Test
    fun ridingResumedEndsTheCountdownWithoutSos() {
        val a = CrashAlarm()
        a.tick(0, candidate())
        assertEquals(listOf(Action.StopAlarm(EndReason.RIDING_RESUMED)), a.tick(12_000, CrashInput(false, 42L, "CANCELLED")))
        assertEquals(EndReason.RIDING_RESUMED, a.endReason)
        assertFalse(a.active)
    }

    @Test
    fun movingAgainAfterSosSendsOneUpdateAndImOkSendsAllClear() {
        val a = CrashAlarm()
        a.tick(0, candidate())
        a.tick(30_000, candidate())
        a.onSosResult(1, 1, composer = false)
        assertEquals(listOf(Action.SendMovingAgain), a.tick(40_000, CrashInput(false, 42L, "CANCELLED")))
        assertTrue(a.tick(41_000, CrashInput(false, 42L, "CANCELLED")).isEmpty())
        assertEquals(listOf(Action.SendAllClear, Action.StopAlarm(EndReason.USER_OK)), a.userOk(50_000))
    }

    @Test
    fun composerFallbackNeverSendsAllClearBySms() {
        val a = CrashAlarm()
        a.tick(0, candidate())
        a.tick(30_000, candidate())
        a.onSosResult(sent = 0, failedCount = 0, composer = true)
        assertEquals(Phase.COMPOSER, a.phase)
        assertEquals(listOf(Action.StopAlarm(EndReason.USER_OK)), a.userOk(31_000))
    }

    @Test
    fun aTestRunsTheCountdownAndNeverSends() {
        val a = CrashAlarm()
        assertTrue(a.startTest(0))
        assertEquals(30, a.remainingS(0))
        val all = (0..40).flatMap { a.tick(it * 1_000L, null) }
        assertFalse(all.any { it is Action.SendSos })
        assertEquals(listOf(Action.StopAlarm(EndReason.TEST_COMPLETE)), all)
        assertEquals(Phase.TEST_DONE, a.phase)
        // the ride stopping or the flag going off does not touch a test
        assertTrue(a.startTest(50_000))
        assertTrue(a.abort(51_000, EndReason.RIDE_STOPPED).isEmpty())
        assertEquals(listOf(Action.StopAlarm(EndReason.USER_OK)), a.userOk(52_000))
    }

    @Test
    fun aRealCandidateTakesOverATestAndATestCannotHideARealAlarm() {
        val a = CrashAlarm()
        a.startTest(0)
        assertEquals(listOf(Action.StartAlarm(CrashAlarm.Cause.CRASH, 42L)), a.tick(5_000, candidate()))
        assertEquals(30, a.remainingS(5_000))
        assertFalse(a.startTest(6_000))
        assertEquals(listOf(Action.SendSos), a.tick(35_000, candidate()))
    }

    @Test
    fun rideStopAndFlagOffEndARealAlarm() {
        val a = CrashAlarm()
        a.tick(0, candidate())
        assertEquals(listOf(Action.StopAlarm(EndReason.RIDE_STOPPED)), a.abort(1_000, EndReason.RIDE_STOPPED))
        val b = CrashAlarm()
        b.tick(0, candidate())
        assertEquals(listOf(Action.StopAlarm(EndReason.FLAG_OFF)), b.abort(1_000, EndReason.FLAG_OFF))
        assertTrue(b.abort(2_000, EndReason.FLAG_OFF).isEmpty())
    }

    @Test
    fun noInputMeansNothingHappens() {
        val a = CrashAlarm()
        repeat(100) { assertTrue(a.tick(it * 1_000L, null).isEmpty()) }
        assertEquals(Phase.IDLE, a.phase)
        assertTrue(a.userOk(1).isEmpty())
    }

    // ---------------------------------------------------------------------------------------------- config & texts

    @Test
    fun phoneNumbersAreNormalisedOrRejected() {
        assertEquals("+919876543210", PhoneNumbers.normalize(" +91 98765-43210 "))
        assertEquals("09876543210", PhoneNumbers.normalize("(098) 765.43210"))
        assertNull(PhoneNumbers.normalize("12345"))
        assertNull(PhoneNumbers.normalize("+1234567890123456"))
        assertNull(PhoneNumbers.normalize("98765abc10"))
        assertNull(PhoneNumbers.normalize("++919876543210"))
        assertNull(PhoneNumbers.normalize(""))
    }

    @Test
    fun configValidatesAndStoredGarbageReadsAsNotConsented() {
        val ok = SosConfig.fromJson(
            J.parseObject("""{"contacts":[{"name":" Asha ","phone":"+91 98765 43210"}],"riderName":"Dev","consentGranted":true,"consentNoticeVersion":"sos-1"}"""),
            123,
        )
        assertEquals(listOf(SosContact("Asha", "+919876543210")), ok.contacts)
        assertTrue(ok.consentGranted)
        assertEquals(ok, SosConfig.fromStored(ok.toJson().toString()))
        for (bad in listOf(
            """{"contacts":[{"name":"","phone":"9876543210"}]}""",
            """{"contacts":[{"name":"A","phone":"123"}]}""",
            """{"contacts":[{"name":"A","phone":"9876543210"},{"name":"B","phone":"98765 43210"}]}""",
            """{"contacts":${(1..6).joinToString(",", "[", "]") { """{"name":"A$it","phone":"98765432$it$it"}""" }}}""",
            """{"contacts":"x"}""",
        )) {
            try {
                SosConfig.fromJson(J.parseObject(bad), 0)
                fail("accepted $bad")
            } catch (e: EngineException) {
                assertEquals(ErrorCode.INVALID_ARGUMENT, e.code)
            }
        }
        assertFalse(SosConfig.fromStored("{not json").consentGranted)
        assertFalse(SosConfig.fromStored(null).consentGranted)
    }

    @Test
    fun storeRoundTripsAndAnEmptyConfigDeletesTheFile() {
        val root = Files.createTempDirectory("sos").toFile()
        val s = SosStore(root)
        assertFalse(s.read().consentGranted)
        val c = SosConfig(listOf(SosContact("Asha", "+919876543210")), "Dev", true, "sos-1", 5)
        s.write(c)
        assertEquals(c, s.read())
        s.write(SosConfig())
        assertFalse(java.io.File(root, "engine/sos.json").exists())
    }

    @Test
    fun textsArePlainAsciiWithALinkAndFitFewSegments() {
        val loc = SosLocation(12.971598, 77.594566, 8.4, 20.0, "gnss")
        val t = 1_762_250_000_000L
        val sos = SosMessage.sos("Dev", t, "Asia/Kolkata", loc)
        assertTrue(sos, sos.contains("https://maps.google.com/?q=12.97160,77.59457"))
        assertTrue(sos, sos.contains("+/-8 m, now"))
        assertTrue(sos.all { it in ' '..'~' })
        assertTrue(sos.length <= 306) // two GSM-7 segments of 153
        val none = SosMessage.sos("देव", t, "Asia/Kolkata", null)
        assertTrue(none, none.contains("Location unknown"))
        assertTrue(none.all { it in ' '..'~' })
        val old = SosMessage.sos(null, t, "Bad/Zone", loc.copy(ageS = 600.0, accuracyM = null))
        assertTrue(old, old.contains("A Ride Buddy rider") && old.contains("10 min old"))
        assertTrue(SosMessage.allClear("Dev", t, "Asia/Kolkata").contains("I'M OK"))
        assertTrue(SosMessage.movingAgain("Dev", t, "Asia/Kolkata", loc).contains("moving at riding speed"))
        assertEquals("smsto:+911;+922", SosMessage.composerUri(listOf("+911", "+922")))
    }
}
