package app.ridebuddy.core

import app.ridebuddy.core.analysis.RideAnalyzer
import app.ridebuddy.core.analysis.TickFlags
import app.ridebuddy.core.estimation.GnssSanitizer
import app.ridebuddy.core.estimation.LeanModel
import app.ridebuddy.core.estimation.RidePipeline
import app.ridebuddy.core.estimation.StreamMerger
import app.ridebuddy.core.events.CrashDetector
import app.ridebuddy.core.model.AltRef
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.ConfidenceRules
import app.ridebuddy.core.model.GnssInfo
import app.ridebuddy.core.model.GnssStatus
import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.model.LiveBraking
import app.ridebuddy.core.model.LiveDataQuality
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.core.model.MeasuredValue
import app.ridebuddy.core.model.MotionState
import app.ridebuddy.core.model.ObdLive
import app.ridebuddy.core.model.Placement
import app.ridebuddy.core.model.Position
import app.ridebuddy.core.model.RecordingState
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.AttitudeSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.MagSample
import app.ridebuddy.core.sensor.ObdSample
import app.ridebuddy.core.sensor.ObdSignal
import app.ridebuddy.core.sensor.SampleStatus
import app.ridebuddy.core.sensor.SensorAccuracyEvent
import app.ridebuddy.core.sensor.SensorKind
import kotlin.math.roundToLong

/**
 * Streaming ride processor — the engine-facing entry point (CONTRACTS §2).
 *
 * Feed every sample as it arrives; streams may be mutually out of order (GNSS up to 2 s late), and within a stream
 * out-of-order or duplicate samples are tolerated. Samples are reordered by a watermark merger and processed in
 * strict time order by the committed pipeline; [liveMetrics] adds a cheap prediction over the not-yet-committed
 * IMU samples so the live values are as current as the newest sensor sample. [finish] runs the post-ride analysis.
 *
 * Not thread-safe: call from one thread (the engine's sensor thread).
 */
class RideProcessor(val config: RideConfig) {
    private val pipeline = RidePipeline(config)

    /** The committed pipeline (internal test and diagnostic seam). */
    internal val pipelineForTest: RidePipeline get() = pipeline
    private val merger = StreamMerger<Any>(
        maxLatenessNs = mapOf(
            SensorKind.GNSS to (config.gnssMaxLatenessS * 1e9).roundToLong(),
            SensorKind.ACCEL to IMU_LATENESS_NS,
            SensorKind.GYRO to IMU_LATENESS_NS,
            SensorKind.BARO to 500_000_000L,
            SensorKind.OBD to 1_000_000_000L,
        ),
        timeOf = ::timeOf,
    )
    private var result: RideResult? = null

    init {
        merger.expect(SensorKind.GNSS)
    }

    /** Post-ride per-tick series of the last [finish] (test and diagnostic seam). */
    internal var analysisSeries: app.ridebuddy.core.analysis.AnalysisSeries? = null
        private set
    /** Wall time (ns) of each v1.9 optional analysis in the last [finish] (diagnostics/tests). */
    internal var featureTimingsNs: Map<AnalysisNote, Long> = emptyMap()
        private set
    /** The elevation profile of the last [finish] (test seam). */
    internal var lastProfileForTest: app.ridebuddy.core.estimation.ElevationProfile? = null
        private set
    /** Test seam: the named optional analysis throws during [finish] (isolation test). */
    internal var failAnalysisForTest: AnalysisNote? = null
    private var paused = false
    private var serviceRestarts = 0
    private var invalidFixes = 0L
    private var sosSent = false

    // Each returns what happened to the sample; the engine logs LATE and IMPLAUSIBLE_TIME drops to the .rbr file
    // (RbrWriter.addRejection) so that a replay drops the same samples.
    fun onAccel(s: AccelSample): SampleStatus = ingest(SensorKind.ACCEL, s)
    fun onGyro(s: GyroSample): SampleStatus = ingest(SensorKind.GYRO, s)
    fun onGnss(f: GnssFix): SampleStatus {
        val clean = GnssSanitizer.sanitize(f)
        if (clean == null) {
            if (result == null) invalidFixes++
            return SampleStatus.INVALID
        }
        return ingest(SensorKind.GNSS, clean)
    }
    fun onBaro(s: BaroSample): SampleStatus = ingest(SensorKind.BARO, s)
    fun onObd(s: ObdSample): SampleStatus = ingest(SensorKind.OBD, s)

    /**
     * Diagnostic trouble codes read from the bike (OBD mode 03, e.g. "P0123"), reported in `RideSummary.obd.dtcsSeen`.
     * Codes that are not of the SAE J2012 form [PCBU][0-3][0-9A-F]{3} are ignored.
     */
    fun onDtcs(codes: List<String>) {
        if (result != null) return
        codes.map { it.trim().uppercase() }.filter { DTC_FORMAT.matches(it) }.forEach { pipeline.dtcsSeen.add(it) }
    }

    /** The engine sent an SOS for this ride (after a crash alert or a manual SOS): `RideSummary.events.sosSent`. */
    fun noteSosSent() {
        if (result == null) sosSent = true
    }

    /**
     * Replay only: a sample the device dropped as [SampleStatus.LATE] or [SampleStatus.IMPLAUSIBLE_TIME] (logged in the
     * `.rbr` file) is counted the same way instead of being processed.
     */
    internal fun replayDroppedSample(status: SampleStatus) {
        if (result == null) merger.count(status)
    }

    /**
     * Magnetometer: accepted for API completeness and recorded by the engine, but not used by core — heading is not
     * needed and a magnetometer next to a motorcycle engine is unreliable (research §9).
     */
    @Suppress("UNUSED_PARAMETER")
    fun onMag(s: MagSample) = Unit

    /**
     * OS game rotation vector: accepted for API completeness and recorded by the engine, but not used — it is an OEM
     * black box without centripetal compensation, so its roll is wrong in every corner (research §9).
     */
    @Suppress("UNUSED_PARAMETER")
    fun onAttitude(s: AttitudeSample) = Unit

    /**
     * OS sensor-accuracy change. An accelerometer or gyroscope reported as UNRELIABLE caps every IMU-derived metric
     * at LOW until it reports a better accuracy (flag [app.ridebuddy.core.analysis.TickFlags.IMU_UNRELIABLE]).
     * Other sensors' accuracy does not affect core. Like pause/resume, the change is ordered with the samples by time.
     */
    fun onAccuracy(e: SensorAccuracyEvent) {
        if (result != null) return
        if (e.sensor != SensorKind.ACCEL && e.sensor != SensorKind.GYRO) return
        controls.add(Control(e.tNs, ControlKind.ACCURACY, e))
        drainAvailable()
    }

    /**
     * User pause at [tNs]: samples after it (until [resume]) are ignored and the paused time is excluded from elapsed
     * time. The pause is ordered with the samples by time — it takes effect once every stream has passed [tNs] — so
     * a GNSS fix taken before the pause but delivered late still counts (and a replay of the file gives the same
     * result as the device).
     */
    fun pause(tNs: Long) {
        if (result != null || paused) return
        paused = true
        controls.add(Control(tNs, ControlKind.PAUSE))
        drainAvailable()
    }

    fun resume(tNs: Long) {
        if (result != null || !paused) return
        paused = false
        merger.noteResume(tNs)
        controls.add(Control(tNs, ControlKind.RESUME))
        drainAvailable()
    }

    private enum class ControlKind { PAUSE, RESUME, ACCURACY }

    private class Control(val tNs: Long, val kind: ControlKind, val accuracy: SensorAccuracyEvent? = null)

    /** Controls in arrival order; each is applied once every stream has passed its time (see [drainAvailable]). */
    private val controls = ArrayList<Control>()

    /**
     * Release merged samples up to [upToNs], applying controls at their place in time. Controls are applied in time
     * order (stable for equal times); a control older than samples already released is applied immediately.
     */
    private fun drainAvailable(upToNs: Long = merger.watermarkNs(), filter: (Any) -> Boolean = { true }) {
        while (true) {
            val i = controls.indices.minByOrNull { controls[it].tNs }
            val c = i?.let { controls[it] }
            if (c == null || c.tNs > upToNs) {
                merger.drain(upToNs) { k, s -> if (filter(s)) dispatch(k, s) }
                return
            }
            merger.drain(c.tNs) { k, s -> if (filter(s)) dispatch(k, s) }
            controls.removeAt(i)
            when (c.kind) {
                ControlKind.PAUSE -> pipeline.pause(c.tNs)
                ControlKind.RESUME -> pipeline.resume(c.tNs)
                ControlKind.ACCURACY -> c.accuracy?.let { pipeline.onImuAccuracy(it.sensor, it.accuracy) }
            }
        }
    }

    /** The engine restarted its service (a gap in the recording); reported in data quality. */
    fun noteServiceRestart() {
        serviceRestarts++
    }

    /**
     * The engine restarted its service and resumes recording at [tNs] after a gap (crash recovery): counted like
     * [noteServiceRestart], and — like a user [resume] — samples from [tNs] on are plausible although the recording
     * jumped ahead, so the first samples after the gap are not dropped as an implausible clock jump. The engine calls
     * it before feeding any sample of the resumed recording, writes a `service_restarted` event at the same [tNs]
     * (a replay applies it there), and never feeds samples older than [tNs] afterwards.
     */
    fun noteServiceRestart(tNs: Long) {
        serviceRestarts++
        if (result == null) merger.noteResume(tNs)
    }

    /** The rider pressed "I'm OK" on the crash countdown. */
    fun cancelCrashAlert() = pipeline.crash.cancel()

    /** Crash detector state for the engine's countdown UI (feature flag `crash_detection`). */
    fun crashStatus(): CrashStatus = CrashStatus(
        state = pipeline.crash.state,
        event = pipeline.crash.event,
        countdownRemainingS = pipeline.crash.countdownRemainingS(pipeline.lastTickEndNs),
    )

    data class CrashStatus(
        val state: CrashDetector.State,
        val event: CrashDetector.CrashEvent?,
        val countdownRemainingS: Double?,
    )

    private fun ingest(kind: SensorKind, sample: Any): SampleStatus {
        if (result != null) return SampleStatus.LATE // the ride is finished: everything is too late
        val status = merger.add(kind, sample)
        drainAvailable()
        return status
    }

    private fun dispatch(kind: SensorKind, s: Any) {
        when (kind) {
            SensorKind.ACCEL -> pipeline.onAccel(s as AccelSample)
            SensorKind.GYRO -> pipeline.onGyro(s as GyroSample)
            SensorKind.GNSS -> pipeline.onGnss(s as GnssFix)
            SensorKind.BARO -> pipeline.onBaro(s as BaroSample)
            SensorKind.OBD -> pipeline.onObd(s as ObdSample)
            else -> Unit
        }
    }

    /** Samples dropped because they arrived too late, were exact duplicates, or (GNSS) had no usable position. */
    fun droppedSamples(): Long = merger.lateDropped + merger.duplicatesDropped + merger.futureDropped + invalidFixes

    /** Latest live snapshot (cheap; the engine polls at 10 Hz). */
    fun liveMetrics(): LiveMetrics {
        val committed = pipeline.signals
        @Suppress("UNCHECKED_CAST")
        val s = if (paused) committed else pipeline.headPredict(
            merger.pending(SensorKind.GYRO) as List<GyroSample>,
            merger.pending(SensorKind.ACCEL) as List<AccelSample>,
        )
        val tNs = maxOf(s.tNs, pipeline.lastTickEndNs)
        val headExtraS = ((s.tNs - committed.tNs) / 1e9).coerceAtLeast(0.0)
        val moving = pipeline.motion.state == MotionState.MOVING
        val movingS = pipeline.motion.movingTimeS + if (moving) headExtraS else 0.0
        val stoppedS = pipeline.motion.stoppedTimeS + if (!moving) headExtraS else 0.0
        val elapsed = movingS + stoppedS

        val gnssFix = pipeline.gnss.lastFix
        val fixAge = pipeline.gnss.fixAgeS(tNs)
        val speedFresh = pipeline.lastSpeedAcceptNs != Long.MIN_VALUE && tNs - pipeline.lastSpeedAcceptNs <= 3_000_000_000L
        val mock = pipeline.mockSeen
        val gnssCap = if (speedFresh) Confidence.HIGH else Confidence.LOW
        val imuCap = pipeline.liveCap().cap(gnssCap)

        val speed = mv(s.speedMps, s.speedSd, ConfidenceRules.speed(s.speedSd).cap(gnssCap), mock)
        val distance = pipeline.distanceMovingM + if (moving && s.speedMps.isFinite()) s.speedMps * headExtraS else 0.0
        val distanceSd = kotlin.math.sqrt(sq(RideAnalyzer.DISTANCE_SCALE_SD * distance) + pipeline.distanceGapVarianceM2())
        val distanceMv = if (gnssFix == null && distance == 0.0) MeasuredValue.UNAVAILABLE else {
            mv(distance, distanceSd, ConfidenceRules.distance(distanceSd, distance), mock)
        }
        fun avg(time: Double) = if (time <= 0 || distanceMv.value == null) MeasuredValue.UNAVAILABLE else {
            val sd = distanceSd / time
            mv(distance / time, sd, ConfidenceRules.speed(sd), mock)
        }

        val placement = pipeline.placement
        val useAttitude = placement == Placement.MOUNTED && s.leanAtt.isFinite()
        val leanValue = if (useAttitude) s.leanAtt else s.leanKin
        val leanSd = if (useAttitude) s.leanAttSd else s.leanKinSd
        var leanCap = imuCap
        if (s.speedMps.isFinite() && s.speedMps < LeanModel.LOW_CONFIDENCE_SPEED_MPS) leanCap = leanCap.cap(Confidence.LOW)
        if (s.flags and TickFlags.BODY_YAW != 0 && !useAttitude) leanCap = leanCap.cap(Confidence.LOW)
        if (useAttitude && config.mountIsHandlebar && s.speedMps < 8.0) leanCap = leanCap.cap(Confidence.MEDIUM)
        if (placement == Placement.BAG) leanCap = leanCap.cap(Confidence.LOW) // audit H6
        val lean = mv(leanValue, leanSd, ConfidenceRules.lean(leanSd).cap(leanCap), mock)
        val liveMethod = if (useAttitude) LeanMethod.ATTITUDE else LeanMethod.KINEMATIC
        val vNow = s.speedMps.takeIf { it.isFinite() } ?: 0.0

        val ex = pipeline.extremes
        val (gain, loss) = pipeline.elevation.liveGainLoss()
        val elevConf = pipeline.elevation.liveConfidence()
        val utcOffset = pipeline.gnss.bootToUtcNs() ?: config.bootToUtcOffsetNs
        return LiveMetrics(
            rideId = config.rideId,
            tNs = tNs,
            utcMs = floorDiv(tNs + utcOffset, 1_000_000L),
            state = if (paused) RecordingState.PAUSED else RecordingState.RECORDING,
            motion = pipeline.motion.state,
            elapsedS = round3(elapsed),
            movingTimeS = round3(movingS),
            stoppedTimeS = round3(stoppedS),
            placement = placement,
            placementConfidence = pipeline.placementDetector.confidence,
            gnss = GnssInfo(
                status = when {
                    gnssFix == null -> GnssStatus.NO_FIX
                    fixAge != null && fixAge > 3.0 -> GnssStatus.STALE
                    else -> GnssStatus.FIX
                },
                hAccM = gnssFix?.hAccM,
                satellitesUsed = gnssFix?.satellitesUsed,
                fixAgeS = fixAge?.let(::round3),
            ),
            position = gnssFix?.let {
                val ref = pipeline.elevation.altRef ?: AltRef.MSL
                Position(it.lat, it.lon, if (ref == AltRef.MSL) it.altMslM else it.altEllM, ref, it.hAccM)
            },
            courseRad = gnssFix?.courseRad,
            speedMps = speed,
            maxSpeedMps = mv(ex.speed.max, ex.speed.sdAtMax, ConfidenceRules.speed(ex.speed.sdAtMax).cap(ex.speed.capAtMax), mock),
            avgSpeedMps = avg(elapsed),
            movingAvgSpeedMps = avg(movingS),
            distanceM = distanceMv,
            elevationGainM = mv(gain, null, elevConf, mock),
            elevationLossM = mv(loss, null, elevConf, mock),
            elevationSource = pipeline.elevation.liveSource(),
            leanRad = lean,
            leanMethod = if (useAttitude) LeanMethod.ATTITUDE else LeanMethod.KINEMATIC,
            maxLeanLeftRad = mv(ex.leanLeft.max, ex.leanLeft.sdAtMax, ConfidenceRules.lean(ex.leanLeft.sdAtMax).cap(ex.leanLeft.capAtMax), mock),
            maxLeanRightRad = mv(ex.leanRight.max, ex.leanRight.sdAtMax, ConfidenceRules.lean(ex.leanRight.sdAtMax).cap(ex.leanRight.capAtMax), mock),
            longAccelMps2 = mv(s.longAccel, s.longAccelSd, ConfidenceRules.acceleration(s.longAccelSd).cap(imuCap), mock),
            latAccelMps2 = mv(s.latAccel, s.latAccelSd, ConfidenceRules.acceleration(s.latAccelSd).cap(imuCap), mock),
            yawRateRadps = s.yawRate.takeIf { it.isFinite() }?.let(::round4),
            longJerkMps3 = committed.jerk.takeIf { it.isFinite() }?.let(::round3),
            maxBrakingMps2 = mv(ex.braking.max, ex.braking.sdAtMax, ConfidenceRules.acceleration(ex.braking.sdAtMax).cap(ex.braking.capAtMax), mock),
            maxAccelMps2 = mv(ex.accel.max, ex.accel.sdAtMax, ConfidenceRules.acceleration(ex.accel.sdAtMax).cap(ex.accel.capAtMax), mock),
            maxLatAccelMps2 = mv(ex.lat.max, ex.lat.sdAtMax, ConfidenceRules.acceleration(ex.lat.sdAtMax).cap(ex.lat.capAtMax), mock),
            corner = pipeline.corners.current,
            cornerCount = pipeline.corners.completedCount,
            braking = LiveBraking(pipeline.braking.active, pipeline.braking.active && pipeline.corners.inCorner),
            crashCandidate = pipeline.crash.crashCandidate,
            dataQuality = LiveDataQuality(
                accelRateHz = round1(pipeline.accelRateHz()),
                gyroRateHz = round1(pipeline.gyroRateHz()),
                baroAvailable = pipeline.elevation.baroAvailable,
                gnssGapS = round1(pipeline.gnss.gapS),
                imuGapS = round3(maxOf(pipeline.accelGapS, pipeline.gyroGapS)),
                mockLocation = mock,
            ),
            obd = obdLive(tNs),
        ).let { m ->
            // v1.8 bike (chassis) lean: measured on a rigid mount, otherwise estimated from effective lean for this bike.
            m.copy(
                bikeLeanRad = LeanModel.bikeLeanMv(m.leanRad, liveMethod, tyreK.first, tyreK.second, vNow),
                bikeLeanMethod = LeanModel.bikeLeanMethod(liveMethod),
                maxBikeLeanLeftRad = LeanModel.bikeLeanMv(m.maxLeanLeftRad, liveMethod, tyreK.first, tyreK.second, MAX_LEAN_SPEED_MPS),
                maxBikeLeanRightRad = LeanModel.bikeLeanMv(m.maxLeanRightRad, liveMethod, tyreK.first, tyreK.second, MAX_LEAN_SPEED_MPS),
            )
        }
    }

    private val tyreK = LeanModel.tyreK(config.bike)

    /**
     * Finalise the ride and run the post-ride analysis. [rawSegmentCount] is the number of `.rbr` segments the engine
     * wrote (`RideSummary.rawSegments.count`). Idempotent: later calls return the same result.
     */
    fun finish(endTNs: Long, rawSegmentCount: Int = 0): RideResult {
        result?.let { return it }
        drainAvailable(Long.MAX_VALUE) { timeOf(it) <= endTNs }
        val end = maxOf(endTNs, pipeline.startNs ?: endTNs)
        pipeline.finish(end)
        val analyzer = RideAnalyzer(
            config, pipeline, end, serviceRestarts, merger.lateDropped, merger.futureDropped,
            rawSegmentCount = rawSegmentCount, sosSent = sosSent,
        )
        analyzer.failForTest = failAnalysisForTest
        val r = analyzer.analyze()
        analysisSeries = analyzer.series
        featureTimingsNs = analyzer.featureTimingsNs
        lastProfileForTest = analyzer.profile
        result = r
        return r
    }

    private fun obdLive(nowNs: Long): ObdLive? {
        val recent = pipeline.obdLatest.filterValues { nowNs - it.first <= 10_000_000_000L }
        if (recent.isEmpty()) return null
        fun v(sig: ObdSignal) = recent[sig]?.second
        return ObdLive(
            connected = true,
            supportedSignals = pipeline.obdLatest.keys.sortedBy { it.id },
            engineRpm = v(ObdSignal.ENGINE_RPM),
            coolantTempC = v(ObdSignal.COOLANT_TEMP),
            intakeAirTempC = v(ObdSignal.INTAKE_AIR_TEMP),
            throttlePct = v(ObdSignal.THROTTLE_POS),
            engineLoadPct = v(ObdSignal.ENGINE_LOAD),
            mapPa = v(ObdSignal.MAP),
            mafKgps = v(ObdSignal.MAF),
            o2Voltage1V = v(ObdSignal.O2_B1S1_VOLTAGE),
            stftPct = v(ObdSignal.STFT_B1),
            ltftPct = v(ObdSignal.LTFT_B1),
            batteryV = v(ObdSignal.CONTROL_MODULE_VOLTAGE),
            vehicleSpeedMps = v(ObdSignal.VEHICLE_SPEED),
            milOn = v(ObdSignal.MIL_ON)?.let { it >= 0.5 },
            dtcCount = v(ObdSignal.DTC_COUNT)?.toInt(),
        )
    }

    private fun mv(value: Double, sd: Double?, confidence: Confidence?, mock: Boolean): MeasuredValue {
        if (!value.isFinite()) return MeasuredValue.UNAVAILABLE
        val c = if (mock && confidence != null) Confidence.LOW else confidence
        return MeasuredValue.of(round4(value), c, sd?.takeIf { it.isFinite() }?.let(::round4))
    }

    private fun timeOf(s: Any): Long = when (s) {
        is AccelSample -> s.tNs
        is GyroSample -> s.tNs
        is GnssFix -> s.tNs
        is BaroSample -> s.tNs
        is ObdSample -> s.tNs
        else -> error("unsupported sample type ${s::class}")
    }

    private fun sq(x: Double) = x * x
    private fun round1(x: Double) = kotlin.math.round(x * 10) / 10
    private fun round3(x: Double) = kotlin.math.round(x * 1000) / 1000
    private fun round4(x: Double) = kotlin.math.round(x * 10000) / 10000

    private fun floorDiv(a: Long, b: Long): Long = if (a >= 0) a / b else -((-a + b - 1) / b)

    companion object {
        /** Maxima are sustained at riding speed: no slow-turn posture term (LeanModel.bikeLeanSd). */
        const val MAX_LEAN_SPEED_MPS = 8.0

        const val IMU_LATENESS_NS = 200_000_000L
        private val DTC_FORMAT = Regex("[PCBU][0-3][0-9A-F]{3}")
    }
}
