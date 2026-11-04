package app.ridebuddy.engine.logic

import app.ridebuddy.core.model.BikeGeometry
import app.ridebuddy.core.model.LeanClass
import app.ridebuddy.core.model.Placement
import kotlinx.serialization.json.JsonObject

/** Version of the recording engine (the Kotlin module); reported in capabilities and `summary.device.engineVersion`. */
const val ENGINE_VERSION = "0.2.0"

/** Engine states (PHASE2_PLAN §1.2, `EngineState`). */
enum class EngineState { IDLE, STARTING, RECORDING, PAUSED, STOPPING, FINALIZING, RECOVERING }

/** Rejection codes (PHASE2_PLAN §1.4); the JS side sees them as `error.code`. */
enum class ErrorCode {
    PERMISSION_DENIED, LOCATION_DISABLED, ALREADY_RECORDING, NOT_RECORDING, NOT_FOUND, FGS_START_NOT_ALLOWED,
    SENSOR_UNAVAILABLE, STORAGE_LOW, INVALID_ARGUMENT, FEATURE_DISABLED, BLUETOOTH_UNAVAILABLE, OBD_NOT_CONNECTED,
    OBD_TIMEOUT, OBD_PROTOCOL_ERROR, EXPORT_FAILED, ENGINE_UNAVAILABLE, UNSUPPORTED_PLATFORM, INTERNAL,
    ;

    companion object {
        fun parse(name: String?): ErrorCode = entries.firstOrNull { it.name == name } ?: INTERNAL
    }
}

/** An engine failure with a contract [code] and structured [details] (sent to JS after `\n@details `). */
class EngineException(val code: ErrorCode, message: String, val details: Map<String, Any?> = emptyMap(), cause: Throwable? = null) :
    Exception(message, cause) {
    /** The message the Expo module rejects with: text, then the details marker the TS wrapper parses. */
    fun wireMessage(): String = if (details.isEmpty()) message.orEmpty() else "${message.orEmpty()}\n@details ${J.obj(details)}"
}

/** Feature flags the engine acts on (CONTRACTS §11); everything else is app-side. */
data class FeatureFlags(val obdBikeHealth: Boolean = false, val crashDetection: Boolean = false) {
    fun toJson(): JsonObject = J.obj("obd_bike_health" to obdBikeHealth, "crash_detection" to crashDetection)

    /** For the `.rbr` header `featureFlags`. */
    fun toMap(): Map<String, Boolean> = mapOf("obd_bike_health" to obdBikeHealth, "crash_detection" to crashDetection)

    companion object {
        fun fromJson(o: JsonObject?): FeatureFlags =
            FeatureFlags(obdBikeHealth = o?.bool("obd_bike_health") ?: false, crashDetection = o?.bool("crash_detection") ?: false)
    }
}

/** `StartRideOptions` (PHASE2_PLAN §1.2). [declaredPlacement] is never [Placement.UNKNOWN]; null means automatic. */
data class StartRideOptions(
    val bikeId: String?,
    val declaredPlacement: Placement?,
    val mountIsHandlebar: Boolean,
    val baselineProfileJson: String?,
    val selfTest: Boolean,
    val featureFlags: FeatureFlags,
    val liveRateHz: Int = 5,
    /** v1.8: tyre widths and class for bike (chassis) lean (CONTRACTS §2); null when the bike is unknown. */
    val bike: BikeGeometry? = null,
) {
    init {
        require(declaredPlacement != Placement.UNKNOWN) { "declaredPlacement must not be UNKNOWN" }
        require(liveRateHz in LIVE_RATES) { "liveRateHz must be 1, 2 or 5" }
    }

    fun toJson(): JsonObject = J.obj(
        "bikeId" to bikeId,
        "declaredPlacement" to declaredPlacement?.name,
        "mountIsHandlebar" to mountIsHandlebar,
        "baselineProfileJson" to baselineProfileJson,
        "selfTest" to selfTest,
        "featureFlags" to featureFlags.toJson(),
        "liveRateHz" to liveRateHz,
        "bike" to bike?.let {
            J.obj("tyreFrontWidthMm" to it.tyreFrontWidthMm, "tyreRearWidthMm" to it.tyreRearWidthMm, "leanClass" to it.leanClass?.name)
        },
    )

    companion object {
        val LIVE_RATES = setOf(1, 2, 5)

        /** Parses the JS options; anything malformed is an [ErrorCode.INVALID_ARGUMENT]. */
        fun fromJson(text: String): StartRideOptions {
            val o = try {
                J.parseObject(text)
            } catch (e: Exception) {
                throw EngineException(ErrorCode.INVALID_ARGUMENT, "startRide options are not a JSON object", cause = e)
            }
            return fromJson(o)
        }

        fun fromJson(o: JsonObject): StartRideOptions {
            fun bad(what: String): Nothing = throw EngineException(ErrorCode.INVALID_ARGUMENT, "startRide options: $what", mapOf("field" to what))
            val placementName = o.str("declaredPlacement")
            val placement = when {
                placementName == null -> null
                else -> Placement.entries.firstOrNull { it.name == placementName && it != Placement.UNKNOWN } ?: bad("declaredPlacement")
            }
            val rate = if (o.has("liveRateHz") && o["liveRateHz"] !is kotlinx.serialization.json.JsonNull) o.int("liveRateHz") ?: bad("liveRateHz") else 5
            if (rate !in LIVE_RATES) bad("liveRateHz")
            return StartRideOptions(
                bikeId = o.str("bikeId"),
                declaredPlacement = placement,
                mountIsHandlebar = o.bool("mountIsHandlebar") ?: true,
                baselineProfileJson = o.str("baselineProfileJson"),
                selfTest = o.bool("selfTest") ?: false,
                featureFlags = FeatureFlags.fromJson(o.obj("featureFlags")),
                liveRateHz = rate,
                bike = bikeFrom(o.obj("bike")),
            )
        }

        /**
         * Lenient on purpose: bike geometry only refines lean, so a missing or odd value falls back to core's default k
         * (it never blocks a ride). Widths outside 40–350 mm are treated as unknown.
         */
        private fun bikeFrom(b: JsonObject?): BikeGeometry? {
            if (b == null) return null
            val front = b.double("tyreFrontWidthMm")?.takeIf { it.isFinite() && it in 40.0..350.0 }
            val rear = b.double("tyreRearWidthMm")?.takeIf { it.isFinite() && it in 40.0..350.0 }
            val cls = b.str("leanClass")?.let { n -> LeanClass.entries.firstOrNull { it.name == n } }
            if (front == null && rear == null && cls == null) return null
            return BikeGeometry(front, rear, cls)
        }
    }
}

/**
 * The optional bike override of `reanalyzeRide` (PHASE2_PLAN §1.2, additive; research engine.md §14): the ride's bike
 * was changed after recording, so the replay uses [bikeId] and [bike] instead of the journal's, and the journal is
 * updated with them. [bike] null = no tyre geometry (core's default k, wider ±), not "keep": keeping the journal's bike
 * is the absent override (`bikeJson` null).
 *
 * Strict, unlike [StartRideOptions.fromJson]: this is a deliberate correction, so a malformed value is an
 * [ErrorCode.INVALID_ARGUMENT] instead of silently becoming "unknown tyres". Both keys are required.
 */
data class BikeOverride(val bikeId: String?, val bike: BikeGeometry?) {
    companion object {
        val WIDTH_RANGE_MM = 40.0..350.0

        fun fromJson(text: String): BikeOverride {
            fun bad(what: String): Nothing =
                throw EngineException(ErrorCode.INVALID_ARGUMENT, "reanalyzeRide bike: $what", mapOf("field" to what))
            val o = try {
                J.parseObject(text)
            } catch (e: Exception) {
                bad("not a JSON object")
            }
            if (!o.has("bikeId") || !o.has("bike")) bad("bikeId and bike are required (null allowed)")
            val idEl = o["bikeId"]
            val bikeId = when {
                idEl is kotlinx.serialization.json.JsonNull -> null
                else -> o.str("bikeId")?.takeIf { it.isNotBlank() && it.length <= 128 } ?: bad("bikeId")
            }
            val bEl = o["bike"]
            if (bEl is kotlinx.serialization.json.JsonNull) return BikeOverride(bikeId, null)
            val b = bEl as? JsonObject ?: bad("bike")
            fun width(key: String): Double? {
                val el = b[key]
                if (el == null || el is kotlinx.serialization.json.JsonNull) return null
                val v = b.double(key) ?: bad(key)
                if (!v.isFinite() || v !in WIDTH_RANGE_MM) bad(key)
                return v
            }
            val front = width("tyreFrontWidthMm")
            val rear = width("tyreRearWidthMm")
            val clsEl = b["leanClass"]
            val cls = if (clsEl == null || clsEl is kotlinx.serialization.json.JsonNull) {
                null
            } else {
                b.str("leanClass")?.let { n -> LeanClass.entries.firstOrNull { it.name == n } } ?: bad("leanClass")
            }
            return BikeOverride(bikeId, if (front == null && rear == null && cls == null) null else BikeGeometry(front, rear, cls))
        }
    }
}

/** Warning codes (PHASE2_PLAN §1.3, amended §1.9); [wire] is the lowercase JS / `.rbr` event name. */
enum class WarningCode(val wire: String) {
    GNSS_LOST("gnss_lost"),
    GNSS_REGAINED("gnss_regained"),
    IMU_GAP("imu_gap"),
    LOW_SENSOR_RATE("low_sensor_rate"),
    KILLED_AND_RECOVERED("killed_and_recovered"),
    RECORDING_INTERRUPTED("recording_interrupted"),
    LOW_BATTERY("low_battery"),
    POWER_SAVE_ON("power_save_on"),
    LOCATION_DISABLED("location_disabled"),
    PERMISSION_REVOKED("permission_revoked"),
    LOW_STORAGE("low_storage"),
    THERMAL("thermal"),
    MOCK_LOCATION("mock_location"),
    WRITE_FAILED("write_failed"),
    LOW_MEMORY("low_memory"),
    ENGINE_LAG("engine_lag"),
    ENGINE_DISCONNECTED("engine_disconnected"),
}

enum class Severity(val wire: String) { INFO("info"), WARN("warn"), CRITICAL("critical") }

/** `onWarning` payload. [details] values are numbers, strings, booleans or null. */
data class WarningEvent(
    val code: WarningCode,
    val severity: Severity,
    val rideId: String?,
    val atUtcMs: Long,
    val details: Map<String, Any?> = emptyMap(),
) {
    fun toJson(): JsonObject = J.obj(
        "code" to code.wire, "severity" to severity.wire, "rideId" to rideId, "atUtcMs" to atUtcMs, "details" to J.obj(details),
    )
}

/** `onRideState` reasons. */
enum class StateReason { USER, RECOVERED, ERROR, LOW_STORAGE }

data class RideStateEvent(val rideId: String?, val state: EngineState, val previous: EngineState, val reason: StateReason?, val atUtcMs: Long) {
    fun toJson(): JsonObject = J.obj(
        "rideId" to rideId, "state" to state.name, "previous" to previous.name, "reason" to reason?.name, "atUtcMs" to atUtcMs,
    )
}
