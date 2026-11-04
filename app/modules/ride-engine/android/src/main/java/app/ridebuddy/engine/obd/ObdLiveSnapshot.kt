package app.ridebuddy.engine.obd

import app.ridebuddy.core.sensor.ObdSignal
import app.ridebuddy.engine.logic.J
import kotlinx.serialization.json.JsonObject

/**
 * The newest OBD values the adapter delivered, for the pairing / Bike Health screen outside a ride
 * (`obdGetLive`, docs/research/engine.md §16). Field names are the CONTRACTS §4 `ObdLive` names, so the app reads the
 * same shape in and out of a ride. A value older than [MAX_AGE_MS] is null: a stale reading is never shown as current.
 * `supportedSignals` are the signals the **bike** reported in its Mode 01 bitmaps (not merely the ones seen so far).
 * `adapterVoltageV` is the adapter's own `ATRV` reading at the OBD socket (≈ battery voltage); it is not an ECU PID
 * and is never written to the `.rbr`.
 */
class ObdLiveSnapshot {
    private val latest = HashMap<ObdSignal, Pair<Long, Double>>()
    private var adapterVolts: Pair<Long, Double>? = null

    @Synchronized
    fun onSample(signal: ObdSignal, value: Double, atMs: Long) {
        if (value.isFinite()) latest[signal] = atMs to value
    }

    @Synchronized
    fun onAdapterVoltage(v: Double?, atMs: Long) {
        if (v != null && v.isFinite() && v in 0.0..40.0) adapterVolts = atMs to v
    }

    @Synchronized
    fun clear() {
        latest.clear()
        adapterVolts = null
    }

    @Synchronized
    fun toJson(nowMs: Long, connected: Boolean, supportedSignals: List<Int>): JsonObject {
        fun v(s: ObdSignal): Double? = latest[s]?.takeIf { nowMs - it.first <= MAX_AGE_MS }?.second
        val newest = latest.values.maxOfOrNull { it.first }
        return J.obj(
            "connected" to connected,
            "supportedSignals" to supportedSignals,
            "engineRpm" to v(ObdSignal.ENGINE_RPM),
            "coolantTempC" to v(ObdSignal.COOLANT_TEMP),
            "intakeAirTempC" to v(ObdSignal.INTAKE_AIR_TEMP),
            "throttlePct" to v(ObdSignal.THROTTLE_POS),
            "engineLoadPct" to v(ObdSignal.ENGINE_LOAD),
            "mapPa" to v(ObdSignal.MAP),
            "mafKgps" to v(ObdSignal.MAF),
            "o2Voltage1V" to v(ObdSignal.O2_B1S1_VOLTAGE),
            "stftPct" to v(ObdSignal.STFT_B1),
            "ltftPct" to v(ObdSignal.LTFT_B1),
            "batteryV" to v(ObdSignal.CONTROL_MODULE_VOLTAGE),
            "vehicleSpeedMps" to v(ObdSignal.VEHICLE_SPEED),
            "milOn" to v(ObdSignal.MIL_ON)?.let { it >= 0.5 },
            "dtcCount" to v(ObdSignal.DTC_COUNT)?.toInt(),
            "timingAdvanceRad" to v(ObdSignal.TIMING_ADVANCE),
            "runtimeS" to v(ObdSignal.RUNTIME_SINCE_START),
            "adapterVoltageV" to adapterVolts?.takeIf { nowMs - it.first <= ADAPTER_VOLTS_MAX_AGE_MS }?.second,
            "ageMs" to newest?.let { (nowMs - it).coerceAtLeast(0) },
        )
    }

    companion object {
        const val MAX_AGE_MS = 10_000L
        const val ADAPTER_VOLTS_MAX_AGE_MS = 60_000L
    }
}
