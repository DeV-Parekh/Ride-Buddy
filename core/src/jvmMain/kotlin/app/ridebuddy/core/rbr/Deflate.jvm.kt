package app.ridebuddy.core.rbr

import java.io.ByteArrayOutputStream
import java.util.zip.DataFormatException
import java.util.zip.Deflater
import java.util.zip.Inflater

actual fun deflateRaw(data: ByteArray): ByteArray {
    val deflater = Deflater(Deflater.DEFAULT_COMPRESSION, true)
    try {
        deflater.setInput(data)
        deflater.finish()
        val out = ByteArrayOutputStream(maxOf(64, data.size / 2))
        val buf = ByteArray(8192)
        while (!deflater.finished()) {
            val n = deflater.deflate(buf)
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    } finally {
        deflater.end()
    }
}

actual fun inflateRaw(data: ByteArray, rawLength: Int): ByteArray {
    val inflater = Inflater(true)
    try {
        // A raw stream may need one extra dummy byte for the inflater to see the end (java.util.zip.Inflater docs).
        inflater.setInput(data.copyOf(data.size + 1))
        val out = ByteArray(rawLength)
        var n = 0
        while (n < rawLength) {
            val k = inflater.inflate(out, n, rawLength - n)
            if (k == 0 && (inflater.finished() || inflater.needsInput() || inflater.needsDictionary())) break
            n += k
        }
        if (n != rawLength) throw IllegalStateException("inflated $n of $rawLength bytes")
        return out
    } catch (e: DataFormatException) {
        throw IllegalStateException("corrupt DEFLATE data: ${e.message}")
    } finally {
        inflater.end()
    }
}
