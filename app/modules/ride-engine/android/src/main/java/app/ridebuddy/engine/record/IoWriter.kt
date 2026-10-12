package app.ridebuddy.engine.record

import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.StandardOpenOption
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * The `rb-io` thread (PHASE2_PLAN §1.5): appends segment bytes, `fsync`s after each flush cycle and writes small files
 * atomically, so the sensor thread never blocks on storage. Errors are reported through [onError] (`what`, cause) and
 * never thrown at the caller. All file handles are owned by the IO thread.
 */
class IoWriter(private val onError: (String, Throwable) -> Unit) {
    private val executor: ExecutorService = Executors.newSingleThreadExecutor { r -> Thread(r, "rb-io").apply { isDaemon = true } }
    private val channels = HashMap<File, FileChannel>()
    private val queued = AtomicLong()

    @Volatile
    private var stopped = false

    /** Bytes handed over and not yet written (the `write_failed` warning fires above 8 MB). */
    fun queuedBytes(): Long = queued.get()

    /** Appends [bytes] to [file] (created on first use). */
    fun append(file: File, bytes: ByteArray) {
        queued.addAndGet(bytes.size.toLong())
        submit("append ${file.name}") {
            try {
                val ch = channels.getOrPut(file) {
                    file.parentFile?.mkdirs()
                    FileChannel.open(file.toPath(), StandardOpenOption.CREATE, StandardOpenOption.WRITE, StandardOpenOption.APPEND)
                }
                val buf = ByteBuffer.wrap(bytes)
                while (buf.hasRemaining()) ch.write(buf)
            } finally {
                queued.addAndGet(-bytes.size.toLong())
            }
        }
    }

    /** `fsync` of [file]'s data (after a flush cycle). */
    fun sync(file: File) = submit("sync ${file.name}") { channels[file]?.force(false) }

    /** Syncs and closes [file] (end of a segment). */
    fun close(file: File) = submit("close ${file.name}") {
        channels.remove(file)?.let { ch ->
            ch.force(true)
            ch.close()
        }
    }

    /** Writes [bytes] to [file] atomically on the IO thread (see [AtomicFile]). */
    fun writeAtomic(file: File, bytes: ByteArray) = submit("write ${file.name}") { AtomicFile.write(file, bytes) }

    /** Blocks until everything handed over so far is written (or [timeoutMs] passes). */
    fun drain(timeoutMs: Long = 30_000) {
        if (stopped) return
        val latch = CountDownLatch(1)
        try {
            executor.execute { latch.countDown() }
        } catch (e: java.util.concurrent.RejectedExecutionException) {
            return
        }
        latch.await(timeoutMs, TimeUnit.MILLISECONDS)
    }

    /** Writes what is queued, closes every file and stops the thread. */
    fun shutdown() {
        if (stopped) return
        submit("shutdown") {
            for (ch in channels.values) {
                try {
                    ch.force(true)
                    ch.close()
                } catch (e: Exception) {
                    onError("close", e)
                }
            }
            channels.clear()
        }
        stopped = true
        executor.shutdown()
        executor.awaitTermination(30, TimeUnit.SECONDS)
    }

    private fun submit(what: String, block: () -> Unit) {
        if (stopped) return
        try {
            executor.execute {
                try {
                    block()
                } catch (t: Throwable) {
                    onError(what, t)
                }
            }
        } catch (e: java.util.concurrent.RejectedExecutionException) {
            onError(what, e)
        }
    }
}

/** Crash-safe small-file writes: temp file, `fsync`, rename (research R5: readers in the other process see old or new, never half). */
object AtomicFile {
    fun write(file: File, bytes: ByteArray) {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, "${file.name}.tmp")
        FileOutputStream(tmp).use { out ->
            out.write(bytes)
            out.fd.sync()
        }
        if (!tmp.renameTo(file)) {
            file.delete()
            if (!tmp.renameTo(file)) throw java.io.IOException("could not rename ${tmp.name} to ${file.name}")
        }
    }

    fun writeText(file: File, text: String) = write(file, text.encodeToByteArray())

    /** The file's text, or null when it does not exist or cannot be read. */
    fun readText(file: File): String? = try {
        if (file.isFile) file.readText() else null
    } catch (e: java.io.IOException) {
        null
    }
}
