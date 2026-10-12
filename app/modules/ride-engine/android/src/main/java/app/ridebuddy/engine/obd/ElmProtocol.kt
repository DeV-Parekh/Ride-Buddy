package app.ridebuddy.engine.obd

import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode

/**
 * The ELM327 command/response link (docs/research/engine.md §7). One request at a time: [exchange] sends [command]
 * (without the CR) and returns everything the adapter printed before its `>` prompt. Implemented over BLE
 * (`ble/BleElmTransport`) or classic SPP later (research R10); tests use a scripted link. Blocking: callers run on the
 * OBD worker thread. Throws [EngineException] `OBD_TIMEOUT` when no prompt arrives in time.
 */
interface ElmLink {
    fun exchange(command: String, timeoutMs: Long): String
}

/** Adapter error replies (ELM327 datasheet, as documented by python-OBD and elm327-obdii). */
enum class ElmError(val text: String) {
    NO_DATA("NO DATA"),
    UNABLE_TO_CONNECT("UNABLE TO CONNECT"),
    BUS_INIT_ERROR("BUS INIT"),
    CAN_ERROR("CAN ERROR"),
    BUFFER_FULL("BUFFER FULL"),
    BUS_BUSY("BUS BUSY"),
    BUS_ERROR("BUS ERROR"),
    DATA_ERROR("DATA ERROR"),
    STOPPED("STOPPED"),
    UNKNOWN_COMMAND("?"),
    GENERIC_ERROR("ERROR"),
}

/** One parsed reply: the data lines (no echo, prompt, `SEARCHING...` or `BUS INIT: ...OK`) and the error, if any. */
class ElmResponse(val raw: String, val lines: List<String>, val error: ElmError?) {
    val ok: Boolean get() = error == null
}

object ElmResponseParser {
    fun parse(raw: String, command: String): ElmResponse {
        val echo = command.replace(" ", "").uppercase()
        val lines = raw.replace('>', '\n').split('\r', '\n')
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .filter { it.replace(" ", "").uppercase() != echo }
            .filter { !it.uppercase().startsWith("SEARCHING") }
        var error: ElmError? = null
        val data = ArrayList<String>()
        for (line in lines) {
            val u = line.uppercase()
            when {
                u.startsWith("BUS INIT") -> if ("ERROR" in u) error = ElmError.BUS_INIT_ERROR // "BUS INIT: ...OK" is not data
                u == "?" -> error = ElmError.UNKNOWN_COMMAND
                else -> {
                    val e = ElmError.entries.firstOrNull { it != ElmError.UNKNOWN_COMMAND && it != ElmError.BUS_INIT_ERROR && u.startsWith(it.text) }
                    if (e != null) error = error ?: e else data.add(line)
                }
            }
        }
        return ElmResponse(raw, data, error)
    }
}

/** OBD-II protocol numbers as `ATDPN` reports them ("A6" = automatic, chose 6). */
enum class ObdProtocol(val number: Char, val description: String, val isCan: Boolean, val headerHexChars: Int) {
    J1850_PWM('1', "SAE J1850 PWM", false, 6),
    J1850_VPW('2', "SAE J1850 VPW", false, 6),
    ISO_9141_2('3', "ISO 9141-2", false, 6),
    KWP_5BAUD('4', "ISO 14230-4 KWP (5 baud init)", false, 6),
    KWP_FAST('5', "ISO 14230-4 KWP (fast init)", false, 6),
    CAN_11_500('6', "ISO 15765-4 CAN (11 bit, 500 kbaud)", true, 3),
    CAN_29_500('7', "ISO 15765-4 CAN (29 bit, 500 kbaud)", true, 8),
    CAN_11_250('8', "ISO 15765-4 CAN (11 bit, 250 kbaud)", true, 3),
    CAN_29_250('9', "ISO 15765-4 CAN (29 bit, 250 kbaud)", true, 8),
    J1939('A', "SAE J1939 CAN", true, 8),
    ;

    companion object {
        /** Parses an `ATDPN` reply ("A6", "5", "A"); null when unknown. */
        fun fromDpn(reply: String): ObdProtocol? {
            val s = reply.trim().uppercase()
            val c = when {
                s.length == 2 && s[0] == 'A' -> s[1]
                s.length == 1 -> s[0]
                else -> return null
            }
            return entries.firstOrNull { it.number == c }
        }
    }
}

/**
 * Turns reply lines (headers on, `ATH1`; spaces on or off) into messages per ECU. CAN: ISO-TP single, first and
 * consecutive frames are reassembled per header. K-line/J1850: each line is one message `[fmt, target, source, data…,
 * checksum]`; the checksum is dropped.
 */
object ElmFrames {
    class Message(val ecu: String, val data: ByteArray)

    fun messages(lines: List<String>, protocol: ObdProtocol): List<Message> =
        if (protocol.isCan) canMessages(lines, protocol.headerHexChars) else kLineMessages(lines)

    /** The message of the preferred ECU (engine: 7E8 on CAN, source 10 then 11 on K-line), else the first one. */
    fun preferred(messages: List<Message>, protocol: ObdProtocol): Message? {
        val prefs = if (protocol.isCan) listOf("7E8", "18DAF110") else listOf("10", "11")
        for (p in prefs) messages.firstOrNull { it.ecu == p }?.let { return it }
        return messages.firstOrNull()
    }

    private fun hexBytes(s: String): ByteArray? {
        if (s.length % 2 != 0 || s.any { !it.isHex() }) return null
        return ByteArray(s.length / 2) { i -> s.substring(2 * i, 2 * i + 2).toInt(16).toByte() }
    }

    private fun Char.isHex() = this in '0'..'9' || this in 'A'..'F' || this in 'a'..'f'

    private fun canMessages(lines: List<String>, headerChars: Int): List<Message> {
        class Assembly(val ecu: String, val length: Int, val data: java.io.ByteArrayOutputStream)
        val open = LinkedHashMap<String, Assembly>()
        val out = ArrayList<Message>()
        for (line in lines) {
            val compact = line.replace(" ", "").uppercase()
            if (compact.length <= headerChars) continue
            val header = compact.substring(0, headerChars)
            val bytes = hexBytes(compact.substring(headerChars)) ?: continue
            if (bytes.isEmpty()) continue
            val pci = bytes[0].toInt() and 0xFF
            when (pci shr 4) {
                0 -> {
                    val len = pci and 0x0F
                    if (len in 1..bytes.size - 1) out.add(Message(header, bytes.copyOfRange(1, 1 + len)))
                }
                1 -> {
                    if (bytes.size < 2) continue
                    val len = ((pci and 0x0F) shl 8) or (bytes[1].toInt() and 0xFF)
                    val buf = java.io.ByteArrayOutputStream()
                    buf.write(bytes, 2, bytes.size - 2)
                    open[header] = Assembly(header, len, buf)
                }
                2 -> {
                    val a = open[header] ?: continue
                    a.data.write(bytes, 1, bytes.size - 1)
                    if (a.data.size() >= a.length) {
                        out.add(Message(header, a.data.toByteArray().copyOf(a.length)))
                        open.remove(header)
                    }
                }
            }
        }
        return out
    }

    private fun kLineMessages(lines: List<String>): List<Message> = lines.mapNotNull { line ->
        val bytes = hexBytes(line.replace(" ", "").uppercase()) ?: return@mapNotNull null
        if (bytes.size < 5) return@mapNotNull null
        val source = "%02X".format(bytes[2].toInt() and 0xFF)
        Message(source, bytes.copyOfRange(3, bytes.size - 1))
    }
}

internal fun obdError(code: ErrorCode, message: String): Nothing = throw EngineException(code, message)
