package app.ridebuddy.engine.obd

import app.ridebuddy.core.sensor.ObdSignal
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** The ELM327 protocol layer against scripted adapter transcripts (CAN and K-line, clones and STN, failures). */
class ObdTest {
    /** Answers each command from [script] (exact command → reply; "*" = default) and records what was sent. */
    private class ScriptedLink(private val script: Map<String, String>) : ElmLink {
        val sent = ArrayList<String>()
        override fun exchange(command: String, timeoutMs: Long): String {
            sent.add(command)
            return (script[command] ?: script["*"] ?: "?") + "\r\r>"
        }
    }

    private val common = mapOf(
        "ATZ" to "\r\rELM327 v1.5",
        "ATE0" to "ATE0\rOK",
        "ATL0" to "OK",
        "ATS0" to "OK",
        "ATH1" to "OK",
        "ATAT1" to "OK",
        "ATI" to "ELM327 v1.5",
        "STI" to "?",
        "ATRV" to "12.6V",
        "*" to "OK",
    )

    @Test
    fun canAutoProtocolInitReadsBitmapsAndPollsSeveralPids() {
        val link = ScriptedLink(
            common + mapOf(
                "0100" to "SEARCHING...\r7E8064100BE3EB811",
                "ATDPN" to "A6",
                "0120" to "7E8064120A0000001",
                "0140" to "7E8064140C0000000",
                "010C0D11" to "7E806410C1AF80D32\r7E80341114D",
            ),
        )
        val c = ObdClient(link)
        val info = c.initialize()
        assertEquals(ObdProtocol.CAN_11_500, info.protocol)
        assertEquals("ELM327 v1.5", info.elmVersion)
        assertFalse(info.isStn)
        assertEquals(12.6, info.batteryVoltage!!, 1e-9)
        assertTrue(0x0C in info.supportedPids && 0x0D in info.supportedPids && 0x11 in info.supportedPids)
        assertTrue(0x42 in info.supportedPids)
        assertFalse(0x20 in info.supportedPids)
        assertTrue(ObdSignal.ENGINE_RPM.id in info.supportedSignals)
        // one CAN request answered by the engine ECU in two separate single-frame messages: both are merged
        val r = c.read(listOf(0x0C, 0x0D, 0x11))
        assertEquals(1726.0, r[0x0C]!!.single().second, 1e-9)
        assertEquals(50 / 3.6, r[0x0D]!!.single().second, 1e-9)
        assertEquals(100.0 * 0x4D / 255.0, r[0x11]!!.single().second, 1e-9)
    }

    @Test
    fun kLineFastInitIsFoundAfterAutoAndCanFail() {
        val link = ScriptedLink(
            common + mapOf(
                "STI" to "STN1110 v4.0.1",
                "ATSP0" to "OK",
                "ATSP6" to "OK",
                "ATSP5" to "OK",
                "ATDPN" to "5",
                "*" to "OK",
            ),
        )
        var protocol = "0"
        val k = object : ElmLink {
            override fun exchange(command: String, timeoutMs: Long): String {
                if (command.startsWith("ATSP")) protocol = command.substring(4)
                if (command == "0100") {
                    return when (protocol) {
                        "0" -> "SEARCHING...\rUNABLE TO CONNECT\r>"
                        "6" -> "CAN ERROR\r>"
                        "5" -> "BUS INIT: ...OK\r8311F14100BE1FA813A3\r>"
                        else -> "NO DATA\r>"
                    }
                }
                if (command == "010C") return "8411F1410C0FA0A7\r>"
                if (command == "03") return "8711F143013300000000AB\r8711F1430420C1230000CD\r>"
                if (command == "07") return "NO DATA\r>"
                return link.exchange(command, timeoutMs)
            }
        }
        val c = ObdClient(k)
        val info = c.initialize()
        assertEquals(ObdProtocol.KWP_FAST, info.protocol)
        assertTrue(info.isStn)
        assertTrue(0x0C in info.supportedPids)
        assertEquals(1000.0, c.read(listOf(0x0C))[0x0C]!!.single().second, 1e-9)
        val (stored, pending) = c.readDtcs()
        assertEquals(listOf("P0133", "P0420", "U0123"), stored)
        assertEquals(emptyList<String>(), pending)
        try {
            c.read(listOf(0x0C, 0x0D))
            fail("K-line takes one PID per request")
        } catch (e: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun noProtocolIsAProtocolError() {
        val link = ScriptedLink(common + mapOf("0100" to "UNABLE TO CONNECT"))
        try {
            ObdClient(link).initialize()
            fail("initialized without a bus")
        } catch (e: EngineException) {
            assertEquals(ErrorCode.OBD_PROTOCOL_ERROR, e.code)
        }
        assertEquals(ObdClient.PROTOCOL_ORDER.size, link.sent.count { it == "0100" })
    }

    @Test
    fun readingBeforeInitIsNotConnected() {
        try {
            ObdClient(ScriptedLink(common)).read(listOf(0x0C))
            fail("read without init")
        } catch (e: EngineException) {
            assertEquals(ErrorCode.OBD_NOT_CONNECTED, e.code)
        }
    }

    @Test
    fun parserStripsEchoSearchingAndBusInitAndFindsErrors() {
        assertEquals(listOf("41 0C 1A F8"), ElmResponseParser.parse("010C\r41 0C 1A F8\r\r>", "010C").lines)
        assertEquals(listOf("4100BE1FA813"), ElmResponseParser.parse("SEARCHING...\rBUS INIT: ...OK\r4100BE1FA813\r>", "0100").lines)
        assertEquals(ElmError.BUS_INIT_ERROR, ElmResponseParser.parse("BUS INIT: ...ERROR\r>", "0100").error)
        assertEquals(ElmError.NO_DATA, ElmResponseParser.parse("NO DATA\r>", "0105").error)
        assertEquals(ElmError.UNKNOWN_COMMAND, ElmResponseParser.parse("?\r>", "STI").error)
        assertEquals(ElmError.BUFFER_FULL, ElmResponseParser.parse("7E8 10 14\rBUFFER FULL\r>", "0902").error)
        assertTrue(ElmResponseParser.parse("OK\r>", "ATE0").ok)
    }

    @Test
    fun canMultiFrameIsReassembled() {
        val lines = listOf("7E8 10 14 49 02 01 4D 41 54", "7E8 21 34 30 34 30 31 33 41", "7E8 22 42 32 33 34 35 36 37", "7E9 03 41 0D 20")
        val msgs = ElmFrames.messages(lines, ObdProtocol.CAN_11_500)
        assertEquals(2, msgs.size)
        val vin = msgs.first { it.ecu == "7E8" }
        assertEquals(0x14, vin.data.size)
        assertEquals("MAT404013AB234567", String(vin.data.copyOfRange(3, vin.data.size)))
        assertEquals("7E9", ElmFrames.preferred(msgs.filter { it.ecu == "7E9" }, ObdProtocol.CAN_11_500)!!.ecu)
        assertEquals("7E8", ElmFrames.preferred(msgs, ObdProtocol.CAN_11_500)!!.ecu)
    }

    @Test
    fun dtcDecodingCoversLettersCanCountsAndPadding() {
        assertEquals("P0133", DtcDecoder.code(0x01, 0x33))
        assertEquals("C1234", DtcDecoder.code(0x52, 0x34))
        assertEquals("B2A00", DtcDecoder.code(0xAA, 0x00))
        assertEquals("U3FFF", DtcDecoder.code(0xFF, 0xFF))
        val can = byteArrayOf(0x43, 0x02, 0x01, 0x33, 0x04, 0x20, 0x00, 0x00)
        assertEquals(listOf("P0133", "P0420"), DtcDecoder.decode(listOf(can), isCan = true, modeReply = 0x43))
        val none = byteArrayOf(0x43, 0x00)
        assertEquals(emptyList<String>(), DtcDecoder.decode(listOf(none), isCan = true, modeReply = 0x43))
        val wrongMode = byteArrayOf(0x47, 0x01, 0x01, 0x33)
        assertEquals(emptyList<String>(), DtcDecoder.decode(listOf(wrongMode), isCan = true, modeReply = 0x43))
    }

    @Test
    fun pidFormulasAndBitmaps() {
        fun one(pid: Int, vararg data: Int) =
            PidCatalog.decodeMode01(byteArrayOf(0x41, pid.toByte(), *data.map { it.toByte() }.toByteArray()))[pid]!!
        assertEquals(50.0, one(0x05, 90).single().second, 1e-9)
        assertEquals(101_000.0, one(0x0B, 101).single().second, 1e-9)
        assertEquals(0.0256, one(0x10, 0x0A, 0x00).single().second, 1e-12)
        assertEquals(-50.0, one(0x06, 64).single().second, 1e-9)
        assertEquals(14.2, one(0x42, 0x37, 0x78).single().second, 1e-9)
        assertEquals(Math.toRadians(10.0), one(0x0E, 148).single().second, 1e-12)
        val mil = one(0x01, 0x83, 0, 0, 0).toMap()
        assertEquals(1.0, mil[ObdSignal.MIL_ON]!!, 0.0)
        assertEquals(3.0, mil[ObdSignal.DTC_COUNT]!!, 0.0)
        assertEquals(setOf(0x01, 0x03, 0x20), PidCatalog.supportedFromBitmap(0, intArrayOf(0xA0, 0, 0, 0x01)))
        assertTrue(PidCatalog.decodeMode01(byteArrayOf(0x41, 0x0C, 0x1A)).isEmpty()) // short
        assertTrue(PidCatalog.decodeMode01(byteArrayOf(0x7F, 0x01, 0x12)).isEmpty()) // negative response
    }

    @Test
    fun protocolNumbersFromAtdpn() {
        assertEquals(ObdProtocol.CAN_11_500, ObdProtocol.fromDpn("A6"))
        assertEquals(ObdProtocol.KWP_FAST, ObdProtocol.fromDpn("5"))
        assertEquals(ObdProtocol.J1939, ObdProtocol.fromDpn("A"))
        assertNull(ObdProtocol.fromDpn("Z"))
        assertNull(ObdProtocol.fromDpn(""))
    }

    @Test
    fun pollerPrioritisesBacksOffAndDropsSilentPids() {
        val p = ObdPoller(setOf(0x0C, 0x05, 0x0D, 0x99), maxBatch = 1)
        assertEquals(listOf(0x0C, 0x0D, 0x05), p.active)
        assertEquals(listOf(0x0C), p.due(0))
        p.onResult(0x0C, true, 0)
        assertEquals(listOf(0x0D), p.due(0))
        p.onResult(0x0D, false, 0)
        p.onResult(0x05, true, 0)
        assertEquals(250L, p.waitMs(0))
        assertEquals(listOf(0x0C), p.due(250))
        p.onResult(0x0D, false, 1_000)
        p.onResult(0x0D, false, 3_000)
        assertFalse(0x0D in p.active)
        val can = ObdPoller(setOf(0x0C, 0x11, 0x0D, 0x04, 0x05, 0x0F, 0x42), maxBatch = 6)
        assertEquals(6, can.due(0).size)
        assertNull(ObdPoller(emptySet(), 1).waitMs(0))
    }
}
