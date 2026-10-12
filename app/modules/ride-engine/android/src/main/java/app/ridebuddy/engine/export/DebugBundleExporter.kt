package app.ridebuddy.engine.export

import android.app.ActivityManager
import android.content.ClipData
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.power.DeviceProbe
import app.ridebuddy.engine.record.EngineFiles
import app.ridebuddy.engine.record.RideStore
import kotlinx.serialization.json.JsonObject
import java.io.File
import java.io.FileOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * Debug bundle (PHASE2_PLAN §5.3): `segments/NNNN.rbr` (optional), `ride.json`, `result.json`, `engine.log`, `device.json`
 * (capabilities, power, recent process exit reasons) and `notes.txt`, zipped into the cache and offered through the share
 * sheet. Precise route and times inside: the export screen says so before the user shares.
 */
object DebugBundleExporter {
    const val EXPORT_DIR = "ridebuddy-export"

    fun authority(context: Context) = "${context.packageName}.ridebuddy.export"

    /** Builds the zip; returns the file. */
    fun build(context: Context, store: RideStore, files: EngineFiles, rideId: String, notes: String, includeRaw: Boolean): File {
        if (!store.rideDir(rideId).isDirectory) throw EngineException(ErrorCode.NOT_FOUND, "no data for ride $rideId")
        val outDir = File(context.cacheDir, EXPORT_DIR).apply { mkdirs() }
        outDir.listFiles()?.forEach { it.delete() } // one bundle at a time; old ones would only waste space
        val out = File(outDir, "RideBuddy-debug-${rideId.take(8)}.zip")
        try {
            ZipOutputStream(FileOutputStream(out)).use { zip ->
                fun add(name: String, f: File) {
                    if (!f.isFile) return
                    zip.putNextEntry(ZipEntry(name))
                    f.inputStream().use { it.copyTo(zip) }
                    zip.closeEntry()
                }
                fun addText(name: String, text: String) {
                    zip.putNextEntry(ZipEntry(name))
                    zip.write(text.encodeToByteArray())
                    zip.closeEntry()
                }
                if (includeRaw) for (seg in store.segmentFiles(rideId)) add("segments/${seg.name}", seg)
                add("ride.json", store.journalFile(rideId))
                add("result.json", store.resultFile(rideId))
                add("engine.log", store.logFile(rideId))
                addText("device.json", deviceJson(context).toString())
                addText("diagnostics.log", files.lastDiagnostics(500).joinToString("\n", postfix = "\n"))
                addText("notes.txt", notes)
            }
        } catch (e: java.io.IOException) {
            out.delete()
            throw EngineException(ErrorCode.EXPORT_FAILED, "could not write the debug bundle: ${e.message}", cause = e)
        }
        return out
    }

    /** Opens the share sheet for [file] from [launcher] (an Activity when the app is visible). */
    fun share(context: Context, launcher: Context, file: File) {
        val uri = Uri.Builder().scheme("content").authority(authority(context)).appendPath(file.name).build()
        val send = Intent(Intent.ACTION_SEND)
            .setType("application/zip")
            .putExtra(Intent.EXTRA_STREAM, uri)
            .putExtra(Intent.EXTRA_SUBJECT, "Ride Buddy debug bundle")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = ClipData.newRawUri(file.name, uri)
        val chooser = Intent.createChooser(send, "Send debug bundle").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (launcher !is android.app.Activity) chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            launcher.startActivity(chooser)
        } catch (e: Exception) {
            throw EngineException(ErrorCode.EXPORT_FAILED, "could not open the share sheet", cause = e)
        }
    }

    private fun deviceJson(context: Context): JsonObject {
        val exits = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            context.getSystemService(ActivityManager::class.java)?.getHistoricalProcessExitReasons(context.packageName, 0, 16)?.map {
                J.obj(
                    "process" to it.processName, "reason" to it.reason, "description" to it.description, "importance" to it.importance,
                    "pss" to it.pss, "rss" to it.rss, "timestamp" to it.timestamp,
                )
            }
        } else {
            null
        }
        return J.obj("capabilities" to DeviceProbe.capabilities(context), "power" to DeviceProbe.powerStatus(context), "exitReasons" to exits)
    }
}

/**
 * Read-only provider for the debug bundle (`${applicationId}.ridebuddy.export`, cache files only). A framework
 * ContentProvider instead of AndroidX FileProvider (research R6). Not exported; access comes from the share intent's
 * URI grant.
 */
class ExportFileProvider : ContentProvider() {
    override fun onCreate(): Boolean = true

    private fun fileFor(uri: Uri): File {
        val ctx = context ?: throw java.io.FileNotFoundException("no context")
        val name = uri.lastPathSegment ?: throw java.io.FileNotFoundException("no file")
        if (name.contains('/') || name.startsWith(".")) throw java.io.FileNotFoundException("bad name")
        val f = File(File(ctx.cacheDir, DebugBundleExporter.EXPORT_DIR), name)
        if (!f.isFile) throw java.io.FileNotFoundException(name)
        return f
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw SecurityException("read-only")
        return ParcelFileDescriptor.open(fileFor(uri), ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun getType(uri: Uri): String = "application/zip"

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor {
        val f = fileFor(uri)
        val cols = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        val row = cols.map<String, Any?> { c ->
            when (c) {
                OpenableColumns.DISPLAY_NAME -> f.name
                OpenableColumns.SIZE -> f.length()
                else -> null
            }
        }.toTypedArray()
        return MatrixCursor(cols, 1).apply { addRow(row) }
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int =
        throw UnsupportedOperationException()
}
