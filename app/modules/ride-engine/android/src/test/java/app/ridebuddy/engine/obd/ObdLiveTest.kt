package app.ridebuddy.engine.obd

import app.ridebuddy.core.sensor.ObdSignal
import app.ridebuddy.engine.logic.double
import app.ridebuddy.engine.logic.int
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Bike Health live snapshot (`obdGetLive`, engine.md §16) fed from a simulated ELM327 transcript. */
class ObdLiveTest {
    private class Script(private val replies: Map<String, String>) : ElmLink {
        override fun exchange(command: String, timeoutMs: Long): String = (replies[command] ?: replies["*"] ?: "?") + "\r\r>"
    }

    /** A single-cylinder-like K-line ECU: RPM, coolant, throttle and the MIL/DTC status only; no 0x42 module voltage. */
    private val kLine = mapOf(
        "ATZ" to "ELM327 v2.1", "ATI" to "ELM327 v2.1", "STI" to "?", "ATRV" to "12.9V", "ATDPN" to "5",
        // K-line frames [fmt, F1, 10, data…, checksum]. 0100 bitmap 88 10 80 00 = PIDs 01, 05, 0C, 11.
        "0100" to "86F110410088108000E8", "010C" to "84F110410C1AF8D4", "0105" to "83F11041057AE8", "0111" to "83F110411140E8",
        "0101" to "86F110410181000000E8", "*" to "OK",
    )

    @Test
    fun snapshotCarriesOnlySupportedFreshValuesAndTheAdapterVoltage() {
        val c = ObdClient(Script(kLine))
        val info = c.initialize()
        assertEquals(ObdProtocol.KWP_FAST, info.protocol)
        assertEquals(setOf(0x01, 0x05, 0x0C, 0x11), info.supportedPids)
        assertEquals(12.9, c.readAdapterVoltage()!!, 1e-9)
        val snap = ObdLiveSnapshot()
        val poller = ObdPoller(info.supportedPids, 1)
        var now = 0L
        repeat(20) {
            for (pid in poller.due(now)) {
                val v = c.read(listOf(pid))[pid]
                poller.onResult(pid, v != null, now)
                v?.forEach { (s, x) -> snap.onSample(s, x, now) }
            }
            now += 250
        }
        snap.onAdapterVoltage(c.readAdapterVoltage(), now)
        val j = snap.toJson(now, connected = true, supportedSignals = info.supportedSignals)
        assertEquals(1726.0, j.double("engineRpm")!!, 1e-9)
        assertEquals(0x7A - 40.0, j.double("coolantTempC")!!, 1e-9)
        assertEquals(100.0 * 0x40 / 255.0, j.double("throttlePct")!!, 1e-9)
        assertEquals(1, j.int("dtcCount"))
        assertEquals("true", j["milOn"].toString())
        assertNull(j.double("batteryV")) // PID 0x42 not supported: never invented from ATRV
        assertEquals(12.9, j.double("adapterVoltageV")!!, 1e-9)
        assertNull(j.double("intakeAirTempC"))
        assertTrue(ObdSignal.ENGINE_RPM.id in info.supportedSignals && ObdSignal.INTAKE_AIR_TEMP.id !in info.supportedSignals)
        // stale values disappear
        val later = snap.toJson(now + ObdLiveSnapshot.MAX_AGE_MS + 1, connected = true, supportedSignals = info.supportedSignals)
        assertNull(later.double("engineRpm"))
        assertEquals(12.9, later.double("adapterVoltageV")!!, 1e-9)
        snap.clear()
        assertNull(snap.toJson(now, false, emptyList()).double("adapterVoltageV"))
    }
}
