package app.ridebuddy.engine.service

import android.app.ActivityManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.PowerManager
import android.os.Process
import android.os.RemoteException
import android.os.StatFs
import android.os.SystemClock
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.AttitudeSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.SensorAccuracyEvent
import app.ridebuddy.engine.crash.CrashAlarmController
import app.ridebuddy.engine.ipc.Ipc
import app.ridebuddy.engine.logic.BikeOverride
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.EngineGuard
import app.ridebuddy.engine.logic.EngineState
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.logic.FeatureFlags
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.RideStateEvent
import app.ridebuddy.engine.logic.Severity
import app.ridebuddy.engine.logic.StartRideOptions
import app.ridebuddy.engine.logic.StateReason
import app.ridebuddy.engine.logic.StorageBudget
import app.ridebuddy.engine.logic.Uuid7
import app.ridebuddy.engine.logic.WarningCode
import app.ridebuddy.engine.logic.WarningEvent
import app.ridebuddy.engine.obd.ble.ObdManager
import app.ridebuddy.engine.power.DeviceProbe
import app.ridebuddy.engine.record.EngineFiles
import app.ridebuddy.engine.record.IoWriter
import app.ridebuddy.engine.record.JournalState
import app.ridebuddy.engine.record.RideJournal
import app.ridebuddy.engine.record.RideStore
import app.ridebuddy.engine.record.SosStore
import app.ridebuddy.engine.sensors.SensorHub
import app.ridebuddy.engine.session.RideRecovery
import app.ridebuddy.engine.session.RideSession
import app.ridebuddy.engine.session.SessionHost
import kotlinx.serialization.json.JsonElement
import java.io.File
import java.util.TimeZone
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * The ride recorder: a `location` foreground service in the `:engine` process (PHASE2_PLAN D1, §1.5–§1.7). The UI
 * process talks to it through a bound [Messenger] ([Ipc]); start and resume arrive as intents sent while the app is
 * visible (the FGS-from-foreground rule). Threads: main (lifecycle, IPC), `rb-engine` (sensors, session, timers),
 * `rb-io` (file writes), `rb-finalize` (analysis, replay), `rb-obd`.
 */
class RideRecordingService : Service() {
    private lateinit var files: EngineFiles
    private lateinit var store: RideStore
    private lateinit var io: IoWriter
    private lateinit var engineThread: HandlerThread
    private lateinit var engine: Handler
    private lateinit var notif: RideNotification
    private lateinit var wake: WakeLockHolder
    private val finalizer: ExecutorService = Executors.newSingleThreadExecutor { r -> Thread(r, "rb-finalize") }
    private val background: ExecutorService = Executors.newCachedThreadPool { r -> Thread(r, "rb-engine-bg").apply { isDaemon = true } }

    /** Diagnostics lines are appended here, never on `rb-engine` (file IO there would stall sample delivery). */
    private val diagExecutor: ExecutorService = Executors.newSingleThreadExecutor { r -> Thread(r, "rb-diag").apply { isDaemon = true } }

    /** Catches exceptions on `rb-engine` (an uncaught one kills the process mid-ride; audit-engine E2). */
    private val guard = EngineGuard { where, n, e ->
        diag("engine_exception", activeRideId, mapOf("where" to where, "count" to n, "error" to e.toString(), "at" to e.stackTrace.take(8).joinToString(" < ")))
    }
    private val main = Handler(Looper.getMainLooper())
    private lateinit var messenger: Messenger
    private val clients = CopyOnWriteArraySet<Messenger>()
    private val liveClients = CopyOnWriteArraySet<Messenger>()

    // Engine thread only.
    private var session: RideSession? = null
    private var hub: SensorHub? = null
    private var loopsRunning = false
    private var tickCount = 0L
    private var batteryAlertedFor: String? = null

    /** Stop requests waiting for the ride being stopped (a second tap must not orphan the first promise); engine thread. */
    private var stopWaiters: MutableList<Int>? = null

    /** Boot time the current session began, and whether its "GPS paused after a restart" alert was posted; engine thread. */
    private var sessionBeganNs = 0L
    private var gpsRestoreAlerted = false

    @Volatile
    private var activeRideId: String? = null

    @Volatile
    private var engineState = EngineState.IDLE
    private var foreground = false
    private var obd: ObdManager? = null

    /** Break reminder + voice prompts (feature A6, engine.md §17); engine thread. */
    private var voice: app.ridebuddy.engine.voice.VoicePrompter? = null

    /** Crash alarm + SOS (flag `crash_detection`, off by default; research engine.md §15). Engine thread. */
    private lateinit var crash: CrashAlarmController

    // ------------------------------------------------------------------------------------------------ lifecycle

    override fun onCreate() {
        super.onCreate()
        val root = File(filesDir, "ridebuddy")
        files = EngineFiles(root)
        store = RideStore(root)
        io = IoWriter { what, t -> onIoError(what, t) }
        engineThread = object : HandlerThread("rb-engine", Process.THREAD_PRIORITY_URGENT_DISPLAY) {
            override fun onLooperPrepared() {
                // One step above display priority (PHASE2_PLAN §1.5) where the platform allows it; never fatal.
                try {
                    Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_DISPLAY - 1)
                } catch (e: SecurityException) {
                    // stays at URGENT_DISPLAY
                } catch (e: IllegalArgumentException) {
                    // stays at URGENT_DISPLAY
                }
            }
        }.apply { start() }
        engine = Handler(engineThread.looper)
        notif = RideNotification(this).apply { ensureChannels() }
        crash = CrashAlarmController(
            this, engine, SosStore(root),
            crashStatus = { session?.crashStatus() },
            lastLive = { session?.lastLive() },
            rideId = { activeRideId?.takeIf { it != PENDING_ID } },
            rbrEvent = { type, fields -> session?.event(type, fields) },
            noteSosSent = { session?.noteSosSent() },
            log = { event, rideId, fields -> diag(event, rideId, fields) },
            broadcast = { state -> broadcast(Ipc.EVENT_CRASH, state) },
        )
        wake = WakeLockHolder(this) { e, f -> diag(e, activeRideId, f) }
        messenger = Messenger(IncomingHandler(Looper.getMainLooper()))
        diag("service_create", null, mapOf("pid" to Process.myPid(), "sdk" to Build.VERSION.SDK_INT))
        logExitReasons()
    }

    override fun onBind(intent: Intent?): IBinder = messenger.binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        diag("start_command", activeRideId, mapOf("action" to intent?.action, "flags" to flags, "startId" to startId))
        when (intent?.action) {
            Ipc.ACTION_START -> handleStart(intent)
            Ipc.ACTION_RESUME_UNFINISHED -> handleResumeUnfinished(intent)
            Ipc.ACTION_REFRESH -> if (activeRideId != null) startFg() else stopSelfIfIdle()
            Ipc.ACTION_NOTIF_PAUSE -> engine.post { guard.run("notif_pause") { session?.pause() } }
            Ipc.ACTION_NOTIF_RESUME -> engine.post { guard.run("notif_resume") { session?.resume() } }
            Ipc.ACTION_CRASH_OK -> {
                crash.userOk("notification")
                main.postDelayed({ stopSelfIfIdle() }, 2_000)
            }
            null -> stickyRestart()
            else -> stopSelfIfIdle()
        }
        // Sticky only while a ride is (being) recorded: an idle engine must not be restarted after it is killed.
        return if (activeRideId != null) START_STICKY else START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        diag("task_removed", activeRideId, emptyMap())
        super.onTaskRemoved(rootIntent)
    }

    override fun onTrimMemory(level: Int) {
        diag("trim_memory", activeRideId, mapOf("level" to level, "heapMb" to usedHeapMb()))
        super.onTrimMemory(level)
    }

    /** API 35 FGS timeout: `location` has none today; a future type change must not crash the ride. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        diag("fgs_timeout", activeRideId, mapOf("type" to fgsType))
        engine.post { stopRideGuarded(-1) }
    }

    override fun onDestroy() {
        diag("service_destroy", activeRideId, emptyMap())
        engine.post {
            stopLoops()
            hub?.unregister()
            session?.abandon("service_destroyed")
            session = null
            guard.run("crash_shutdown") { crash.shutdown() }
            obd?.shutdown()
            io.shutdown()
            diagExecutor.shutdown() // queued lines are still written
        }
        engineThread.quitSafely()
        wake.release()
        finalizer.shutdown()
        background.shutdown()
        super.onDestroy()
    }

    // ------------------------------------------------------------------------------------------------ start / recovery

    /** The same checks the UI module runs before `startForegroundService` (DeviceProbe.preflight); kept as a backstop. */
    private fun preflight(): EngineException? = DeviceProbe.preflight(this)

    private fun handleStart(intent: Intent) {
        val reqId = intent.getIntExtra(Ipc.EXTRA_REQUEST_ID, -1)
        val opts = try {
            StartRideOptions.fromJson(intent.getStringExtra(Ipc.EXTRA_OPTIONS).orEmpty())
        } catch (e: EngineException) {
            replyError(reqId, e)
            stopSelfIfIdle()
            return
        }
        if (activeRideId != null) {
            replyError(reqId, EngineException(ErrorCode.ALREADY_RECORDING, "a ride is already being recorded"))
            return
        }
        preflight()?.let {
            replyError(reqId, it)
            stopSelfIfIdle()
            return
        }
        if (!startFg()) {
            replyError(reqId, EngineException(ErrorCode.FGS_START_NOT_ALLOWED, "the ride can only start while Ride Buddy is open"))
            stopSelfIfIdle()
            return
        }
        activeRideId = PENDING_ID
        engine.post { beginRide(opts, reqId) }
    }

    private fun beginRide(opts: StartRideOptions, reqId: Int) {
        try {
            val rideId = Uuid7.generate(System.currentTimeMillis())
            val h = SensorHub(this, engine, sink)
            val s = RideSession.start(
                rideId, opts, SystemClock.elapsedRealtimeNanos(), System.currentTimeMillis(), DeviceProbe.bootCount(this),
                TimeZone.getDefault().id, DeviceProbe.deviceInfo(this), DeviceProbe.rbrDevice(), h.headerSensors(), h.accelMaxRangeMps2,
                files.readGnssLagPrior(), DeviceProbe.startSnapshot(this), store, io, host,
            )
            session = s
            hub = h
            activeRideId = rideId
            began(s, h)
            replyOk(reqId, J.obj("rideId" to rideId).toString())
        } catch (e: Exception) {
            diag("start_failed", null, mapOf("error" to e.toString()))
            activeRideId = null
            leaveForeground()
            replyError(reqId, e as? EngineException ?: EngineException(ErrorCode.INTERNAL, "could not start the ride: ${e.message}", cause = e))
        }
    }

    /** Common tail of start and recovery (engine thread): wake lock, sensors, timers, process summary. */
    private fun began(s: RideSession, h: SensorHub) {
        sessionBeganNs = SystemClock.elapsedRealtimeNanos()
        gpsRestoreAlerted = false
        wake.acquire(System.currentTimeMillis())
        if (!h.start()) s.condition(WarningCode.LOCATION_DISABLED, Severity.WARN, mapOf("reason" to "gnss_register_failed"))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                getSystemService(ActivityManager::class.java)?.setProcessStateSummary(s.rideId.encodeToByteArray())
            } catch (e: Exception) {
                // diagnostics only
            }
        }
        val settings = files.readSettings()
        if (settings.flags.obdBikeHealth) diag("obd_flag_on", s.rideId, emptyMap())
        // Armed only with the flag on at start and consent (d) in sos.json; reads core's crash state, never writes it.
        guard.run("crash_arm") { crash.rideStarted(s.options.featureFlags.crashDetection && settings.flags.crashDetection, s.rideId) }
        guard.run("voice_start") {
            voice?.shutdown()
            voice = app.ridebuddy.engine.voice.VoicePrompter(this, files.dir, s.rideId, background) { e, f -> diag(e, s.rideId, f) }.also { it.start() }
        }
        startLoops()
        updateNotification()
    }

    private fun handleResumeUnfinished(intent: Intent) {
        val reqId = intent.getIntExtra(Ipc.EXTRA_REQUEST_ID, -1)
        val rideId = intent.getStringExtra(Ipc.EXTRA_RIDE_ID).orEmpty()
        if (activeRideId != null) {
            replyError(reqId, EngineException(ErrorCode.ALREADY_RECORDING, "a ride is already being recorded"))
            return
        }
        val j = if (Uuid7.isValid(rideId)) store.readJournal(rideId) else null
        if (j == null || !j.isOpen) {
            replyError(reqId, EngineException(ErrorCode.NOT_FOUND, "no unfinished ride $rideId"))
            stopSelfIfIdle()
            return
        }
        val u = RideRecovery.unfinished(j, store, DeviceProbe.bootCount(this), System.currentTimeMillis())
        if (u["canResume"]?.toString() != "true") {
            replyError(reqId, EngineException(ErrorCode.INVALID_ARGUMENT, "this ride can no longer be resumed; finish it instead"))
            stopSelfIfIdle()
            return
        }
        preflight()?.let {
            replyError(reqId, it)
            stopSelfIfIdle()
            return
        }
        if (!startFg()) {
            replyError(reqId, EngineException(ErrorCode.FGS_START_NOT_ALLOWED, "the ride can only resume while Ride Buddy is open"))
            stopSelfIfIdle()
            return
        }
        notif.cancel(RideNotification.ID_INTERRUPTED)
        activeRideId = rideId
        engine.post { recover(j, "USER_RESUME", reqId) }
    }

    /** `onStartCommand` with a null intent: the system restarted the sticky service after the process died. */
    private fun stickyRestart() {
        if (activeRideId != null) return
        val j = store.journals().firstOrNull { it.isOpen }
        if (j == null) {
            stopSelfIfIdle()
            return
        }
        val now = System.currentTimeMillis()
        val sameBoot = j.bootCount == DeviceProbe.bootCount(this) && j.bootCount >= 0
        if (!sameBoot || now - j.lastAliveUtcMs >= RideRecovery.RESUME_WINDOW_MS) {
            diag("sticky_restart_too_late", j.rideId, mapOf("sameBoot" to sameBoot))
            stopSelfIfIdle()
            return
        }
        if (!DeviceProbe.hasFineLocation(this) || !DeviceProbe.locationEnabled(this) || !startFg()) {
            interrupted(j, "RESTART_NOT_ALLOWED")
            return
        }
        activeRideId = j.rideId
        engine.post { recover(j, "STICKY", -1) }
    }

    private fun interrupted(j: RideJournal, reason: String) {
        diag("recording_interrupted", j.rideId, mapOf("reason" to reason))
        store.writeJournal(j.copy(interruptedReason = reason))
        notif.interrupted()
        broadcast(
            Ipc.EVENT_WARNING,
            WarningEvent(WarningCode.RECORDING_INTERRUPTED, Severity.CRITICAL, j.rideId, System.currentTimeMillis(), mapOf("reason" to reason)).toJson(),
        )
        leaveForeground()
    }

    /** Engine thread: continue [j] in a new segment; the processor is replayed from disk on `rb-finalize`. */
    private fun recover(j: RideJournal, path: String, reqId: Int) {
        try {
            val h = SensorHub(this, engine, sink)
            val now = SystemClock.elapsedRealtimeNanos()
            val s = RideSession.beginRecovery(j, path, now, System.currentTimeMillis(), DeviceProbe.rbrDevice(), h.headerSensors(), store, io, host)
            session = s
            hub = h
            began(s, h)
            val t0 = SystemClock.elapsedRealtime()
            finalizer.execute {
                try {
                    val restored = RideRecovery.restore(store, s.journal, s.recoveryBeforeIndex)
                    engine.post {
                        if (session !== s) return@post
                        if (guard.run("complete_recovery") { s.completeRecovery(restored) }) {
                            diag("recovery_done", s.rideId, mapOf("ms" to SystemClock.elapsedRealtime() - t0, "path" to path))
                            replyOk(reqId, null)
                        } else {
                            replyError(reqId, EngineException(ErrorCode.INTERNAL, "could not restore the ride"))
                        }
                    }
                } catch (e: Throwable) {
                    diag("recovery_failed", s.rideId, mapOf("error" to e.toString()))
                    engine.post {
                        if (session === s) {
                            stopLoops()
                            hub?.unregister()
                            guard.run("crash_disarm") { crash.rideEnded("recovery_failed") }
                            s.abandon("recovery_failed")
                            session = null
                            hub = null
                            activeRideId = null
                            leaveForeground()
                        }
                        replyError(reqId, EngineException(ErrorCode.INTERNAL, "could not restore the ride: ${e.message}"))
                    }
                }
            }
        } catch (e: Exception) {
            diag("recovery_start_failed", j.rideId, mapOf("error" to e.toString()))
            activeRideId = null
            leaveForeground()
            replyError(reqId, e as? EngineException ?: EngineException(ErrorCode.INTERNAL, "could not resume: ${e.message}", cause = e))
        }
    }

    // ------------------------------------------------------------------------------------------------ stop

    /** [stopRide] that answers instead of crashing the process when something in the stop path throws. */
    private fun stopRideGuarded(reqId: Int) {
        if (!guard.run("stop") { stopRide(reqId) }) {
            replyStop(EngineException(ErrorCode.INTERNAL, "the ride could not be stopped cleanly; it is kept as an unfinished ride"), reqId)
        }
    }

    /** Answers every stop request waiting for the current stop (plus [extra]), with [error] or the ride id. */
    private fun replyStop(error: EngineException?, extra: Int = -1, rideId: String? = null) {
        val ids = (stopWaiters.orEmpty() + extra).filter { it >= 0 }.distinct()
        stopWaiters = null
        for (id in ids) if (error != null) replyError(id, error) else replyOk(id, J.obj("rideId" to rideId).toString())
    }

    /**
     * Engine thread: flush sensors → close the last segment → analyse on `rb-finalize` → result.json → reply. A stop that
     * arrives while one is already flushing or finalizing joins it and gets the same answer (no orphaned promise, no
     * second flush that would replace the first one's continuation).
     */
    private fun stopRide(reqId: Int) {
        stopWaiters?.let {
            it.add(reqId)
            return
        }
        val s = session
        if (s == null || (s.state != EngineState.RECORDING && s.state != EngineState.PAUSED)) {
            replyError(reqId, EngineException(ErrorCode.NOT_RECORDING, if (s?.state == EngineState.RECOVERING) "the ride is still resuming" else "no ride is being recorded"))
            return
        }
        stopWaiters = mutableListOf(reqId)
        val h = hub
        val finishUp = finish@{
            logHealth(s, "ride_health_at_stop")
            val stopped = try {
                s.stop()
            } catch (e: Exception) {
                guard.caught("stop_close", e)
                null
            } ?: run {
                replyStop(EngineException(ErrorCode.NOT_RECORDING, "no ride is being recorded"))
                return@finish
            }
            stopLoops()
            guard.run("crash_disarm") { crash.rideEnded("stop") }
            session = null
            hub = null
            updateNotification(EngineState.FINALIZING)
            finalizer.execute {
                val t0 = SystemClock.elapsedRealtime()
                var error: EngineException? = null
                try {
                    val f = RideRecovery.finish(stopped, store) { System.currentTimeMillis() }
                    diag("finish_done", f.rideId, mapOf("ms" to SystemClock.elapsedRealtime() - t0, "corners" to f.result.corners.size, "heapMb" to usedHeapMb()))
                    if (!stopped.selfTest) files.writeGnssLagPrior(f.result.extras.gnssSpeedLagS, f.rideId)
                    broadcast(Ipc.EVENT_FINISHED, J.obj("rideId" to f.rideId))
                } catch (e: Throwable) {
                    diag("finish_failed", stopped.rideId, mapOf("error" to e.toString()))
                    error = EngineException(ErrorCode.INTERNAL, "the ride was saved but could not be analysed: ${e.message}")
                }
                engine.post {
                    replyStop(error, rideId = stopped.rideId)
                    activeRideId = null
                    host.emitState(RideStateEvent(stopped.rideId, EngineState.IDLE, EngineState.FINALIZING, StateReason.USER, System.currentTimeMillis()))
                    leaveForeground()
                    try {
                        store.applyRetention(files.readSettings().maxRawBytes, null)
                    } catch (e: Exception) {
                        diag("retention_failed", null, mapOf("error" to e.toString()))
                    }
                }
            }
        }
        val guardedFinish = {
            if (!guard.run("stop_finish") { finishUp() }) {
                replyStop(EngineException(ErrorCode.INTERNAL, "the ride could not be stopped cleanly; it is kept as an unfinished ride"))
            }
        }
        if (h != null) h.stop(500) { guardedFinish() } else guardedFinish()
    }

    // ------------------------------------------------------------------------------------------------ foreground

    private fun startFg(): Boolean = try {
        startForeground(RideNotification.ID_RECORDING, notif.recording(engineState, session?.lastLive()), ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
        foreground = true
        true
    } catch (e: IllegalStateException) { // includes ForegroundServiceStartNotAllowedException (API 31)
        diag("fgs_start_failed", activeRideId, mapOf("error" to e.javaClass.simpleName))
        false
    } catch (e: SecurityException) {
        diag("fgs_start_failed", activeRideId, mapOf("error" to e.javaClass.simpleName))
        false
    }

    private fun leaveForeground() {
        main.post {
            if (foreground) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                foreground = false
            }
            wake.release()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                try {
                    getSystemService(ActivityManager::class.java)?.setProcessStateSummary(null)
                } catch (e: Exception) {
                    // diagnostics only
                }
            }
            stopSelfIfIdle()
        }
    }

    private fun stopSelfIfIdle() {
        if (activeRideId == null) stopSelf()
    }

    private fun updateNotification(state: EngineState = engineState) {
        if (foreground) notif.update(state, session?.lastLive())
    }

    // ------------------------------------------------------------------------------------------------ timers

    private val pollRunnable = object : Runnable {
        override fun run() {
            if (!loopsRunning) return
            guard.run("poll") { session?.poll(emit = liveClients.isNotEmpty()) }
            engine.postDelayed(this, 100)
        }
    }

    private val tickRunnable = object : Runnable {
        override fun run() {
            if (!loopsRunning) return
            tickCount++
            val s = session
            // Each step is guarded on its own: one failing step must neither kill the process nor skip the others.
            guard.run("tick") { s?.tick() }
            if (s != null) guard.run("voice") { voice?.onTick(s.lastLive()) }
            if (tickCount % 5 == 0L) guard.run("notification") { updateNotification() }
            if (tickCount % 10 == 0L && s != null) guard.run("environment") { checkEnvironment(s) }
            if (tickCount % 60 == 0L && s != null) guard.run("health_log") { logHealth(s, "sensor_health") }
            if (tickCount % 600 == 0L) diag("heap", s?.rideId, mapOf("usedMb" to usedHeapMb(), "maxMb" to Runtime.getRuntime().maxMemory() / MB))
            guard.run("wakelock") { wake.renewIfDue(System.currentTimeMillis()) }
            engine.postDelayed(this, 1_000)
        }
    }

    private fun startLoops() {
        if (loopsRunning) return
        loopsRunning = true
        tickCount = 0
        engine.post(pollRunnable)
        engine.post(tickRunnable)
    }

    private fun stopLoops() {
        voice?.shutdown()
        voice = null
        loopsRunning = false
        engine.removeCallbacks(pollRunnable)
        engine.removeCallbacks(tickRunnable)
    }

    /** Battery, power save, thermal, location, permission and heap conditions (every 10 s, engine thread). */
    private fun checkEnvironment(s: RideSession) {
        val (pct, charging) = DeviceProbe.batteryState(this)
        when {
            pct != null && !charging && pct <= 5 -> {
                if (batteryAlertedFor != s.rideId) {
                    notif.alert(RideNotification.ID_BATTERY, "Battery almost empty", "Ride Buddy keeps recording until the phone switches off.", "ride/live")
                    batteryAlertedFor = s.rideId
                }
                s.condition(WarningCode.LOW_BATTERY, Severity.CRITICAL, mapOf("pct" to pct))
            }
            pct != null && !charging && pct <= 15 -> s.condition(WarningCode.LOW_BATTERY, Severity.WARN, mapOf("pct" to pct))
            else -> s.condition(WarningCode.LOW_BATTERY, null, mapOf("pct" to pct))
        }
        val pm = getSystemService(PowerManager::class.java)
        s.condition(WarningCode.POWER_SAVE_ON, if (pm?.isPowerSaveMode == true) Severity.WARN else null)
        val thermal = pm?.currentThermalStatus ?: 0
        s.condition(WarningCode.THERMAL, if (thermal >= PowerManager.THERMAL_STATUS_SEVERE) Severity.WARN else null, mapOf("status" to thermal))
        s.condition(WarningCode.LOCATION_DISABLED, if (DeviceProbe.locationEnabled(this)) null else Severity.WARN)
        s.condition(
            WarningCode.PERMISSION_REVOKED, if (DeviceProbe.hasFineLocation(this)) null else Severity.CRITICAL, mapOf("permission" to "location"),
        )
        val rt = Runtime.getRuntime()
        val used = (rt.totalMemory() - rt.freeMemory()).toDouble() / rt.maxMemory()
        val mem = mapOf("usedMb" to usedHeapMb(), "maxMb" to rt.maxMemory() / MB)
        s.condition(WarningCode.LOW_MEMORY, if (used > 0.85) Severity.CRITICAL else if (used > 0.70) Severity.WARN else null, mem)
        checkGnssAfterRestart(s)
    }

    /**
     * After a sticky restart from the background, Android 14+ may run the FGS without location access (while-in-use
     * rule, PHASE2_PLAN §6.1): the ride keeps recording motion, but no fix arrives and nothing on screen says why while
     * the phone is in a pocket. If no fix came within [GPS_RESTORE_AFTER_NS] of such a restart, post one alert; tapping
     * it opens the app, whose foreground REFRESH restarts the FGS with location (§1.9).
     */
    private fun checkGnssAfterRestart(s: RideSession) {
        if (gpsRestoreAlerted || s.startPath != "STICKY" || s.state != EngineState.RECORDING) return
        if (s.lastGnssFixTNs != null || SystemClock.elapsedRealtimeNanos() - sessionBeganNs < GPS_RESTORE_AFTER_NS) return
        gpsRestoreAlerted = true
        diag("gnss_missing_after_restart", s.rideId, mapOf("backgroundLocation" to hasBackgroundLocation()))
        notif.alert(RideNotification.ID_GPS_RESTORE, "GPS paused after a restart", "Tap to open Ride Buddy and restore GPS. Motion is still being recorded.", "ride/live")
    }

    private fun hasBackgroundLocation(): Boolean =
        checkSelfPermission(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION) == android.content.pm.PackageManager.PERMISSION_GRANTED

    /**
     * One `sensor_health` line per minute in `engine.log` (and one at stop): delivered IMU rates, lag, gaps, drops,
     * battery and thermal state, so a field ride's debug bundle shows rate, latency and drain over time (PHASE2_PLAN §5.2–§5.3).
     */
    private fun logHealth(s: RideSession, event: String) {
        try {
            val (pct, charging) = DeviceProbe.batteryState(this)
            val pm = getSystemService(PowerManager::class.java)
            diag(
                event, s.rideId,
                s.healthSnapshot() + mapOf(
                    "state" to s.state.name, "batteryPct" to pct, "charging" to charging, "thermal" to (pm?.currentThermalStatus ?: -1),
                    "powerSave" to (pm?.isPowerSaveMode ?: false), "interactive" to (pm?.isInteractive ?: true), "liveClients" to liveClients.size,
                    "heapMb" to usedHeapMb(), "exceptions" to guard.total, "wakeLockHeld" to wake.held,
                ),
            )
        } catch (e: Exception) {
            // diagnostics only
        }
    }

    private fun usedHeapMb(): Long = Runtime.getRuntime().let { (it.totalMemory() - it.freeMemory()) / MB }

    private fun freeBytes(): Long = try {
        StatFs(filesDir.path).availableBytes
    } catch (e: IllegalArgumentException) {
        Long.MAX_VALUE
    }

    // ------------------------------------------------------------------------------------------------ session glue

    private val sink = object : SensorHub.Sink {
        override fun onAccel(s: AccelSample) {
            guard.run("accel") { session?.onAccel(s) }
        }

        override fun onGyro(s: GyroSample) {
            guard.run("gyro") { session?.onGyro(s) }
        }

        override fun onGnss(f: GnssFix) {
            guard.run("gnss") { session?.onGnss(f) }
        }

        override fun onBaro(s: BaroSample) {
            guard.run("baro") { session?.onBaro(s) }
        }

        override fun onAttitude(s: AttitudeSample) {
            guard.run("attitude") { session?.onAttitude(s) }
        }

        override fun onAccuracy(e: SensorAccuracyEvent) {
            guard.run("accuracy") { session?.onAccuracy(e) }
        }

        override fun onGnssStatus(fields: Map<String, Any?>) {
            guard.run("gnss_status") { session?.event("gnss_status", fields) }
        }

        override fun onProviderEnabled(enabled: Boolean) {
            guard.run("provider") { session?.condition(WarningCode.LOCATION_DISABLED, if (enabled) null else Severity.WARN) }
        }

        override fun log(event: String, fields: Map<String, Any?>) = diag(event, activeRideId, fields)
    }

    private val host = object : SessionHost {
        override fun elapsedNs(): Long = SystemClock.elapsedRealtimeNanos()
        override fun utcMs(): Long = System.currentTimeMillis()
        override fun freeBytes(): Long = this@RideRecordingService.freeBytes()
        override fun emitLive(json: String) = broadcastRaw(Ipc.EVENT_LIVE, json, liveClients)
        override fun emitWarning(w: WarningEvent) {
            broadcast(Ipc.EVENT_WARNING, w.toJson())
            if (w.code == WarningCode.LOW_STORAGE && w.severity == Severity.CRITICAL) {
                notif.alert(RideNotification.ID_STORAGE, "Phone storage is full", "Ride analysis continues; raw recording stopped.", "ride/live")
            }
        }

        override fun emitState(e: RideStateEvent) {
            engineState = e.state
            broadcast(Ipc.EVENT_STATE, e.toJson())
            updateNotification(e.state)
        }

        override fun log(rideId: String?, event: String, fields: Map<String, Any?>) = diag(event, rideId, fields)
    }

    /**
     * One diagnostics line: built on the caller's thread (exact time), appended on `rb-diag` (file appends, and the 1 MB
     * trim of `diagnostics.log`, must not stall `rb-engine`). Never throws.
     */
    private fun diag(event: String, rideId: String?, fields: Map<String, Any?>) {
        val line = try {
            EngineFiles.line(System.currentTimeMillis(), "engine", event, rideId, fields)
        } catch (e: Exception) {
            EngineFiles.line(System.currentTimeMillis(), "engine", event, rideId, mapOf("diagError" to e.toString()))
        }
        val perRide = rideId != null && rideId != PENDING_ID && Uuid7.isValid(rideId)
        val write = Runnable {
            files.appendDiagnostic(line)
            if (perRide) store.appendLog(rideId!!, line)
        }
        try {
            diagExecutor.execute(write)
        } catch (e: RejectedExecutionException) {
            write.run() // service shutting down: write in place
        }
    }

    private fun onIoError(what: String, t: Throwable) {
        diag("io_error", activeRideId, mapOf("what" to what, "error" to t.toString()))
        engine.post { guard.run("io_error") { session?.warnOnce(WarningCode.WRITE_FAILED, Severity.CRITICAL, mapOf("error" to (t.message ?: t.javaClass.simpleName))) } }
    }

    private fun logExitReasons() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        try {
            val am = getSystemService(ActivityManager::class.java) ?: return
            for (x in am.getHistoricalProcessExitReasons(packageName, 0, 3)) {
                if (!x.processName.endsWith(":engine")) continue
                diag(
                    "previous_exit", x.processStateSummary?.decodeToString(),
                    mapOf("reason" to x.reason, "description" to x.description, "importance" to x.importance, "timestamp" to x.timestamp, "pss" to x.pss),
                )
            }
        } catch (e: Exception) {
            // diagnostics only
        }
    }

    // ------------------------------------------------------------------------------------------------ IPC

    private fun send(to: Messenger, what: Int, data: Bundle): Boolean {
        val m = Message.obtain(null, what)
        m.data = data
        return try {
            to.send(m)
            true
        } catch (e: RemoteException) {
            clients.remove(to)
            liveClients.remove(to)
            false
        }
    }

    private fun broadcastRaw(event: String, json: String, targets: Collection<Messenger> = clients) {
        for (c in targets) send(c, Ipc.MSG_EVENT, Bundle().apply {
            putString(Ipc.KEY_EVENT, event)
            putString(Ipc.KEY_JSON, json)
        })
    }

    private fun broadcast(event: String, json: JsonElement) = broadcastRaw(event, json.toString())

    /** Replies go to every registered client (ids are unique per UI process); [reqId] < 0 means nobody asked. */
    private fun replyOk(reqId: Int, result: String?) {
        if (reqId < 0) return
        for (c in clients) send(c, Ipc.MSG_REPLY, Bundle().apply {
            putInt(Ipc.KEY_ID, reqId)
            putBoolean(Ipc.KEY_OK, true)
            putString(Ipc.KEY_RESULT, result)
        })
    }

    private fun replyError(reqId: Int, e: EngineException) {
        if (reqId < 0) return
        for (c in clients) send(c, Ipc.MSG_REPLY, Bundle().apply {
            putInt(Ipc.KEY_ID, reqId)
            putBoolean(Ipc.KEY_OK, false)
            putString(Ipc.KEY_CODE, e.code.name)
            putString(Ipc.KEY_MESSAGE, e.wireMessage())
        })
    }

    private inner class IncomingHandler(looper: Looper) : Handler(looper) {
        override fun handleMessage(msg: Message) {
            val from = msg.replyTo
            when (msg.what) {
                Ipc.MSG_REGISTER -> if (from != null) clients.add(from)
                Ipc.MSG_UNREGISTER -> if (from != null) {
                    clients.remove(from)
                    liveClients.remove(from)
                }
                Ipc.MSG_LIVE_SUBSCRIBE -> if (from != null) {
                    if (msg.arg1 == 1) liveClients.add(from) else liveClients.remove(from)
                }
                Ipc.MSG_REQUEST -> {
                    if (from != null) clients.add(from)
                    val d = msg.data
                    request(d.getInt(Ipc.KEY_ID), d.getString(Ipc.KEY_OP).orEmpty(), d.getString(Ipc.KEY_ARG), d.getString(Ipc.KEY_ARG2), d.getString(Ipc.KEY_ARG3))
                }
            }
        }
    }

    /** Runs [block] on [executor] and turns its result or exception into the reply. */
    private fun answer(reqId: Int, executor: (Runnable) -> Unit, block: () -> String?) = executor(
        Runnable {
            try {
                replyOk(reqId, block())
            } catch (e: EngineException) {
                replyError(reqId, e)
            } catch (e: NoSuchElementException) {
                replyError(reqId, EngineException(ErrorCode.NOT_FOUND, e.message ?: "not found"))
            } catch (e: IllegalArgumentException) {
                replyError(reqId, EngineException(ErrorCode.INVALID_ARGUMENT, e.message ?: "invalid argument"))
            } catch (e: Throwable) {
                diag("request_failed", activeRideId, mapOf("error" to e.toString()))
                replyError(reqId, EngineException(ErrorCode.INTERNAL, e.message ?: e.javaClass.simpleName))
            }
        },
    )

    private val onEngine: (Runnable) -> Unit = { engine.post(it) }
    private val onFinalizer: (Runnable) -> Unit = { finalizer.execute(it) }
    private val onBackground: (Runnable) -> Unit = { background.execute(it) }

    private fun notActive(rideId: String) {
        if (!Uuid7.isValid(rideId)) throw EngineException(ErrorCode.INVALID_ARGUMENT, "invalid ride id")
        if (rideId == activeRideId) throw EngineException(ErrorCode.INVALID_ARGUMENT, "the ride is still being recorded")
    }

    private fun obdManager(): ObdManager = obd ?: ObdManager(
        this, { files.obdEnabled() },
        onSample = { sample -> engine.post { guard.run("obd") { session?.onObd(sample) } } },
        onStatus = { status -> broadcast(Ipc.EVENT_OBD, status) },
        log = { m -> diag("obd", activeRideId, mapOf("message" to m)) },
    ).also { obd = it }

    private fun request(id: Int, op: String, arg: String?, arg2: String?, arg3: String? = null) {
        when (op) {
            Ipc.OP_PAUSE -> answer(id, onEngine) {
                if (session?.pause() != true) throw EngineException(ErrorCode.NOT_RECORDING, "no ride is recording")
                null
            }
            Ipc.OP_RESUME -> answer(id, onEngine) {
                if (session?.resume() != true) throw EngineException(ErrorCode.NOT_RECORDING, "no paused ride")
                null
            }
            Ipc.OP_STOP -> engine.post { stopRideGuarded(id) }
            Ipc.OP_ACTIVE -> answer(id, onEngine) { session?.takeIf { it.isActive }?.activeRideJson()?.toString() }
            Ipc.OP_STATE -> replyOk(id, engineState.name)
            Ipc.OP_LIVE_RATE -> answer(id, onEngine) {
                val hz = arg?.toIntOrNull() ?: throw EngineException(ErrorCode.INVALID_ARGUMENT, "live rate")
                if (hz !in StartRideOptions.LIVE_RATES) throw EngineException(ErrorCode.INVALID_ARGUMENT, "live rate must be 1, 2 or 5")
                session?.setLiveRate(hz)
                null
            }
            Ipc.OP_FLAGS -> answer(id, onBackground) {
                val flags = FeatureFlags.fromJson(J.parseObject(arg.orEmpty()))
                files.writeSettings(files.readSettings().copy(flags = flags))
                if (!flags.obdBikeHealth) obd?.disconnect()
                engine.post { guard.run("crash_flag") { crash.setFlag(flags.crashDetection) } }
                null
            }
            Ipc.OP_ACK -> answer(id, onFinalizer) {
                val rideId = arg.orEmpty()
                notActive(rideId)
                store.acknowledge(rideId)
                null
            }
            Ipc.OP_UNFINISHED -> answer(id, onEngine) {
                val boot = DeviceProbe.bootCount(this)
                val now = System.currentTimeMillis()
                J.arr(
                    store.journals()
                        .filter { it.rideId != activeRideId && (it.isOpen || (it.state == JournalState.STOPPED && store.readResult(it.rideId) == null)) }
                        .map { RideRecovery.unfinished(it, store, boot, now) },
                ).toString()
            }
            Ipc.OP_FINALIZE -> answer(id, onFinalizer) {
                val rideId = arg.orEmpty()
                notActive(rideId)
                val j = store.readJournal(rideId) ?: throw NoSuchElementException("no ride $rideId")
                if (j.state != JournalState.FINALIZED || store.readResult(rideId) == null) {
                    val f = RideRecovery.finalizeFromDisk(store, j) { System.currentTimeMillis() }
                    notif.cancel(RideNotification.ID_INTERRUPTED)
                    broadcast(Ipc.EVENT_FINISHED, J.obj("rideId" to f.rideId))
                }
                J.obj("rideId" to rideId).toString()
            }
            Ipc.OP_DISCARD, Ipc.OP_DELETE_RAW -> answer(id, onFinalizer) {
                val rideId = arg.orEmpty()
                notActive(rideId)
                if (op == Ipc.OP_DISCARD && store.readJournal(rideId) == null) throw NoSuchElementException("no ride $rideId")
                if (!store.deleteRide(rideId)) throw EngineException(ErrorCode.INTERNAL, "could not delete the ride files")
                if (op == Ipc.OP_DISCARD) notif.cancel(RideNotification.ID_INTERRUPTED)
                null
            }
            Ipc.OP_REANALYZE -> answer(id, onFinalizer) {
                val rideId = arg.orEmpty()
                notActive(rideId)
                // arg3: the bike override (engine.md §14), null = keep the journal's bike. Parsed before any work.
                val bike = arg3?.let { BikeOverride.fromJson(it) }
                val j = store.readJournal(rideId) ?: throw NoSuchElementException("no ride $rideId")
                RideRecovery.reanalyze(store, j, arg2, bike)
                null
            }
            Ipc.OP_RETENTION -> answer(id, onFinalizer) {
                val max = arg?.toLongOrNull() ?: throw EngineException(ErrorCode.INVALID_ARGUMENT, "maxRawBytes")
                if (max < StorageBudget.MIN_MAX_RAW_BYTES) throw EngineException(ErrorCode.INVALID_ARGUMENT, "maxRawBytes below 64 MB")
                files.writeSettings(files.readSettings().copy(maxRawBytes = max))
                store.applyRetention(max, activeRideId)
                null
            }
            Ipc.OP_OBD_SCAN -> answer(id, onBackground) { J.arr(obdManager().scan(arg?.toLongOrNull() ?: 10_000)).toString() }
            Ipc.OP_OBD_CONNECT -> answer(id, onBackground) {
                obdManager().connect(arg.orEmpty(), arg2)
                null
            }
            Ipc.OP_OBD_DISCONNECT -> answer(id, onBackground) {
                obd?.disconnect()
                null
            }
            Ipc.OP_OBD_STATUS -> answer(id, onBackground) { obdManager().status().toString() }
            Ipc.OP_OBD_DTCS -> answer(id, onBackground) {
                val (stored, pending) = obdManager().readDtcs()
                engine.post { guard.run("dtcs") { session?.onDtcs(stored) } }
                J.obj("stored" to stored, "pending" to pending).toString()
            }
            Ipc.OP_OBD_LIVE -> answer(id, onBackground) { obdManager().liveSnapshot().toString() }
            Ipc.OP_CRASH_TEST -> answer(id, onEngine) { crash.startTest().toString() }
            Ipc.OP_CRASH_OK -> answer(id, onEngine) {
                crash.userOk("app")
                null
            }
            Ipc.OP_CRASH_STATE -> answer(id, onEngine) { crash.state().toString() }
            else -> replyError(id, EngineException(ErrorCode.INVALID_ARGUMENT, "unknown operation $op"))
        }
    }

    companion object {
        private const val MB = 1024L * 1024L

        /** Marks "a start is being processed" between the intent and the session (blocks a second start). */
        private const val PENDING_ID = "pending"

        /** No fix this long after a sticky restart → the "GPS paused after a restart" alert. */
        private const val GPS_RESTORE_AFTER_NS = 30_000_000_000L
    }
}
