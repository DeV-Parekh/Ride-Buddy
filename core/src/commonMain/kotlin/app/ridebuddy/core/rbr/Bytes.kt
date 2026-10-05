package app.ridebuddy.core.rbr

/** Growable little-endian byte buffer with ZigZag LEB128 varints (CONTRACTS §6.3). */
class ByteBuilder(initial: Int = 256) {
    private var buf = ByteArray(initial)
    var size = 0
        private set

    private fun ensure(extra: Int) {
        if (size + extra <= buf.size) return
        var n = buf.size * 2
        while (n < size + extra) n *= 2
        buf = buf.copyOf(n)
    }

    fun u8(v: Int) {
        ensure(1)
        buf[size++] = v.toByte()
    }

    fun u16(v: Int) {
        u8(v and 0xFF)
        u8((v ushr 8) and 0xFF)
    }

    fun u32(v: Long) {
        for (i in 0 until 4) u8(((v ushr (8 * i)) and 0xFF).toInt())
    }

    fun bytes(b: ByteArray) {
        ensure(b.size)
        b.copyInto(buf, size)
        size += b.size
    }

    /** ZigZag-encoded LEB128 varint of a signed value. */
    fun zigzagVarint(v: Long) {
        var u = (v shl 1) xor (v shr 63)
        while (u and 0x7FL.inv() != 0L) {
            u8(((u and 0x7F) or 0x80).toInt())
            u = u ushr 7
        }
        u8(u.toInt())
    }

    fun toByteArray(): ByteArray = buf.copyOf(size)
}

/** Sequential reader over a byte array; every read checks bounds and throws [IndexOutOfBoundsException] past the end. */
class ByteCursor(private val data: ByteArray, var pos: Int = 0, private val limit: Int = data.size) {
    val remaining get() = limit - pos

    fun u8(): Int {
        if (pos >= limit) throw IndexOutOfBoundsException("read past end")
        return data[pos++].toInt() and 0xFF
    }

    fun u16(): Int = u8() or (u8() shl 8)

    fun u32(): Long {
        var v = 0L
        for (i in 0 until 4) v = v or (u8().toLong() shl (8 * i))
        return v
    }

    fun bytes(n: Int): ByteArray {
        if (n < 0 || pos + n > limit) throw IndexOutOfBoundsException("read past end")
        val out = data.copyOfRange(pos, pos + n)
        pos += n
        return out
    }

    fun zigzagVarint(): Long {
        var shift = 0
        var u = 0L
        while (true) {
            val b = u8()
            u = u or ((b and 0x7F).toLong() shl shift)
            if (b and 0x80 == 0) break
            shift += 7
            if (shift > 63) throw IllegalStateException("varint too long")
        }
        return (u ushr 1) xor -(u and 1)
    }
}

/** CRC-32/ISO-HDLC (the zlib/PNG CRC: reflected polynomial 0xEDB88320, init and final XOR 0xFFFFFFFF). */
object Crc32 {
    private val table = LongArray(256) { n ->
        var c = n.toLong()
        repeat(8) { c = if (c and 1L != 0L) 0xEDB88320L xor (c ushr 1) else c ushr 1 }
        c
    }

    fun of(data: ByteArray, from: Int = 0, to: Int = data.size): Long {
        var c = 0xFFFFFFFFL
        for (i in from until to) c = table[((c xor data[i].toLong()) and 0xFF).toInt()] xor (c ushr 8)
        return c xor 0xFFFFFFFFL
    }
}

/** Raw DEFLATE (RFC 1951, no zlib/gzip wrapper). Platform-provided: java.util.zip on the JVM/Android, zlib on iOS. */
expect fun deflateRaw(data: ByteArray): ByteArray

/** Inverse of [deflateRaw]; [rawLength] is the known uncompressed size. Throws on corrupt input. */
expect fun inflateRaw(data: ByteArray, rawLength: Int): ByteArray
