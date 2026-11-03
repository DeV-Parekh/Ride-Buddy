package app.ridebuddy.engine.sensors

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener2
import android.hardware.SensorManager
import android.location.GnssStatus
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.location.LocationRequest
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.SystemClock
import app.ridebuddy.core.rbr.RbrFormat
import app.ridebuddy.core.rbr.RbrSensor
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.AttitudeSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.SensorAccuracy
import app.ridebuddy.core.sensor.SensorAccuracyEvent
import app.ridebuddy.core.sensor.SensorKind
import java.util.concurrent.Executor

/**
 * The sensor and GNSS registrations of a recording (PHASE2_PLAN D2/D3, research §3–§4). Everything is delivered on the
 * `rb-engine` thread ([handler]) to [sink]. Register only after `startForeground` succeeded (Android 9+ delivers no
 * background IMU events otherwise).
 */
class SensorHub(private val context: Context, private val handler: Handler, private val sink: Sink) {
    interface Sink {
        fun onAccel(s: AccelSample)
        fun onGyro(s: GyroSample)
        fun onGnss(f: GnssFix)
        fun onBaro(s: BaroSample)
        fun onAttitude(s: AttitudeSample)
        fun onAccuracy(e: SensorAccuracyEvent)

        /** A `gnss_status` debug event (every 10 s while satellites are reported). */
        fun onGnssStatus(fields: Map<String, Any?>)
        fun onProviderEnabled(enabled: Boolean)
        fun log(event: String, fields: Map<String, Any?> = emptyMap())
    }

    private val sm: SensorManager? = context.getSystemService(SensorManager::class.java)
    private val lm: LocationManager? = context.getSystemService(LocationManager::class.java)
    private val accel: Sensor? = sm?.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
    private val gyro: Sensor? = sm?.getDefaultSensor(Sensor.TYPE_GYROSCOPE)
    private val rotation: Sensor? = sm?.getDefaultSensor(Sensor.TYPE_GAME_ROTATION_VECTOR)
    private val baro: Sensor? = sm?.getDefaultSensor(Sensor.TYPE_PRESSURE)
    private val executor = Executor { r -> handler.post(r) }

    private var registered = false
    private var lastSatellitesUsed: Int? = null
    private var lastStatusEventNs = Long.MIN_VALUE
    private var timebaseChecked = false

    /** False when the phone lacks an accelerometer or gyroscope (`SENSOR_UNAVAILABLE`); GNSS-less rides are allowed. */
    val hasImu: Boolean get() = accel != null && gyro != null

    val accelMaxRangeMps2: Double? get() = accel?.maximumRange?.toDouble()?.takeIf { it > 0 }

    /** Sensor metadata for the `.rbr` header. */
    fun headerSensors(): List<RbrSensor> = listOfNotNull(
        accel?.let { meta(RbrFormat.STREAM_ACCEL, it, 200.0) },
        gyro?.let { meta(RbrFormat.STREAM_GYRO, it, 200.0) },
        rotation?.let { meta(RbrFormat.STREAM_ATTITUDE, it, 50.0) },
        baro?.let { meta(RbrFormat.STREAM_BARO, it, 10.0) },
    )

    private fun meta(stream: Int, s: Sensor, hz: Double) = RbrSensor(
        streamId = stream, androidType = s.type, name = s.name, vendor = s.vendor, version = s.version,
        resolution = s.resolution.toDouble(), maxRange = s.maximumRange.toDouble(), minDelayUs = s.minDelay,
        requestedRateHz = hz, fifoMaxEventCount = s.fifoMaxEventCount,
    )

    private val imuListener = object : SensorEventListener2 {
        override fun onSensorChanged(e: SensorEvent) {
            val t = e.timestamp
            if (!timebaseChecked) {
                timebaseChecked = true
                val now = SystemClock.elapsedRealtimeNanos()
                if (t > now + 50_000_000L || t < now - 2_200_000_000L) {
                    sink.log("sensor_timebase_suspect", mapOf("sensorT" to t, "elapsedNow" to now))
                }
            }
            val v = e.values
            when (e.sensor.type) {
                Sensor.TYPE_ACCELEROMETER -> sink.onAccel(AccelSample(t, v[0].toDouble(), v[1].toDouble(), v[2].toDouble()))
                Sensor.TYPE_GYROSCOPE -> sink.onGyro(GyroSample(t, v[0].toDouble(), v[1].toDouble(), v[2].toDouble()))
                Sensor.TYPE_GAME_ROTATION_VECTOR -> {
                    val qw = if (v.size > 3) v[3].toDouble() else Math.sqrt(maxOf(0.0, 1.0 - v[0] * v[0] - v[1] * v[1] - v[2] * v[2].toDouble()))
                    sink.onAttitude(AttitudeSample(t, qw, v[0].toDouble(), v[1].toDouble(), v[2].toDouble()))
                }
                Sensor.TYPE_PRESSURE -> sink.onBaro(BaroSample(t, v[0] * 100.0)) // hPa → Pa
            }
        }

        override fun onAccuracyChanged(sensor: Sensor, accuracy: Int) {
            val kind = when (sensor.type) {
                Sensor.TYPE_ACCELEROMETER -> SensorKind.ACCEL
                Sensor.TYPE_GYROSCOPE -> SensorKind.GYRO
                Sensor.TYPE_PRESSURE -> SensorKind.BARO
                Sensor.TYPE_GAME_ROTATION_VECTOR -> SensorKind.ATTITUDE
                else -> return
            }
            val acc = when (accuracy) {
                SensorManager.SENSOR_STATUS_ACCURACY_HIGH -> SensorAccuracy.HIGH
                SensorManager.SENSOR_STATUS_ACCURACY_MEDIUM -> SensorAccuracy.MEDIUM
                SensorManager.SENSOR_STATUS_ACCURACY_LOW -> SensorAccuracy.LOW
                else -> SensorAccuracy.UNRELIABLE
            }
            sink.onAccuracy(SensorAccuracyEvent(SystemClock.elapsedRealtimeNanos(), kind, acc))
        }

        override fun onFlushCompleted(sensor: Sensor) {
            pendingFlushes--
            if (pendingFlushes <= 0) finishFlush()
        }
    }

    private val locationListener = object : LocationListener {
        override fun onLocationChanged(location: Location) {
            sink.onGnss(toFix(location))
        }

        override fun onProviderEnabled(provider: String) = sink.onProviderEnabled(true)
        override fun onProviderDisabled(provider: String) = sink.onProviderEnabled(false)

        // Abstract until API 29 (Android 10, the minSdk): without it the framework throws AbstractMethodError there.
        @Suppress("OVERRIDE_DEPRECATION")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
    }

    private val gnssCallback = object : GnssStatus.Callback() {
        override fun onSatelliteStatusChanged(status: GnssStatus) {
            var used = 0
            var l5 = false
            var irnss = false
            val usedBy = HashMap<String, Int>()
            val cn0 = ArrayList<Float>()
            for (i in 0 until status.satelliteCount) {
                if (!status.usedInFix(i)) continue
                used++
                val c = constellation(status.getConstellationType(i))
                usedBy[c] = (usedBy[c] ?: 0) + 1
                cn0.add(status.getCn0DbHz(i))
                if (status.hasCarrierFrequencyHz(i) && Math.abs(status.getCarrierFrequencyHz(i) - 1_176_450_000f) < 1_000_000f) l5 = true
                if (status.getConstellationType(i) == GnssStatus.CONSTELLATION_IRNSS) irnss = true
            }
            lastSatellitesUsed = used
            val now = SystemClock.elapsedRealtimeNanos()
            if (lastStatusEventNs != Long.MIN_VALUE && now - lastStatusEventNs < 10_000_000_000L) return
            lastStatusEventNs = now
            val top4 = cn0.sortedDescending().take(4)
            sink.onGnssStatus(
                mapOf(
                    "used" to used,
                    "visible" to status.satelliteCount,
                    "usedBy" to usedBy,
                    "cn0Top4" to if (top4.isEmpty()) null else Math.round(top4.average() * 10) / 10.0,
                    "usedL5" to l5,
                    "irnssUsed" to irnss,
                ),
            )
        }
    }

    private fun constellation(t: Int): String = when (t) {
        GnssStatus.CONSTELLATION_GPS -> "gps"
        GnssStatus.CONSTELLATION_GLONASS -> "glonass"
        GnssStatus.CONSTELLATION_BEIDOU -> "beidou"
        GnssStatus.CONSTELLATION_GALILEO -> "galileo"
        GnssStatus.CONSTELLATION_QZSS -> "qzss"
        GnssStatus.CONSTELLATION_IRNSS -> "irnss"
        GnssStatus.CONSTELLATION_SBAS -> "sbas"
        else -> "other"
    }

    /** `Location` (GPS_PROVIDER) → core fix; missing accuracies stay null, never 0 (research pitfall 9). */
    fun toFix(l: Location): GnssFix {
        val sats = l.extras?.takeIf { it.containsKey("satellites") }?.getInt("satellites") ?: lastSatellitesUsed
        val msl = if (Build.VERSION.SDK_INT >= 34 && l.hasMslAltitude()) l.mslAltitudeMeters else null
        val mock = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) l.isMock else @Suppress("DEPRECATION") l.isFromMockProvider
        return GnssFix(
            tNs = l.elapsedRealtimeNanos,
            utcMs = l.time,
            lat = l.latitude,
            lon = l.longitude,
            altEllM = if (l.hasAltitude()) l.altitude else null,
            altMslM = msl,
            hAccM = if (l.hasAccuracy()) l.accuracy.toDouble() else null,
            vAccM = if (l.hasVerticalAccuracy()) l.verticalAccuracyMeters.toDouble() else null,
            speedMps = if (l.hasSpeed()) l.speed.toDouble() else null,
            speedAccMps = if (l.hasSpeedAccuracy()) l.speedAccuracyMetersPerSecond.toDouble() else null,
            courseRad = if (l.hasBearing()) Math.toRadians(l.bearing.toDouble()) else null,
            courseAccRad = if (l.hasBearingAccuracy()) Math.toRadians(l.bearingAccuracyDegrees.toDouble()) else null,
            satellitesUsed = sats,
            isMock = mock,
        )
    }

    /**
     * Registers GNSS (1 Hz, GPS_PROVIDER), accel + gyro (200 Hz, 200 ms batching), game rotation (50 Hz) and the
     * barometer (10 Hz) if present. Returns false when location could not be registered (permission/provider).
     */
    fun start(): Boolean {
        if (registered) return true
        registered = true
        val s = sm
        // registerListener returns false when the OS refuses a sensor: logged per sensor (a never-delivering stream is
        // also reported as an imu_gap by SensorHealth once armed).
        fun reg(sensor: Sensor?, periodUs: Int, latencyUs: Int): Boolean? =
            if (s == null || sensor == null) null else s.registerListener(imuListener, sensor, periodUs, latencyUs, handler)
        val accelOk = reg(accel, 5_000, 200_000)
        val gyroOk = reg(gyro, 5_000, 200_000)
        val rotationOk = reg(rotation, 20_000, 200_000)
        val baroOk = reg(baro, 100_000, 500_000)
        val gnssOk = try {
            val m = lm ?: throw IllegalStateException("no LocationManager")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val req = LocationRequest.Builder(1_000L)
                    .setQuality(LocationRequest.QUALITY_HIGH_ACCURACY)
                    .setMinUpdateIntervalMillis(1_000L)
                    .setMinUpdateDistanceMeters(0f)
                    .setMaxUpdateDelayMillis(0L)
                    .build()
                m.requestLocationUpdates(LocationManager.GPS_PROVIDER, req, executor, locationListener)
            } else {
                m.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1_000L, 0f, locationListener, handler.looper)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                m.registerGnssStatusCallback(executor, gnssCallback)
            } else {
                m.registerGnssStatusCallback(gnssCallback, handler)
            }
            true
        } catch (e: SecurityException) {
            sink.log("gnss_register_failed", mapOf("error" to e.javaClass.simpleName))
            false
        } catch (e: IllegalArgumentException) {
            sink.log("gnss_register_failed", mapOf("error" to e.javaClass.simpleName))
            false
        } catch (e: IllegalStateException) {
            sink.log("gnss_register_failed", mapOf("error" to e.javaClass.simpleName))
            false
        }
        sink.log(
            "sensors_registered",
            mapOf(
                "accel" to accelOk, "gyro" to gyroOk, "gameRotation" to rotationOk, "baro" to baroOk, "gnss" to gnssOk,
                "accelFifoMax" to accel?.fifoMaxEventCount, "gyroFifoMax" to gyro?.fifoMaxEventCount,
                "accelWakeUp" to accel?.isWakeUpSensor, "accelMinDelayUs" to accel?.minDelay,
            ),
        )
        return gnssOk
    }

    private var pendingFlushes = 0
    private var flushDone: (() -> Unit)? = null

    /**
     * Flushes the sensor FIFOs (so the last ≤ 200 ms of batched samples are delivered), then unregisters everything and
     * calls [then] on the engine thread. Gives up waiting after [timeoutMs].
     */
    fun stop(timeoutMs: Long = 500, then: () -> Unit) {
        if (!registered) {
            then()
            return
        }
        flushDone = then
        val s = sm
        pendingFlushes = 0
        // One flush call covers every sensor of the listener; onFlushCompleted then arrives once per sensor.
        if (s != null && s.flush(imuListener)) pendingFlushes = listOfNotNull(accel, gyro, rotation, baro).size
        if (pendingFlushes == 0) finishFlush() else handler.postDelayed({ finishFlush() }, timeoutMs)
    }

    private fun finishFlush() {
        val done = flushDone ?: return
        flushDone = null
        unregister()
        done()
    }

    /** Unregisters at once (service teardown). */
    fun unregister() {
        if (!registered) return
        registered = false
        sm?.unregisterListener(imuListener)
        try {
            lm?.removeUpdates(locationListener)
            lm?.unregisterGnssStatusCallback(gnssCallback)
        } catch (e: SecurityException) {
            // permission revoked meanwhile; nothing registered anymore
        }
    }
}
