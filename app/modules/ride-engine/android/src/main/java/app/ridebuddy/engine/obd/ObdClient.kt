package app.ridebuddy.engine.obd

import app.ridebuddy.core.sensor.ObdSignal
import app.ridebuddy.engine.logic.ErrorCode

/** What the adapter and the bike told us during [ObdClient.initialize] (also the `obd_compat_reports` payload). */
data class ObdSessionInfo(
    val elmVersion: String?,
    val isStn: Boolean,
    val protocol: ObdProtocol,
    val supportedPids: Set<Int>,
    val batteryVoltage: Double?,
) {
    /** CONTRACTS §6.4 signal ids the engine can read on this bike. */
    val supportedSignals: List<Int>
        get() = supportedPids.mapNotNull { PidCatalog.PIDS[it] }.flatMap { p ->
            p.decode(IntArray(p.bytes)).map { it.first.id }
        }.distinct().sorted()
}

/**
 * ELM327 session logic over an [ElmLink] (docs/research/engine.md §7.2): the init sequence with the two-wheeler
 * protocol fallbacks, the supported-PID discovery, one polling round and DTC reads (read-only; no Mode 04 in v1).
 */
class ObdClient(private val link: ElmLink, private val log: (String) -> Unit = {}) {
    var info: ObdSessionInfo? = null
        private set

    private fun send(command: String, timeoutMs: Long = 2_000): ElmResponse {
        val raw = link.exchange(command, timeoutMs)
        return ElmResponseParser.parse(raw, command).also { r -> if (!r.ok) log("$command → ${r.error}") }
    }

    /**
     * Resets and configures the adapter, finds the bus protocol (auto first, then CAN 11/500, KWP fast init, KWP 5-baud
     * and ISO 9141-2) and reads the supported-PID bitmaps. Throws `OBD_PROTOCOL_ERROR` when no protocol answers.
     */
    fun initialize(): ObdSessionInfo {
        val banner = send("ATZ", 3_000)
        val elm = (banner.lines + banner.raw.lines()).firstNotNullOfOrNull { ELM_VERSION.find(it)?.value }
        for (cmd in listOf("ATE0", "ATL0", "ATS0", "ATH1")) {
            val r = send(cmd)
            if (r.error == ElmError.UNKNOWN_COMMAND) obdError(ErrorCode.OBD_PROTOCOL_ERROR, "adapter rejected $cmd")
        }
        send("ATAT1") // adaptive timing; some clones answer "?"
        val version = send("ATI").lines.firstOrNull() ?: elm
        val isStn = send("STI").let { it.ok && it.lines.any { l -> l.uppercase().startsWith("STN") } }
        val volts = send("ATRV").lines.firstOrNull()?.trim()?.removeSuffix("V")?.toDoubleOrNull()

        var first: ElmResponse? = null
        for (p in PROTOCOL_ORDER) {
            send("ATSP$p")
            val r = send("0100", 12_000)
            if (r.ok && r.lines.isNotEmpty()) {
                first = r
                break
            }
        }
        val reply = first ?: obdError(ErrorCode.OBD_PROTOCOL_ERROR, "no OBD protocol answered (tried ${PROTOCOL_ORDER.joinToString()})")
        val protocol = ObdProtocol.fromDpn(send("ATDPN").lines.firstOrNull().orEmpty())
            ?: obdError(ErrorCode.OBD_PROTOCOL_ERROR, "unknown protocol from ATDPN")
        val supported = LinkedHashSet<Int>()
        var bitmapReply: ElmResponse? = reply
        var base = 0x00
        while (bitmapReply != null) {
            val msg = ElmFrames.preferred(ElmFrames.messages(bitmapReply.lines, protocol), protocol) ?: break
            val b = IntArray(msg.data.size) { msg.data[it].toInt() and 0xFF }
            if (b.size < 6 || b[0] != 0x41 || b[1] != base) break
            supported.addAll(PidCatalog.supportedFromBitmap(base, b.copyOfRange(2, 6)))
            val next = base + 0x20
            if (next > 0x40 || next !in supported) break
            base = next
            bitmapReply = send("01%02X".format(next), 4_000).takeIf { it.ok }
        }
        supported.removeAll { it % 0x20 == 0 } // the bitmap PIDs themselves
        val i = ObdSessionInfo(version, isStn, protocol, supported, volts)
        info = i
        log("initialized: ${protocol.description}, ${supported.size} PIDs, elm=$version, stn=$isStn")
        return i
    }

    /**
     * Requests [pids] (one request; up to 6 PIDs on CAN) and returns the decoded signals per PID. A PID missing in the
     * reply (or `NO DATA`) is absent from the map.
     */
    fun read(pids: List<Int>): Map<Int, List<Pair<ObdSignal, Double>>> {
        val i = info ?: obdError(ErrorCode.OBD_NOT_CONNECTED, "adapter not initialized")
        require(pids.isNotEmpty() && pids.size <= (if (i.protocol.isCan) 6 else 1)) { "bad PID batch" }
        val r = send("01" + pids.joinToString("") { "%02X".format(it) }, 2_000)
        if (!r.ok) return emptyMap()
        val msgs = ElmFrames.messages(r.lines, i.protocol)
        val ecu = ElmFrames.preferred(msgs, i.protocol)?.ecu ?: return emptyMap()
        // An ECU may answer a multi-PID request with several messages; merge them (first answer per PID wins).
        val out = LinkedHashMap<Int, List<Pair<ObdSignal, Double>>>()
        for (m in msgs) if (m.ecu == ecu) for ((pid, v) in PidCatalog.decodeMode01(m.data)) if (pid in pids) out.putIfAbsent(pid, v)
        return out
    }

    /** The adapter's own voltage reading at the OBD socket (`ATRV`, ≈ battery voltage), or null. */
    fun readAdapterVoltage(): Double? = send("ATRV").lines.firstOrNull()?.trim()?.removeSuffix("V")?.toDoubleOrNull()

    /** Stored (Mode 03) and pending (Mode 07) trouble codes of the engine ECU. */
    fun readDtcs(): Pair<List<String>, List<String>> {
        val i = info ?: obdError(ErrorCode.OBD_NOT_CONNECTED, "adapter not initialized")
        fun mode(cmd: String, reply: Int): List<String> {
            val r = send(cmd, 5_000)
            if (r.error == ElmError.NO_DATA) return emptyList()
            if (!r.ok) obdError(ErrorCode.OBD_PROTOCOL_ERROR, "$cmd failed: ${r.error}")
            val msgs = ElmFrames.messages(r.lines, i.protocol)
            val ecu = ElmFrames.preferred(msgs, i.protocol)?.ecu ?: return emptyList()
            return DtcDecoder.decode(msgs.filter { it.ecu == ecu }.map { it.data }, i.protocol.isCan, reply)
        }
        return mode("03", 0x43) to mode("07", 0x47)
    }

    companion object {
        /** `ATSP` order: automatic, CAN 11/500, KWP fast init, KWP 5-baud, ISO 9141-2 (research §7.2 for two-wheelers). */
        val PROTOCOL_ORDER = listOf("0", "6", "5", "4", "3")
        private val ELM_VERSION = Regex("ELM327\\s*v?\\d+(\\.\\d+)?", RegexOption.IGNORE_CASE)
    }
}

/**
 * Polling schedule (research §7.3): RPM and throttle fastest, speed and load next, temperatures, voltage, O2 and fuel trims
 * every 5–10 s, MIL/DTC count every 60 s. `NO DATA` backs a PID off (×2 up to 5 s); 3 in a row drop it for the session.
 */
class ObdPoller(supported: Set<Int>, private val maxBatch: Int) {
    private class Item(val pid: Int, val intervalMs: Long, var dueMs: Long = 0, var backoffMs: Long = 0, var misses: Int = 0)

    private val items: MutableList<Item> = SCHEDULE.filter { (pid, _) -> pid in supported && pid in PidCatalog.PIDS }
        .map { (pid, interval) -> Item(pid, interval) }.toMutableList()

    val active: List<Int> get() = items.map { it.pid }

    /** The PIDs to request now (most overdue first, at most [maxBatch]); empty when nothing is due. */
    fun due(nowMs: Long): List<Int> =
        items.filter { it.dueMs <= nowMs }.sortedWith(compareBy({ it.dueMs }, { SCHEDULE_ORDER[it.pid] })).take(maxBatch).map { it.pid }

    /** Milliseconds until the next PID is due (0 when one is due now; null when nothing is left to poll). */
    fun waitMs(nowMs: Long): Long? = items.minOfOrNull { it.dueMs }?.let { maxOf(0, it - nowMs) }

    fun onResult(pid: Int, answered: Boolean, nowMs: Long) {
        val item = items.firstOrNull { it.pid == pid } ?: return
        if (answered) {
            item.misses = 0
            item.backoffMs = 0
            item.dueMs = nowMs + item.intervalMs
            return
        }
        item.misses++
        if (item.misses >= 3) {
            items.remove(item)
            return
        }
        item.backoffMs = if (item.backoffMs == 0L) 500 else minOf(item.backoffMs * 2, 5_000)
        item.dueMs = nowMs + maxOf(item.intervalMs, item.backoffMs)
    }

    companion object {
        val SCHEDULE: List<Pair<Int, Long>> = listOf(
            0x0C to 250L, 0x11 to 250L, 0x0D to 500L, 0x04 to 500L, 0x0B to 1_000L, 0x10 to 1_000L,
            0x05 to 5_000L, 0x0F to 5_000L, 0x42 to 5_000L, 0x14 to 10_000L, 0x06 to 10_000L, 0x07 to 10_000L,
            0x0E to 2_000L, 0x1F to 10_000L, 0x01 to 60_000L,
        )
        private val SCHEDULE_ORDER = SCHEDULE.mapIndexed { i, (pid, _) -> pid to i }.toMap()
    }
}
