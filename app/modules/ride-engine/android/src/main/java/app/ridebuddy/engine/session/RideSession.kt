package app.ridebuddy.engine.session

import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.WireJson
import app.ridebuddy.core.model.DeviceInfo
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.core.model.MotionState
import app.ridebuddy.core.model.Placement
import app.ridebuddy.core.rbr.RbrApp
import app.ridebuddy.core.rbr.RbrDevice
import app.ridebuddy.core.rbr.RbrEndReason
import app.ridebuddy.core.rbr.RbrFormat
import app.ridebuddy.core.rbr.RbrHeader
import app.ridebuddy.core.rbr.RbrReplay
import app.ridebuddy.core.rbr.RbrSensor
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.AttitudeSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.ObdSample
import app.ridebuddy.core.sensor.SampleStatus
import app.ridebuddy.core.sensor.SensorAccuracyEvent
import app.ridebuddy.core.sensor.SensorKind
import app.ridebuddy.engine.logic.EngineState
import app.ridebuddy.engine.logic.GnssWatch
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.LiveThrottle
import app.ridebuddy.engine.logic.RideStateEvent
import app.ridebuddy.engine.logic.SegmentPolicy
import app.ridebuddy.engine.logic.SensorHealth
import app.ridebuddy.engine.logic.Severity
import app.ridebuddy.engine.logic.StartRideOptions
import app.ridebuddy.engine.logic.StateReason
import app.ridebuddy.engine.logic.StorageBudget
import app.ridebuddy.engine.logic.WarningCode
import app.ridebuddy.engine.logic.WarningEvent
import app.ridebuddy.engine.logic.WarningGate
import app.ridebuddy.engine.record.IoWriter
import app.ridebuddy.engine.record.JournalState
import app.ridebuddy.engine.record.RideJournal
import app.ridebuddy.engine.record.RideStore
import app.ridebuddy.engine.record.SegmentInfo
import app.ridebuddy.engine.record.SegmentRecorder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** A stopped ride, ready for [RideRecovery.finish] (on the finalize thread, after the sensors are unregistered). */
class StoppedRide(val journal: RideJournal, val processor: RideProcessor, val endTNs: Long, val segmentCount: Int) {
    val rideId: String get() = journal.rideId
    val selfTest: Boolean get() = journal.selfTest
}

/**
 * One recording (PHASE2_PLAN §1.5–§1.6): owns core's [RideProcessor] and the open `.rbr` segment. Every sample is
 * written first and the **stored** sample (quantised by the writer) is what core receives; drops that depend on arrival
 * order are logged; pause/resume/restart times are the stored event times. So the result on the phone equals a replay of
 * the files (CONTRACTS §6.7), which is what makes crash recovery by replay exact.
 *
 * Not thread-safe: the service calls it from the `rb-engine` thread only.
 */
class RideSession private constructor(
    journal: RideJournal,
    private val store: RideStore,
    private val io: IoWriter,
    private val host: SessionHost,
    private val rbrDevice: RbrDevice,
    private val sensors: List<RbrSensor>,
    private val policy: SegmentPolicy,
) {
    var journal: RideJournal = journal
        private set
    val rideId: String get() = journal.rideId
    val options: StartRideOptions get() = journal.options

    var state: EngineState = EngineState.STARTING
        private set

    private var processor: RideProcessor? = null
    private var recorder: SegmentRecorder? = null

    /** True after storage ran out: processing continues, nothing more is written (`low_storage` critical). */
    var rawDisabled: Boolean = false
        private set

    // Mirrors of what a replay computes for the ride's end (RbrReplay.Restored): the newest applied item and the
    // last closed segment's END lastTNs.
    private var lastApplied: Long? = null
    private var lastEndTNs: Long? = null

    private val lastRawT = HashMap<Int, Long>()

    /** Samples dropped because their stream went back in time (never written; a replay would reorder them). */
    var droppedNonMonotonic: Long = 0
        private set

    // Recovery: samples older than the restart are dropped; until the replayed processor is ready, stored samples wait.
    private var restartFloorNs = Long.MIN_VALUE
    private var pending: ArrayDeque<(RideProcessor) -> Unit>? = null
    private var pendingDropped = 0L

    /** Segments with an index below this belong to the recording before the restart (they are replayed). */
    var recoveryBeforeIndex: Int = -1
        private set
    private var resumeAfterRecovery = EngineState.RECORDING
    private var restartTq = 0L
    private var restartGapS = 0.0
    private var restartPath = ""

    private val health = SensorHealth()
    private val gnssWatch = GnssWatch()
    private val gate = WarningGate()
    private var mockReported = false
    val throttle = LiveThrottle(journal.options.liveRateHz)

    private var lastLive: LiveMetrics? = null
    private var lastLiveJsonCache: String? = null
    private var lastPlacement: Placement? = null
    private var lastHeartbeatNs = Long.MIN_VALUE
    private var lastStorageCheckNs = Long.MIN_VALUE

    /** The latest live snapshot (polled at 10 Hz), or null before the first poll. */
    fun lastLive(): LiveMetrics? = lastLive

    /** [lastLive] as CONTRACTS §4 JSON. */
    val lastLiveJson: String?
        get() {
            val m = lastLive ?: return null
            return lastLiveJsonCache ?: WireJson.encodeLiveMetrics(m).also { lastLiveJsonCache = it }
        }

    val isActive: Boolean get() = state == EngineState.RECORDING || state == EngineState.PAUSED || state == EngineState.RECOVERING

    /** Boot time of the newest GNSS fix this session received, or null (e.g. no location access after a restart). */
    val lastGnssFixTNs: Long? get() = gnssWatch.lastFixTNs

    /** How this session began: `START`, or the recovery path (`STICKY` / `USER_RESUME`). */
    val startPath: String get() = restartPath.ifEmpty { "START" }

    /** Delivered IMU rates, lag, gaps and drop counters (the service logs it every minute and at stop, for field analysis). */
    fun healthSnapshot(): Map<String, Any?> = health.snapshot() + mapOf(
        "droppedNonMonotonic" to droppedNonMonotonic,
        "queueDropped" to pendingDropped,
        "ioQueuedBytes" to io.queuedBytes(),
        "rawDisabled" to rawDisabled,
        "segment" to recorder?.index,
    )

    // ------------------------------------------------------------------------------------------------ samples

    fun onAccel(s: AccelSample) {
        if (!accepting(RbrFormat.STREAM_ACCEL, s.tNs)) return
        health.onSample(SensorHealth.Stream.ACCEL, s.tNs, host.elapsedNs())
        val q = recorder?.let { it.writer.addAccel(s) ?: return } ?: s
        apply(SensorKind.ACCEL, q.tNs) { it.onAccel(q) }
    }

    fun onGyro(s: GyroSample) {
        if (!accepting(RbrFormat.STREAM_GYRO, s.tNs)) return
        health.onSample(SensorHealth.Stream.GYRO, s.tNs, host.elapsedNs())
        val q = recorder?.let { it.writer.addGyro(s) ?: return } ?: s
        apply(SensorKind.GYRO, q.tNs) { it.onGyro(q) }
    }

    fun onGnss(f: GnssFix) {
        if (!accepting(RbrFormat.STREAM_GNSS, f.tNs)) return
        gnssWatch.onFix(f.tNs)
        if (f.isMock && !mockReported) {
            mockReported = true
            send(gate.once(WarningCode.MOCK_LOCATION, Severity.WARN, rideId, host.utcMs()))
        }
        val q = recorder?.let { it.writer.addGnss(f) ?: return } ?: f
        apply(SensorKind.GNSS, q.tNs) { it.onGnss(q) }
    }

    fun onBaro(s: BaroSample) {
        if (!accepting(RbrFormat.STREAM_BARO, s.tNs)) return
        val q = recorder?.let { it.writer.addBaro(s) ?: return } ?: s
        apply(SensorKind.BARO, q.tNs) { it.onBaro(q) }
    }

    fun onAttitude(s: AttitudeSample) {
        if (!accepting(RbrFormat.STREAM_ATTITUDE, s.tNs)) return
        val q = recorder?.let { it.writer.addAttitude(s) ?: return } ?: s
        apply(null, q.tNs) {
            it.onAttitude(q)
            null
        }
    }

    fun onObd(s: ObdSample) {
        if (!accepting(RbrFormat.STREAM_OBD, s.tNs)) return
        val q = recorder?.let { it.writer.addObd(s) ?: return } ?: s
        apply(SensorKind.OBD, q.tNs) { it.onObd(q) }
    }

    /** An OS accuracy change (applied by core for accel/gyro; recorded for every sensor). */
    fun onAccuracy(e: SensorAccuracyEvent) {
        if (!isActive) return
        val q = recorder?.writer?.addAccuracy(e) ?: e
        apply(null, q.tNs) {
            it.onAccuracy(q)
            null
        }
    }

    /** OBD trouble codes read during the ride. */
    fun onDtcs(codes: List<String>) {
        if (!isActive) return
        val t = host.elapsedNs()
        val tq = recorder?.let {
            it.writer.addDtcs(t, codes)
            it.quantize(t)
        } ?: t
        apply(null, tq) {
            it.onDtcs(codes)
            null
        }
    }

    /** A diagnostic `.rbr` EVENTS line (e.g. `gnss_status`); not applied by core. */
    fun event(type: String, fields: Map<String, Any?> = emptyMap()) {
        val r = recorder ?: return
        r.writer.addEvent(host.elapsedNs(), type, fields.mapValues { J.el(it.value) })
    }

    /**
     * Core's crash detector state for the crash alarm (flag `crash_detection`, engine.md §15). A read only: the engine
     * never cancels core's detector, so the phone's result stays equal to a replay. Null while recovery replays.
     */
    fun crashStatus(): RideProcessor.CrashStatus? = if (isActive) processor?.crashStatus() else null

    /** The engine sent an SOS for this ride: a `sos_sent` event (a replay applies it) and `events.sosSent` in the summary. */
    fun noteSosSent() {
        if (!isActive) return
        val tq = control(host.elapsedNs(), RbrFormat.EVENT_SOS_SENT)
        apply(null, tq) {
            it.noteSosSent()
            null
        }
    }

    private fun accepting(streamId: Int, tNs: Long): Boolean {
        if (!isActive) return false
        if (tNs < restartFloorNs) return false
        val last = lastRawT[streamId]
        if (last != null && tNs <= last) {
            droppedNonMonotonic++
            if (droppedNonMonotonic == 1L || droppedNonMonotonic % 1000 == 0L) {
                host.log(rideId, "sample_dropped_nonmonotonic", mapOf("stream" to streamId, "count" to droppedNonMonotonic))
            }
            return false
        }
        lastRawT[streamId] = tNs
        return true
    }

    /** Feeds a stored item to core now, or queues it while recovery replays the earlier segments. */
    private fun apply(kind: SensorKind?, tNs: Long, feed: (RideProcessor) -> SampleStatus?) {
        val p = processor
        if (p != null) {
            applyNow(p, kind, tNs, feed)
            return
        }
        val q = pending ?: return
        if (q.size >= MAX_PENDING) {
            pendingDropped++
            return
        }
        q.addLast { pp -> applyNow(pp, kind, tNs, feed) }
    }

    private fun applyNow(p: RideProcessor, kind: SensorKind?, tNs: Long, feed: (RideProcessor) -> SampleStatus?) {
        val status = feed(p)
        if (status != null && kind != null && RbrFormat.mustLogRejection(status)) {
            recorder?.writer?.addRejection(kind, tNs, status)
        } else {
            lastApplied = maxOf(lastApplied ?: tNs, tNs)
        }
    }

    // ------------------------------------------------------------------------------------------------ controls

    /** User pause (from the app or the notification). */
    fun pause(): Boolean {
        if (state != EngineState.RECORDING) return false
        val tq = control(host.elapsedNs(), "user_pause")
        apply(null, tq) {
            it.pause(tq)
            null
        }
        journal = journal.copy(state = JournalState.PAUSED, pausedAtNs = tq)
        store.writeJournal(journal, io)
        setState(EngineState.PAUSED, StateReason.USER)
        return true
    }

    fun resume(): Boolean {
        if (state != EngineState.PAUSED) return false
        val tq = control(host.elapsedNs(), "user_resume")
        apply(null, tq) {
            it.resume(tq)
            null
        }
        journal = journal.copy(state = JournalState.RECORDING, pausedAtNs = null)
        store.writeJournal(journal, io)
        setState(EngineState.RECORDING, StateReason.USER)
        return true
    }

    private fun control(tNs: Long, type: String): Long = recorder?.let {
        it.writer.addEvent(tNs, type)
        it.quantize(tNs)
    } ?: tNs

    fun setLiveRate(hz: Int) {
        throttle.rateHz = hz
    }

    // ------------------------------------------------------------------------------------------------ periodic

    /** Once per second: flush + fsync, rollover, storage, sensor health, journal heartbeat. */
    fun tick() {
        if (!isActive) return
        val now = host.elapsedNs()
        recorder?.flushDue(now)
        recorder?.let { r -> if (policy.shouldRoll(r.t0BootNs, now, r.bytes)) rollover(now) }
        if (lastStorageCheckNs == Long.MIN_VALUE || now - lastStorageCheckNs >= 10_000_000_000L) {
            lastStorageCheckNs = now
            checkStorage()
        }
        checkHealth(now)
        if (io.queuedBytes() > 8L * 1024 * 1024) {
            send(gate.once(WarningCode.WRITE_FAILED, Severity.WARN, rideId, host.utcMs(), mapOf("error" to "io_queue_full")))
        }
        if (lastHeartbeatNs == Long.MIN_VALUE || now - lastHeartbeatNs >= HEARTBEAT_NS) {
            lastHeartbeatNs = now
            journal = journal.copy(lastAliveElapsedNs = now, lastAliveUtcMs = host.utcMs())
            store.writeJournal(journal, io)
        }
    }

    /** Computes live metrics (10 Hz) and sends them at the live rate when [emit]. */
    fun poll(emit: Boolean) {
        val p = processor ?: return
        if (state != EngineState.RECORDING && state != EngineState.PAUSED) return
        val m = p.liveMetrics()
        lastLive = m
        lastLiveJsonCache = null
        if (m.placement != lastPlacement) {
            if (lastPlacement != null) event("placement_changed", mapOf("from" to lastPlacement?.name, "to" to m.placement.name))
            lastPlacement = m.placement
        }
        if (emit && throttle.admit(host.elapsedNs())) lastLiveJson?.let(host::emitLive)
    }

    /**
     * Raise ([severity] non-null) or clear an environment condition the service watches (battery, power save, thermal,
     * location, permission, memory): one gate for every warning, each also logged in the `.rbr`.
     */
    fun condition(code: WarningCode, severity: Severity?, details: Map<String, Any?> = emptyMap()) {
        val now = host.utcMs()
        send(if (severity == null) gate.clear(code, rideId, now, details) else gate.raise(code, severity, rideId, now, details))
    }

    /** A one-shot warning from the service (e.g. `recording_interrupted`). */
    fun warnOnce(code: WarningCode, severity: Severity, details: Map<String, Any?> = emptyMap()) =
        send(gate.once(code, severity, rideId, host.utcMs(), details))

    private fun rollover(now: Long) {
        closeSegment(RbrEndReason.SEGMENT_ROLLOVER, isLast = false)
        openSegment(now, host.utcMs())
        store.writeJournal(journal, io)
        host.log(rideId, "segment_rollover", mapOf("segmentIndex" to recorder?.index))
    }

    private fun checkStorage() {
        val free = host.freeBytes()
        val now = host.utcMs()
        when {
            free < StorageBudget.CRITICAL_FREE_BYTES -> {
                send(gate.raise(WarningCode.LOW_STORAGE, Severity.CRITICAL, rideId, now, mapOf("freeBytes" to free)))
                if (recorder != null) {
                    closeSegment(RbrEndReason.LOW_STORAGE, isLast = false)
                    rawDisabled = true
                    store.writeJournal(journal, io)
                    host.log(rideId, "raw_disabled_low_storage", mapOf("freeBytes" to free))
                }
            }
            free < StorageBudget.WARN_FREE_BYTES ->
                send(gate.raise(WarningCode.LOW_STORAGE, Severity.WARN, rideId, now, mapOf("freeBytes" to free)))
            else -> send(gate.clear(WarningCode.LOW_STORAGE, rideId, now, mapOf("freeBytes" to free)))
        }
    }

    private fun checkHealth(now: Long) {
        val utc = host.utcMs()
        for (g in health.takeGaps()) {
            send(gate.once(WarningCode.IMU_GAP, Severity.WARN, rideId, utc, mapOf("stream" to g.stream.name.lowercase(), "gapS" to round2(g.gapS))))
        }
        if (state == EngineState.RECORDING) {
            for (s in SensorHealth.Stream.entries) {
                if (health.silent(s, now)) send(gate.once(WarningCode.IMU_GAP, Severity.WARN, rideId, utc, mapOf("stream" to s.name.lowercase(), "gapS" to null)))
            }
        }
        val low = SensorHealth.Stream.entries.firstOrNull { health.lowRate(it) }
        if (low != null) {
            send(
                gate.raise(
                    WarningCode.LOW_SENSOR_RATE, Severity.WARN, rideId, utc,
                    mapOf("stream" to low.name.lowercase(), "rateHz" to health.rateHz[low.ordinal]?.let(::round2)),
                ),
            )
        } else {
            send(gate.clear(WarningCode.LOW_SENSOR_RATE, rideId, utc))
        }
        if (health.lagging()) {
            send(gate.raise(WarningCode.ENGINE_LAG, Severity.WARN, rideId, utc, mapOf("p95LagMs" to health.lagP95Ns?.let { it / 1_000_000 })))
        } else {
            send(gate.clear(WarningCode.ENGINE_LAG, rideId, utc))
        }
        when (val c = gnssWatch.evaluate(now, lastLive?.motion == MotionState.MOVING && state == EngineState.RECORDING)) {
            is GnssWatch.Lost -> send(gate.once(WarningCode.GNSS_LOST, Severity.WARN, rideId, utc, mapOf("gapS" to round2(c.sinceS))))
            is GnssWatch.Regained -> send(gate.once(WarningCode.GNSS_REGAINED, Severity.INFO, rideId, utc, mapOf("gapS" to round2(c.gapS))))
            null -> Unit
        }
    }

    private fun send(w: WarningEvent?) {
        w ?: return
        recorder?.writer?.addEvent(
            host.elapsedNs(), w.code.wire, mapOf("severity" to JsonPrimitive(w.severity.wire), "details" to J.obj(w.details) as JsonElement),
        )
        host.emitWarning(w)
        host.log(rideId, "warning", mapOf("code" to w.code.wire, "severity" to w.severity.wire, "details" to J.obj(w.details)))
    }

    // ------------------------------------------------------------------------------------------------ stop / recovery

    /**
     * Stops recording: closes the last segment (END `USER_STOP`, last segment), waits until every byte is on disk and
     * marks the journal STOPPED. Returns null when there is no recording to stop. The caller unregisters the sensors
     * first, then runs [RideRecovery.finish].
     */
    fun stop(): StoppedRide? {
        if (state != EngineState.RECORDING && state != EngineState.PAUSED) return null
        val p = processor ?: return null
        setState(EngineState.STOPPING, StateReason.USER)
        closeSegment(RbrEndReason.USER_STOP, isLast = true)
        val now = host.elapsedNs()
        val end = maxOf(lastEndTNs ?: lastApplied ?: now, lastApplied ?: lastEndTNs ?: now)
        io.drain()
        journal = journal.copy(state = JournalState.STOPPED, lastAliveElapsedNs = now, lastAliveUtcMs = host.utcMs())
        store.writeJournal(journal)
        setState(EngineState.FINALIZING, StateReason.USER)
        host.log(rideId, "ride_stopped", mapOf("segments" to journal.segments.size) + healthSnapshot())
        return StoppedRide(journal, p, end, journal.segments.size)
    }

    /**
     * Ends this session without a result after the IO failed or the service is going away for good: the segment is
     * left open (a later finalize reads it), the journal stays RECORDING/PAUSED so the ride shows as unfinished.
     */
    fun abandon(reason: String) {
        if (!isActive) return
        recorder?.let { it.writer.flush() }
        journal = journal.copy(lastAliveElapsedNs = host.elapsedNs(), lastAliveUtcMs = host.utcMs(), interruptedReason = reason)
        store.writeJournal(journal, io)
        io.drain()
        state = EngineState.IDLE
        host.log(rideId, "ride_abandoned", mapOf("reason" to reason))
    }

    /** Called with the processor rebuilt from the segments before [recoveryBeforeIndex]; resumes live processing. */
    fun completeRecovery(restored: RbrReplay.Restored) {
        check(state == EngineState.RECOVERING) { "not recovering" }
        val p = restored.processor
        p.noteServiceRestart(restartTq)
        processor = p
        lastApplied = maxOf(restored.lastItemTNs ?: restartTq, restartTq)
        val queued = pending
        pending = null
        queued?.forEach { it(p) }
        val target = resumeAfterRecovery
        journal = journal.copy(state = if (target == EngineState.PAUSED) JournalState.PAUSED else JournalState.RECORDING)
        store.writeJournal(journal, io)
        setState(target, StateReason.RECOVERED)
        send(
            gate.once(
                WarningCode.KILLED_AND_RECOVERED, Severity.WARN, rideId, host.utcMs(),
                mapOf("gapS" to round2(restartGapS), "restartPath" to restartPath),
            ),
        )
        host.log(
            rideId, "recovered",
            mapOf("restoredSegments" to restored.segmentCount, "queued" to (queued?.size ?: 0), "queueDropped" to pendingDropped, "gapS" to restartGapS),
        )
    }

    /** `ActiveRide` (PHASE2_PLAN §1.2). */
    fun activeRideJson(): JsonObject = J.obj(
        "rideId" to rideId,
        "state" to state.name,
        "startedAtUtcMs" to journal.startedAtUtcMs,
        "segmentCount" to journal.segments.size,
        "serviceRestarts" to journal.serviceRestarts,
        "options" to options.toJson(),
        "lastLive" to lastLiveJson?.let { J.parseObject(it) },
    )

    // ------------------------------------------------------------------------------------------------ internals

    private fun openSegment(nowNs: Long, utcMs: Long) {
        val index = (journal.segments.maxOfOrNull { it.index } ?: -1) + 1
        val header = RbrHeader(
            rideId = rideId,
            segmentIndex = index,
            createdAtUtcMs = utcMs,
            t0BootNs = nowNs,
            bootToUtcOffsetNs = journal.bootToUtcOffsetNs,
            timezone = journal.timezone,
            device = rbrDevice,
            app = RbrApp(journal.device.appVersion, journal.device.engineVersion, journal.device.coreVersion),
            sensors = sensors,
            placementAtStart = options.declaredPlacement?.name ?: Placement.UNKNOWN.name,
            featureFlags = options.featureFlags.toMap(),
        )
        recorder = SegmentRecorder(store.segmentFile(rideId, index), header, io)
        journal = journal.withSegment(SegmentInfo(index, nowNs, utcMs))
    }

    private fun closeSegment(reason: String, isLast: Boolean) {
        val r = recorder ?: return
        val end = r.close(host.utcMs(), reason, isLast)
        lastEndTNs = end.lastTNs
        journal = journal.closeSegment(r.index, reason)
        recorder = null
    }

    private fun setState(next: EngineState, reason: StateReason?) {
        val previous = state
        state = next
        if (previous != next) host.emitState(RideStateEvent(rideId, next, previous, reason, host.utcMs()))
    }

    private fun round2(x: Double) = Math.round(x * 100) / 100.0

    companion object {
        private const val HEARTBEAT_NS = 5_000_000_000L

        /** Samples held while recovery replays (≈ 120 s of 200 Hz accel + gyro + extras, PHASE2_PLAN §1.6). */
        const val MAX_PENDING = 60_000

        /** Starts a new ride: journal, segment 0, a fresh processor. The service calls it after `startForeground`. */
        fun start(
            rideId: String,
            options: StartRideOptions,
            nowNs: Long,
            utcMs: Long,
            bootCount: Int,
            timezone: String,
            device: DeviceInfo,
            rbrDevice: RbrDevice,
            sensors: List<RbrSensor>,
            accelMaxRangeMps2: Double?,
            gnssSpeedLagPriorS: Double?,
            startSnapshot: JsonObject,
            store: RideStore,
            io: IoWriter,
            host: SessionHost,
            policy: SegmentPolicy = SegmentPolicy(),
        ): RideSession {
            val journal = RideJournal(
                rideId = rideId,
                state = JournalState.RECORDING,
                options = options,
                startedAtUtcMs = utcMs,
                startElapsedNs = nowNs,
                bootToUtcOffsetNs = utcMs * 1_000_000L - nowNs,
                timezone = timezone,
                device = device,
                bootCount = bootCount,
                accelMaxRangeMps2 = accelMaxRangeMps2,
                gnssSpeedLagPriorS = gnssSpeedLagPriorS,
                startSnapshot = startSnapshot,
            )
            val s = RideSession(journal, store, io, host, rbrDevice, sensors, policy)
            s.openSegment(nowNs, utcMs)
            s.processor = RideProcessor(s.journal.rideConfig())
            s.health.arm(nowNs)
            store.writeJournal(s.journal)
            s.setState(EngineState.RECORDING, StateReason.USER)
            host.log(rideId, "ride_started", mapOf("selfTest" to options.selfTest, "bootCount" to bootCount))
            return s
        }

        /**
         * Continues a ride whose process died (PHASE2_PLAN §1.6): opens the next segment, writes `service_restarted` at
         * [nowNs] and drops anything older. Samples recorded from now on are written at once and queued for core until
         * [completeRecovery] hands over the processor replayed from the segments before [recoveryBeforeIndex].
         */
        fun beginRecovery(
            journal: RideJournal,
            restartPath: String,
            nowNs: Long,
            utcMs: Long,
            rbrDevice: RbrDevice,
            sensors: List<RbrSensor>,
            store: RideStore,
            io: IoWriter,
            host: SessionHost,
            policy: SegmentPolicy = SegmentPolicy(),
        ): RideSession {
            require(journal.isOpen) { "ride ${journal.rideId} is not unfinished" }
            val s = RideSession(
                journal.copy(serviceRestarts = journal.serviceRestarts + 1, interruptedReason = null),
                store, io, host, rbrDevice, sensors, policy,
            )
            s.resumeAfterRecovery = if (journal.state == JournalState.PAUSED) EngineState.PAUSED else EngineState.RECORDING
            s.restartPath = restartPath
            s.restartGapS = (nowNs - journal.lastAliveElapsedNs).coerceAtLeast(0) / 1e9
            s.recoveryBeforeIndex = (journal.segments.maxOfOrNull { it.index } ?: -1) + 1
            s.restartFloorNs = nowNs
            s.health.arm(nowNs)
            s.pending = ArrayDeque()
            s.state = EngineState.RECOVERING
            s.openSegment(nowNs, utcMs)
            s.restartTq = s.recorder!!.let {
                it.writer.addEvent(nowNs, "service_restarted", mapOf("path" to JsonPrimitive(restartPath), "gapS" to JsonPrimitive(s.restartGapS)))
                it.quantize(nowNs)
            }
            store.writeJournal(s.journal)
            host.emitState(RideStateEvent(journal.rideId, EngineState.RECOVERING, EngineState.IDLE, StateReason.RECOVERED, utcMs))
            host.log(journal.rideId, "recovery_started", mapOf("path" to restartPath, "gapS" to s.restartGapS, "segment" to s.recoveryBeforeIndex))
            return s
        }
    }
}
