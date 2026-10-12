package app.ridebuddy.engine.obd

import app.ridebuddy.core.sensor.ObdSignal

/**
 * Mode 01 PIDs the engine reads (CONTRACTS §6.4 signals, SAE J1979 formulas; docs/research/engine.md §7.2), in SI /
 * contract units.
 */
object PidCatalog {
    class Pid(val pid: Int, val bytes: Int, val decode: (IntArray) -> List<Pair<ObdSignal, Double>>)

    private fun one(signal: ObdSignal, f: (IntArray) -> Double): (IntArray) -> List<Pair<ObdSignal, Double>> = { listOf(signal to f(it)) }

    val PIDS: Map<Int, Pid> = listOf(
        Pid(0x01, 4) { d -> listOf(ObdSignal.MIL_ON to (if (d[0] and 0x80 != 0) 1.0 else 0.0), ObdSignal.DTC_COUNT to (d[0] and 0x7F).toDouble()) },
        Pid(0x04, 1, one(ObdSignal.ENGINE_LOAD) { 100.0 * it[0] / 255.0 }),
        Pid(0x05, 1, one(ObdSignal.COOLANT_TEMP) { it[0] - 40.0 }),
        Pid(0x06, 1, one(ObdSignal.STFT_B1) { (it[0] - 128) * 100.0 / 128.0 }),
        Pid(0x07, 1, one(ObdSignal.LTFT_B1) { (it[0] - 128) * 100.0 / 128.0 }),
        Pid(0x0B, 1, one(ObdSignal.MAP) { it[0] * 1000.0 }),
        Pid(0x0C, 2, one(ObdSignal.ENGINE_RPM) { (256 * it[0] + it[1]) / 4.0 }),
        Pid(0x0D, 1, one(ObdSignal.VEHICLE_SPEED) { it[0] / 3.6 }),
        Pid(0x0E, 1, one(ObdSignal.TIMING_ADVANCE) { Math.toRadians(it[0] / 2.0 - 64.0) }),
        Pid(0x0F, 1, one(ObdSignal.INTAKE_AIR_TEMP) { it[0] - 40.0 }),
        Pid(0x10, 2, one(ObdSignal.MAF) { (256 * it[0] + it[1]) / 100.0 / 1000.0 }),
        Pid(0x11, 1, one(ObdSignal.THROTTLE_POS) { 100.0 * it[0] / 255.0 }),
        Pid(0x14, 2, one(ObdSignal.O2_B1S1_VOLTAGE) { it[0] / 200.0 }),
        Pid(0x1F, 2, one(ObdSignal.RUNTIME_SINCE_START) { (256 * it[0] + it[1]).toDouble() }),
        Pid(0x42, 2, one(ObdSignal.CONTROL_MODULE_VOLTAGE) { (256 * it[0] + it[1]) / 1000.0 }),
    ).associateBy { it.pid }

    /** PIDs from a "supported PIDs" reply `41 <base> A B C D` (bit 7 of A = base+1). */
    fun supportedFromBitmap(base: Int, bitmap: IntArray): Set<Int> {
        val out = LinkedHashSet<Int>()
        for (i in 0 until 32) {
            val byte = bitmap.getOrNull(i / 8) ?: break
            if (byte and (0x80 shr (i % 8)) != 0) out.add(base + 1 + i)
        }
        return out
    }

    /**
     * Decodes a Mode 01 reply payload `41 pid data [pid data …]` (one PID, or up to 6 on CAN). Unknown PIDs stop the
     * walk (their length is unknown); a short payload yields what was complete.
     */
    fun decodeMode01(payload: ByteArray): Map<Int, List<Pair<ObdSignal, Double>>> {
        val b = IntArray(payload.size) { payload[it].toInt() and 0xFF }
        if (b.isEmpty() || b[0] != 0x41) return emptyMap()
        val out = LinkedHashMap<Int, List<Pair<ObdSignal, Double>>>()
        var i = 1
        while (i < b.size) {
            val pid = b[i]
            val spec = PIDS[pid] ?: break
            if (i + 1 + spec.bytes > b.size) break
            out[pid] = spec.decode(b.copyOfRange(i + 1, i + 1 + spec.bytes))
            i += 1 + spec.bytes
        }
        return out
    }
}

/** Mode 03 / 07 / 0A trouble codes: two bytes each, `P0133` style (research §7.2). */
object DtcDecoder {
    private const val LETTERS = "PCBU"

    fun code(b1: Int, b2: Int): String =
        "${LETTERS[(b1 shr 6) and 0x03]}${(b1 shr 4) and 0x03}${"%X".format(b1 and 0x0F)}${"%X".format((b2 shr 4) and 0x0F)}${"%X".format(b2 and 0x0F)}"

    /**
     * Codes in the reply messages of one ECU. CAN replies are `43 <count> b1 b2 …`; K-line replies are `43 b1 b2 b1 b2
     * b1 b2` per message, padded with `00 00`.
     */
    fun decode(messages: List<ByteArray>, isCan: Boolean, modeReply: Int): List<String> {
        val out = ArrayList<String>()
        for (m in messages) {
            val b = IntArray(m.size) { m[it].toInt() and 0xFF }
            if (b.isEmpty() || b[0] != modeReply) continue
            var i = if (isCan) 2 else 1
            val limit = if (isCan && b.size > 1) minOf(b.size, 2 + 2 * b[1]) else b.size
            while (i + 1 < limit) {
                if (b[i] != 0 || b[i + 1] != 0) out.add(code(b[i], b[i + 1]))
                i += 2
            }
        }
        return out.distinct()
    }
}
