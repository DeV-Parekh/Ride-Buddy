package app.ridebuddy.engine.power

import android.Manifest
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorManager
import android.location.LocationManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import app.ridebuddy.core.CORE_VERSION
import app.ridebuddy.core.model.DeviceInfo
import app.ridebuddy.core.rbr.RbrDevice
import app.ridebuddy.engine.logic.ENGINE_VERSION
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.logic.StorageBudget
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.RomDetector
import app.ridebuddy.engine.logic.RomInfo
import kotlinx.serialization.json.JsonObject
import java.util.concurrent.TimeUnit

/** Device facts for capabilities, ride headers and the battery guide (framework APIs only, research R6). */
object DeviceProbe {
    @Volatile
    private var romCache: RomInfo? = null

    /** ROM family from `Build` + `getprop` (research §2.3); cached per process. */
    fun rom(): RomInfo = romCache ?: RomDetector.detect(Build.MANUFACTURER.orEmpty(), Build.BRAND.orEmpty(), readProps()).also { romCache = it }

    private fun readProps(): Map<String, String> {
        val out = HashMap<String, String>()
        for (name in RomDetector.PROPERTIES) {
            try {
                val p = ProcessBuilder("getprop", name).redirectErrorStream(true).start()
                val v = p.inputStream.bufferedReader().use { it.readText() }.trim()
                p.waitFor(500, TimeUnit.MILLISECONDS)
                if (v.isNotEmpty()) out[name] = v
            } catch (e: Exception) {
                // not available: treated as a miss
            }
        }
        return out
    }

    fun appVersion(context: Context): String = try {
        context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "unknown"
    } catch (e: PackageManager.NameNotFoundException) {
        "unknown"
    }

    fun deviceInfo(context: Context): DeviceInfo = DeviceInfo(
        manufacturer = Build.MANUFACTURER.orEmpty(),
        model = Build.MODEL.orEmpty(),
        osName = "android",
        osVersion = Build.VERSION.RELEASE.orEmpty(),
        appVersion = appVersion(context),
        engineVersion = ENGINE_VERSION,
        coreVersion = CORE_VERSION,
    )

    fun rbrDevice(): RbrDevice = RbrDevice(Build.MANUFACTURER.orEmpty(), Build.MODEL.orEmpty(), "android", Build.VERSION.RELEASE.orEmpty(), Build.VERSION.SDK_INT)

    /** `Settings.Global.BOOT_COUNT` (−1 when unreadable): a different value means the phone rebooted. */
    fun bootCount(context: Context): Int = Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1)

    private fun sensorJson(s: Sensor?): JsonObject? = s?.let {
        J.obj(
            "name" to it.name.orEmpty(),
            "vendor" to it.vendor.orEmpty(),
            "maxRateHz" to (if (it.minDelay > 0) 1_000_000.0 / it.minDelay else 0.0),
            "fifoMaxEventCount" to it.fifoMaxEventCount,
            "maxRange" to it.maximumRange.toDouble(),
            "resolution" to it.resolution.toDouble(),
        )
    }

    /** `Capabilities` (PHASE2_PLAN §1.2). */
    fun capabilities(context: Context): JsonObject {
        val sm = context.getSystemService(SensorManager::class.java)
        val lm = context.getSystemService(LocationManager::class.java)
        val pm = context.packageManager
        val gnssModel = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) lm?.gnssHardwareModelName else null
        val gnssYear = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) lm?.gnssYearOfHardware?.takeIf { it > 0 } else null
        return J.obj(
            "platform" to "android",
            "sdkInt" to Build.VERSION.SDK_INT,
            "manufacturer" to Build.MANUFACTURER.orEmpty(),
            "model" to Build.MODEL.orEmpty(),
            "osVersion" to Build.VERSION.RELEASE.orEmpty(),
            "rom" to rom().toJson(),
            "sensors" to J.obj(
                "accel" to sensorJson(sm?.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)),
                "gyro" to sensorJson(sm?.getDefaultSensor(Sensor.TYPE_GYROSCOPE)),
                "baro" to sensorJson(sm?.getDefaultSensor(Sensor.TYPE_PRESSURE)),
                "gameRotation" to sensorJson(sm?.getDefaultSensor(Sensor.TYPE_GAME_ROTATION_VECTOR)),
                "mag" to sensorJson(sm?.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD)),
            ),
            "gnss" to J.obj(
                "present" to pm.hasSystemFeature(PackageManager.FEATURE_LOCATION_GPS),
                "hardwareModel" to gnssModel,
                "yearOfHardware" to gnssYear,
            ),
            "ble" to J.obj("present" to pm.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)),
            "engineVersion" to ENGINE_VERSION,
            "coreVersion" to CORE_VERSION,
        )
    }

    /** `PowerStatus` (PHASE2_PLAN §1.2). */
    fun powerStatus(context: Context): JsonObject {
        val pm = context.getSystemService(PowerManager::class.java)
        val am = context.getSystemService(ActivityManager::class.java)
        val battery = batteryState(context)
        return J.obj(
            "ignoringBatteryOptimizations" to (pm?.isIgnoringBatteryOptimizations(context.packageName) ?: false),
            "backgroundRestricted" to (am?.isBackgroundRestricted ?: false),
            "powerSaveMode" to (pm?.isPowerSaveMode ?: false),
            "batteryPct" to battery.first,
            "charging" to battery.second,
            "rom" to rom().toJson(),
        )
    }

    /** Battery percent (null when unknown) and whether it is charging, from the sticky battery broadcast. */
    fun batteryState(context: Context): Pair<Int?, Boolean> {
        val i: Intent? = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = i?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = i?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
        val status = i?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val pct = if (level >= 0 && scale > 0) Math.round(level * 100f / scale) else null
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        return pct to charging
    }

    fun hasFineLocation(context: Context): Boolean =
        context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun locationEnabled(context: Context): Boolean {
        val lm = context.getSystemService(LocationManager::class.java) ?: return false
        return lm.isLocationEnabled && lm.isProviderEnabled(LocationManager.GPS_PROVIDER)
    }

    /** Free bytes on the storage holding the ride folders (`Long.MAX_VALUE` when unknown). */
    fun freeBytes(context: Context): Long = try {
        android.os.StatFs(context.filesDir.path).availableBytes
    } catch (e: IllegalArgumentException) {
        Long.MAX_VALUE
    }

    /**
     * Why a ride cannot start right now, or null. The UI module runs it **before** `startForegroundService` (audit-engine
     * E5): a service started that way that stops again without calling `startForeground` is crashed by the system
     * ("did not then call Service.startForeground()"). The service runs it again as a backstop.
     */
    fun preflight(context: Context): EngineException? {
        if (!hasFineLocation(context)) {
            return EngineException(ErrorCode.PERMISSION_DENIED, "precise location is not granted", mapOf("permission" to "location"))
        }
        if (!locationEnabled(context)) return EngineException(ErrorCode.LOCATION_DISABLED, "location (GPS) is switched off")
        val sm = context.getSystemService(SensorManager::class.java)
        if (sm?.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) == null || sm.getDefaultSensor(Sensor.TYPE_GYROSCOPE) == null) {
            return EngineException(ErrorCode.SENSOR_UNAVAILABLE, "this phone has no accelerometer or gyroscope")
        }
        if (freeBytes(context) < StorageBudget.CRITICAL_FREE_BYTES) return EngineException(ErrorCode.STORAGE_LOW, "less than 100 MB free")
        return null
    }

    /** Permission + power snapshot stored in the journal at ride start (for the debug bundle). */
    fun startSnapshot(context: Context): JsonObject {
        val standby = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            context.getSystemService(android.app.usage.UsageStatsManager::class.java)?.appStandbyBucket
        } else {
            null
        }
        return J.obj(
            "power" to powerStatus(context),
            "fineLocation" to hasFineLocation(context),
            "backgroundLocation" to (
                context.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED
                ),
            "notifications" to (
                Build.VERSION.SDK_INT < 33 ||
                    context.checkSelfPermission("android.permission.POST_NOTIFICATIONS") == PackageManager.PERMISSION_GRANTED
                ),
            "locationEnabled" to locationEnabled(context),
            "standbyBucket" to standby,
            "sdkInt" to Build.VERSION.SDK_INT,
        )
    }
}
