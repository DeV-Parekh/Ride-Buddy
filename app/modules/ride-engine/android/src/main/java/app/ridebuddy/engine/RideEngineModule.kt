package app.ridebuddy.engine

import android.Manifest
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.StatFs
import android.net.Uri
import app.ridebuddy.core.WireJson
import app.ridebuddy.core.analysis.StyleAggregator
import app.ridebuddy.core.math.IsoTime
import app.ridebuddy.engine.crash.CrashAlarmEffects
import app.ridebuddy.engine.export.DebugBundleExporter
import app.ridebuddy.engine.ipc.EngineClient
import app.ridebuddy.engine.ipc.Ipc
import app.ridebuddy.engine.logic.BikeOverride
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.logic.FeatureFlags
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.SameRoadCall
import app.ridebuddy.engine.logic.SosConfig
import app.ridebuddy.engine.logic.Severity
import app.ridebuddy.engine.logic.StartRideOptions
import app.ridebuddy.engine.logic.StorageBudget
import app.ridebuddy.engine.logic.Uuid7
import app.ridebuddy.engine.logic.WarningCode
import app.ridebuddy.engine.logic.WarningEvent
import app.ridebuddy.engine.logic.long
import app.ridebuddy.engine.logic.str
import app.ridebuddy.engine.power.DeviceProbe
import app.ridebuddy.engine.power.OemSettingsIntents
import app.ridebuddy.engine.record.AtomicFile
import app.ridebuddy.engine.record.EngineFiles
import app.ridebuddy.engine.record.JournalState
import app.ridebuddy.engine.record.RideStore
import app.ridebuddy.engine.record.SosStore
import app.ridebuddy.engine.session.RideRecovery
import expo.modules.interfaces.permissions.PermissionsResponse
import expo.modules.interfaces.permissions.PermissionsStatus
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import java.io.File

/**
 * The Expo module `RideEngine` (UI process): a thin client of the `:engine` service (PHASE2_PLAN §1.1–§1.4). Payloads
 * are JSON strings (D6). Reads of results, lists and diagnostics come straight from the ride folders (research R5);
 * everything that changes a ride goes through the service, so one process owns the journals. The engine process is only
 * started when a ride is, or may be, active.
 */
class RideEngineModule : Module() {
    private var client: EngineClient? = null
    private var testPrompter: app.ridebuddy.engine.voice.VoicePrompter? = null

    private val context: Context
        get() = appContext.reactContext ?: throw CodedException(ErrorCode.ENGINE_UNAVAILABLE.name, "React context not available", null)

    private val root: File get() = File(context.filesDir, "ridebuddy")
    private val store: RideStore get() = RideStore(root)
    private val files: EngineFiles get() = EngineFiles(root)

    private fun client(): EngineClient = client ?: EngineClient(
        context,
        onEvent = { event, json -> sendEvent(event, mapOf("json" to json)) },
        onDisconnected = {
            val w = WarningEvent(WarningCode.ENGINE_DISCONNECTED, Severity.CRITICAL, null, System.currentTimeMillis())
            sendEvent(Ipc.EVENT_WARNING, mapOf("json" to w.toJson().toString()))
        },
    ).also { client = it }

    /** Converts engine failures into the coded rejections the TS wrapper maps (`error.code`, details after `@details`). */
    private suspend fun <T> guard(block: suspend () -> T): T = try {
        block()
    } catch (e: EngineException) {
        throw CodedException(e.code.name, e.wireMessage(), e)
    } catch (e: CodedException) {
        throw e
    } catch (e: Exception) {
        throw CodedException(ErrorCode.INTERNAL.name, e.message ?: e.javaClass.simpleName, e)
    }

    private fun rideId(id: String): String {
        if (!Uuid7.isValid(id)) throw EngineException(ErrorCode.INVALID_ARGUMENT, "invalid ride id")
        return id
    }

    /** True when a ride may be owned by the service right now (an open journal, or one stopped without a result). */
    private fun mayBeActive(): Boolean = client?.isConnected == true ||
        store.journals().any { it.isOpen || (it.state == JournalState.STOPPED && store.readResult(it.rideId) == null) }

    private fun requireVisible() {
        if (appContext.currentActivity == null) throw EngineException(ErrorCode.FGS_START_NOT_ALLOWED, "the ride can only start while Ride Buddy is open")
    }

    private fun readResultOrThrow(rideId: String): String =
        store.readResult(rideId) ?: throw EngineException(ErrorCode.NOT_FOUND, "no result for ride $rideId")

    private fun obdEnabledOrThrow() {
        if (!files.obdEnabled()) throw EngineException(ErrorCode.FEATURE_DISABLED, "Bike Health is not enabled")
    }

    // ------------------------------------------------------------------------------------------------ permissions

    private fun permissionsFor(kind: String): Array<String> = when (kind) {
        "location" -> arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
        "backgroundLocation" -> arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
        "notifications" -> if (Build.VERSION.SDK_INT >= 33) arrayOf("android.permission.POST_NOTIFICATIONS") else emptyArray()
        "bluetooth" -> if (Build.VERSION.SDK_INT >= 31) arrayOf("android.permission.BLUETOOTH_SCAN", "android.permission.BLUETOOTH_CONNECT") else emptyArray()
        "sms" -> arrayOf(Manifest.permission.SEND_SMS) // crash SOS (engine.md §15); never asked unless the rider taps it
        else -> throw EngineException(ErrorCode.INVALID_ARGUMENT, "unknown permission kind $kind")
    }

    /** One status for a kind: granted only when all its permissions are; for location, FINE decides (approximate only = denied). */
    private fun statusOf(kind: String, result: Map<String, PermissionsResponse>): String {
        val relevant = if (kind == "location") listOf(Manifest.permission.ACCESS_FINE_LOCATION) else permissionsFor(kind).toList()
        val responses = relevant.mapNotNull { result[it] }
        if (responses.isEmpty()) return "granted"
        return when {
            responses.all { it.status == PermissionsStatus.GRANTED } -> "granted"
            responses.any { it.status == PermissionsStatus.DENIED && !it.canAskAgain } -> "blocked"
            responses.any { it.status == PermissionsStatus.DENIED } -> "denied"
            else -> "undetermined"
        }
    }

    private suspend fun permissionStatus(kind: String, ask: Boolean): String {
        val perms = permissionsFor(kind)
        if (perms.isEmpty()) return "granted"
        val p = appContext.permissions
        if (p == null) {
            val granted = perms.all { context.checkSelfPermission(it) == android.content.pm.PackageManager.PERMISSION_GRANTED }
            return if (granted) "granted" else "undetermined"
        }
        val done = CompletableDeferred<Map<String, PermissionsResponse>>()
        if (ask) p.askForPermissions({ done.complete(it) }, *perms) else p.getPermissions({ done.complete(it) }, *perms)
        return statusOf(kind, done.await())
    }

    private suspend fun permissionsState(): String {
        val lm = context.getSystemService(android.location.LocationManager::class.java)
        return J.obj(
            "location" to permissionStatus("location", false),
            "backgroundLocation" to permissionStatus("backgroundLocation", false),
            "notifications" to permissionStatus("notifications", false),
            "bluetooth" to permissionStatus("bluetooth", false),
            "locationServicesEnabled" to (lm?.isLocationEnabled ?: false),
            "gpsProviderEnabled" to (lm?.isProviderEnabled(android.location.LocationManager.GPS_PROVIDER) ?: false),
        ).toString()
    }

    // ------------------------------------------------------------------------------------------------ definition

    override fun definition() = ModuleDefinition {
        Name("RideEngine")

        Events(Ipc.EVENT_LIVE, Ipc.EVENT_STATE, Ipc.EVENT_WARNING, Ipc.EVENT_FINISHED, Ipc.EVENT_OBD, Ipc.EVENT_CRASH)

        // Live metrics flow only while JS listens (PHASE2_PLAN §1.3); the other events need the binding anyway.
        OnStartObserving(Ipc.EVENT_LIVE) { client().setLive(true) }
        OnStopObserving(Ipc.EVENT_LIVE) { client?.setLive(false) }

        OnDestroy {
            testPrompter?.shutdown()
            testPrompter = null
            client?.close() // unbind only: a recording keeps running
            client = null
        }

        // Back in the foreground during a ride: restart the FGS from the visible app (restores while-in-use location
        // after a sticky restart from the background, PHASE2_PLAN §1.9).
        OnActivityEntersForeground {
            val c = client
            if (c?.isConnected == true) {
                c.startIntent(Ipc.ACTION_REFRESH)
            } else {
                // Not bound (e.g. the UI process was started by tapping "GPS paused after a restart"): an open journal
                // means the engine may be recording from a background restart without location, and only a start from
                // the visible app restores it. Checked off the main thread (it reads the ride journals).
                val ctx = appContext.reactContext?.applicationContext
                if (ctx != null) {
                    Thread({
                        try {
                            if (mayBeActive()) ctx.startService(Intent(ctx, app.ridebuddy.engine.service.RideRecordingService::class.java).setAction(Ipc.ACTION_REFRESH))
                        } catch (e: Exception) {
                            // background start not allowed or no context: nothing to refresh
                        }
                    }, "rb-refresh").start()
                }
            }
        }

        AsyncFunction("getCapabilities") Coroutine { -> guard { DeviceProbe.capabilities(context).toString() } }

        AsyncFunction("checkPermissions") Coroutine { -> guard { permissionsState() } }

        AsyncFunction("requestPermission") Coroutine { kind: String -> guard { permissionStatus(kind, true) } }

        AsyncFunction("getPowerStatus") Coroutine { -> guard { DeviceProbe.powerStatus(context).toString() } }

        AsyncFunction("openPowerSettings") Coroutine { target: String ->
            guard {
                val t = OemSettingsIntents.Target.entries.firstOrNull { it.name == target }
                    ?: throw EngineException(ErrorCode.INVALID_ARGUMENT, "unknown settings target $target")
                val (opened, used) = OemSettingsIntents.open(context, t, DeviceProbe.rom().family, appContext.currentActivity ?: context)
                J.obj("opened" to opened, "intentUsed" to used).toString()
            }
        }

        AsyncFunction("openAppSettings") Coroutine { ->
            guard {
                val i = OemSettingsIntents.appDetails(context)
                val launcher = appContext.currentActivity
                if (launcher == null) i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                (launcher ?: context).startActivity(i)
            }
        }

        AsyncFunction("startRide") Coroutine { optionsJson: String ->
            guard {
                StartRideOptions.fromJson(optionsJson) // fail fast on bad input
                requireVisible()
                DeviceProbe.preflight(context)?.let { throw it } // before startForegroundService (audit-engine E5)
                client().startAndAwait(Ipc.ACTION_START, Bundle().apply { putString(Ipc.EXTRA_OPTIONS, optionsJson) })
                    ?: throw EngineException(ErrorCode.INTERNAL, "the engine did not return a ride id")
            }
        }

        AsyncFunction("pauseRide") Coroutine { -> guard { client().request(Ipc.OP_PAUSE) } }

        AsyncFunction("resumeRide") Coroutine { -> guard { client().request(Ipc.OP_RESUME) } }

        AsyncFunction("stopRide") Coroutine { ->
            guard {
                val reply = client().request(Ipc.OP_STOP, timeoutMs = Ipc.LONG_TIMEOUT_MS)
                    ?: throw EngineException(ErrorCode.INTERNAL, "the engine did not return the ride")
                readResultOrThrow(J.parseObject(reply).str("rideId") ?: throw EngineException(ErrorCode.INTERNAL, "bad stop reply"))
            }
        }

        AsyncFunction("getActiveRide") Coroutine { -> guard { if (mayBeActive()) client().request(Ipc.OP_ACTIVE) else null } }

        AsyncFunction("getEngineState") Coroutine { -> guard { if (mayBeActive()) client().request(Ipc.OP_STATE) ?: "IDLE" else "IDLE" } }

        AsyncFunction("setLiveRate") Coroutine { hz: Int ->
            guard {
                if (hz !in StartRideOptions.LIVE_RATES) throw EngineException(ErrorCode.INVALID_ARGUMENT, "live rate must be 1, 2 or 5")
                if (client?.isConnected == true) client?.request(Ipc.OP_LIVE_RATE, hz.toString())
                Unit
            }
        }

        AsyncFunction("setFeatureFlags") Coroutine { flagsJson: String ->
            guard {
                val flags = FeatureFlags.fromJson(J.parseObject(flagsJson))
                files.writeSettings(files.readSettings().copy(flags = flags))
                if (client?.isConnected == true) client?.request(Ipc.OP_FLAGS, flags.toJson().toString())
                Unit
            }
        }

        AsyncFunction("listPendingResults") Coroutine { -> guard { J.arr(store.pendingResults()).toString() } }

        AsyncFunction("getRideResult") Coroutine { id: String -> guard { readResultOrThrow(rideId(id)) } }

        AsyncFunction("acknowledgeRideResult") Coroutine { id: String ->
            guard {
                try {
                    store.acknowledge(rideId(id)) // FINALIZED rides are not touched by the engine any more
                } catch (e: NoSuchElementException) {
                    throw EngineException(ErrorCode.NOT_FOUND, "no result for ride $id")
                }
            }
        }

        AsyncFunction("listUnfinishedRides") Coroutine { -> guard { if (mayBeActive()) client().request(Ipc.OP_UNFINISHED) ?: "[]" else "[]" } }

        AsyncFunction("resumeUnfinishedRide") Coroutine { id: String ->
            guard {
                requireVisible()
                DeviceProbe.preflight(context)?.let { throw it } // before startForegroundService (audit-engine E5)
                val j = store.readJournal(rideId(id))?.takeIf { it.isOpen } ?: throw EngineException(ErrorCode.NOT_FOUND, "no unfinished ride $id")
                val u = RideRecovery.unfinished(j, store, DeviceProbe.bootCount(context), System.currentTimeMillis())
                if (u["canResume"]?.toString() != "true") {
                    throw EngineException(ErrorCode.INVALID_ARGUMENT, "this ride can no longer be resumed; finish it instead")
                }
                client().startAndAwait(Ipc.ACTION_RESUME_UNFINISHED, Bundle().apply { putString(Ipc.EXTRA_RIDE_ID, rideId(id)) }, Ipc.LONG_TIMEOUT_MS)
                Unit
            }
        }

        AsyncFunction("finalizeUnfinishedRide") Coroutine { id: String ->
            guard {
                client().request(Ipc.OP_FINALIZE, rideId(id), timeoutMs = Ipc.LONG_TIMEOUT_MS)
                readResultOrThrow(id)
            }
        }

        AsyncFunction("discardUnfinishedRide") Coroutine { id: String -> guard { client().request(Ipc.OP_DISCARD, rideId(id)) } }

        // bikeJson (engine.md §14, additive): null = keep the journal's bike; `{"bikeId":…,"bike":{…}|null}` = re-analyse
        // with that bike and keep it in the journal. Validated here (fast reject) and again in the engine process.
        AsyncFunction("reanalyzeRide") Coroutine { id: String, baselineProfileJson: String?, bikeJson: String? ->
            guard {
                bikeJson?.let { BikeOverride.fromJson(it) }
                client().request(Ipc.OP_REANALYZE, rideId(id), baselineProfileJson, Ipc.LONG_TIMEOUT_MS, arg3 = bikeJson)
                AtomicFile.readText(store.reanalysisFile(id)) ?: throw EngineException(ErrorCode.INTERNAL, "re-analysis produced no result")
            }
        }

        AsyncFunction("aggregateStyleProfiles") Coroutine { entriesJson: String, nowUtcMs: Double ->
            guard { aggregate(entriesJson, nowUtcMs.toLong()) }
        }

        // CONTRACTS §5.6 (v1.9). Up to ~1 s of CPU for many long rides (core.md §15.5): on a background dispatcher, so
        // it holds neither the JS thread nor Expo's shared async-function queue.
        AsyncFunction("compareSameRoad") Coroutine { currentJson: String, previousJsons: List<String> ->
            guard { withContext(Dispatchers.Default) { SameRoadCall.compare(currentJson, previousJsons) } }
        }

        // Feature A5 (CONTRACTS §5.7): replays a finished drill ride read-only in this process, off the JS thread.
        AsyncFunction("analyzeBrakingDrill") Coroutine { id: String, optionsJson: String ->
            guard { withContext(Dispatchers.Default) { app.ridebuddy.engine.drill.BrakingDrillCall.analyze(store, rideId(id), optionsJson) } }
        }

        // Feature A6 (engine.md §17): break-reminder and voice settings for the service (re-read every 30 s mid-ride).
        AsyncFunction("setVoiceSettings") Coroutine { settingsJson: String ->
            guard {
                val v = try {
                    app.ridebuddy.engine.voice.VoiceSettings.fromJson(J.parseObject(settingsJson))
                } catch (e: IllegalArgumentException) {
                    throw EngineException(ErrorCode.INVALID_ARGUMENT, e.message ?: "bad voice settings", cause = e)
                }
                withContext(Dispatchers.IO) { app.ridebuddy.engine.voice.VoicePrompter.writeSettings(files.dir, v) }
                v.toJson().toString()
            }
        }

        AsyncFunction("getVoiceSettings") Coroutine { ->
            guard { withContext(Dispatchers.IO) { app.ridebuddy.engine.voice.VoicePrompter.readSettings(files.dir).toJson().toString() } }
        }

        // Plays one break prompt now with the given settings (same checks and audio focus as during a ride).
        AsyncFunction("testVoicePrompt") Coroutine { settingsJson: String ->
            guard {
                val v = try {
                    app.ridebuddy.engine.voice.VoiceSettings.fromJson(J.parseObject(settingsJson))
                } catch (e: IllegalArgumentException) {
                    throw EngineException(ErrorCode.INVALID_ARGUMENT, e.message ?: "bad voice settings", cause = e)
                }
                val outcome = CompletableDeferred<String>()
                val prompter = testPrompter ?: app.ridebuddy.engine.voice.VoicePrompter(context, files.dir, "test", { it.run() }) { _, _ -> }.also { testPrompter = it }
                prompter.test(v) { outcome.complete(it) }
                J.obj("outcome" to (kotlinx.coroutines.withTimeoutOrNull(8_000) { outcome.await() } ?: "TTS_UNAVAILABLE")).toString()
            }
        }

        AsyncFunction("listRawRides") Coroutine { -> guard { J.arr(store.rawRideInfos()).toString() } }

        AsyncFunction("exportDebugBundle") Coroutine { id: String, notes: String, includeRaw: Boolean ->
            guard {
                val zip = DebugBundleExporter.build(context, store, files, rideId(id), notes, includeRaw)
                DebugBundleExporter.share(context, appContext.currentActivity ?: context, zip)
                J.obj("sizeBytes" to zip.length()).toString()
            }
        }

        AsyncFunction("deleteRawRide") Coroutine { id: String -> guard { client().request(Ipc.OP_DELETE_RAW, rideId(id)) } }

        AsyncFunction("getStorageUsage") Coroutine { ->
            guard {
                val free = try {
                    StatFs(context.filesDir.path).availableBytes
                } catch (e: IllegalArgumentException) {
                    0L
                }
                J.obj("rawBytes" to store.totalRawBytes(), "freeBytes" to free, "maxRawBytes" to files.readSettings().maxRawBytes).toString()
            }
        }

        AsyncFunction("setRawRetention") Coroutine { maxRawBytes: Double ->
            guard {
                val max = maxRawBytes.toLong()
                if (max < StorageBudget.MIN_MAX_RAW_BYTES) throw EngineException(ErrorCode.INVALID_ARGUMENT, "maxRawBytes below 64 MB")
                files.writeSettings(files.readSettings().copy(maxRawBytes = max))
                client().request(Ipc.OP_RETENTION, max.toString())
                Unit
            }
        }

        AsyncFunction("getDiagnostics") Coroutine { -> guard { J.obj("lines" to files.lastDiagnostics(500)).toString() } }

        AsyncFunction("obdScan") Coroutine { timeoutMs: Double ->
            guard {
                obdEnabledOrThrow()
                client().request(Ipc.OP_OBD_SCAN, timeoutMs.toLong().toString(), timeoutMs = timeoutMs.toLong() + Ipc.TIMEOUT_MS) ?: "[]"
            }
        }

        AsyncFunction("obdConnect") Coroutine { address: String ->
            guard {
                obdEnabledOrThrow()
                client().request(Ipc.OP_OBD_CONNECT, address, timeoutMs = Ipc.LONG_TIMEOUT_MS)
            }
        }

        AsyncFunction("obdDisconnect") Coroutine { ->
            guard {
                obdEnabledOrThrow()
                client().request(Ipc.OP_OBD_DISCONNECT)
            }
        }

        AsyncFunction("obdGetStatus") Coroutine { ->
            guard {
                if (!files.obdEnabled()) {
                    J.obj("state" to "DISABLED", "adapter" to null, "protocol" to null, "supportedSignals" to emptyList<Int>(), "lastError" to null).toString()
                } else {
                    client().request(Ipc.OP_OBD_STATUS) ?: throw EngineException(ErrorCode.INTERNAL, "no OBD status")
                }
            }
        }

        AsyncFunction("obdGetLive") Coroutine { ->
            guard {
                obdEnabledOrThrow()
                client().request(Ipc.OP_OBD_LIVE) ?: throw EngineException(ErrorCode.INTERNAL, "no OBD snapshot")
            }
        }

        // ---- crash alarm + SOS (flag crash_detection; research engine.md §15). Additive, 2026-11-04.

        AsyncFunction("setEmergencyContacts") Coroutine { configJson: String ->
            guard {
                val c = SosConfig.fromJson(J.parseObject(configJson), System.currentTimeMillis())
                SosStore(root).write(c)
                c.toJson().toString()
            }
        }

        AsyncFunction("getEmergencyContacts") Coroutine { -> guard { SosStore(root).read().toJson().toString() } }

        AsyncFunction("getCrashAlarmStatus") Coroutine { ->
            guard {
                val ctx = context
                val sos = SosStore(root).read()
                val vol = CrashAlarmEffects.alarmVolumeOf(ctx)
                val nm = ctx.getSystemService(android.app.NotificationManager::class.java)
                val pm = ctx.packageManager
                val telephony = if (Build.VERSION.SDK_INT >= 33) pm.hasSystemFeature(android.content.pm.PackageManager.FEATURE_TELEPHONY_MESSAGING)
                else pm.hasSystemFeature(android.content.pm.PackageManager.FEATURE_TELEPHONY)
                val alarm = if (client?.isConnected == true) client?.request(Ipc.OP_CRASH_STATE)?.let { J.parseObject(it) } else null
                J.obj(
                    "setup" to J.obj(
                        "smsPermission" to permissionStatus("sms", false),
                        "telephony" to telephony,
                        "fullScreenIntent" to CrashAlarmEffects.canUseFullScreenIntent(ctx),
                        "notifications" to (nm?.areNotificationsEnabled() ?: false),
                        "alarmChannelEnabled" to CrashAlarmEffects.channelEnabled(ctx),
                        "alarmVolume" to vol["volume"],
                        "alarmVolumeMax" to vol["max"],
                        "sdkInt" to Build.VERSION.SDK_INT,
                        "contacts" to sos.contacts.size,
                        "consentGranted" to sos.consentGranted,
                        "crashDetectionFlag" to files.readSettings().flags.crashDetection,
                    ),
                    "alarm" to alarm,
                ).toString()
            }
        }

        AsyncFunction("testCrashAlarm") Coroutine { ->
            guard {
                requireVisible()
                CrashAlarmEffects.ensureChannel(context)
                client().request(Ipc.OP_CRASH_TEST) ?: throw EngineException(ErrorCode.INTERNAL, "no alarm state")
            }
        }

        AsyncFunction("crashAlarmOk") Coroutine { ->
            guard {
                if (client?.isConnected == true || mayBeActive()) client().request(Ipc.OP_CRASH_OK)
                Unit
            }
        }

        AsyncFunction("openCrashAlarmSettings") Coroutine { target: String ->
            guard {
                val ctx = context
                val pkg = Uri.fromParts("package", ctx.packageName, null)
                val i = when (target) {
                    "FULL_SCREEN_INTENT" -> if (Build.VERSION.SDK_INT >= 34) Intent(android.provider.Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, pkg) else null
                    "ALARM_CHANNEL" -> {
                        CrashAlarmEffects.ensureChannel(ctx)
                        Intent(android.provider.Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                            .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, ctx.packageName)
                            .putExtra(android.provider.Settings.EXTRA_CHANNEL_ID, CrashAlarmEffects.CHANNEL)
                    }
                    "APP_DETAILS" -> Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkg)
                    else -> throw EngineException(ErrorCode.INVALID_ARGUMENT, "unknown crash alarm settings target $target")
                }
                val launcher = appContext.currentActivity
                var opened = false
                for (intent in listOfNotNull(i, Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkg))) {
                    if (launcher == null) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    try {
                        (launcher ?: ctx).startActivity(intent)
                        opened = true
                        break
                    } catch (e: Exception) {
                        // try the app details page next
                    }
                }
                opened
            }
        }

        AsyncFunction("obdReadDtcs") Coroutine { ->
            guard {
                obdEnabledOrThrow()
                client().request(Ipc.OP_OBD_DTCS, timeoutMs = Ipc.LONG_TIMEOUT_MS) ?: throw EngineException(ErrorCode.INTERNAL, "no DTC reply")
            }
        }
    }

    /** core `StyleAggregator` over the app's RIDE profiles (pure; runs in this process). */
    private fun aggregate(entriesJson: String, nowUtcMs: Long): String {
        val entries = J.parseArray(entriesJson).map { el ->
            val o = el as? JsonObject ?: throw EngineException(ErrorCode.INVALID_ARGUMENT, "entries must be objects")
            val ended = o.long("endedAtUtcMs") ?: throw EngineException(ErrorCode.INVALID_ARGUMENT, "endedAtUtcMs missing")
            val profile = try {
                WireJson.decodeProfile(o.str("profileJson") ?: throw EngineException(ErrorCode.INVALID_ARGUMENT, "profileJson missing"))
            } catch (e: EngineException) {
                throw e
            } catch (e: Exception) {
                throw EngineException(ErrorCode.INVALID_ARGUMENT, "profileJson is not a riding style profile", cause = e)
            }
            StyleAggregator.RideEntry(ended, profile)
        }
        val at = IsoTime.formatUtcMs(nowUtcMs)
        val rolling = StyleAggregator.rolling30d(entries, nowUtcMs, at)
        val all = StyleAggregator.allTime(entries, nowUtcMs, at)
        return J.obj(
            "rolling30d" to rolling?.let { J.parseObject(WireJson.encodeProfile(it)) },
            "allTime" to all?.let { J.parseObject(WireJson.encodeProfile(it)) },
        ).toString()
    }
}
