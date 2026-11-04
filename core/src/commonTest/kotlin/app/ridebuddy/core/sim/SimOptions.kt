package app.ridebuddy.core.sim

import app.ridebuddy.core.math.DeterministicRandom
import app.ridebuddy.core.math.G0
import app.ridebuddy.core.math.Quaternion
import app.ridebuddy.core.math.Vec3
import kotlin.math.PI
import kotlin.math.sqrt

/** Where the simulated phone is. */
enum class SimPlacement { MOUNTED, THIGH, JACKET, BAG }

/**
 * Scenario-level options. Sensor imperfections are drawn per seed from the ranges in research note §11 by
 * [SensorParams.draw]; options here switch features on and off.
 */
data class SimOptions(
    val placement: SimPlacement = SimPlacement.THIGH,
    val imuRateHz: Double = 200.0,
    val gnssLatencyMaxS: Double = 0.3,
    val gnssLatencyRareMaxS: Double = 1.9,
    val gnssLagRangeS: ClosedFloatingPointRange<Double> = 0.0..0.6,
    val gnssSpeedSigmaRange: ClosedFloatingPointRange<Double> = 0.1..0.35,
    val gnssPosSigmaRange: ClosedFloatingPointRange<Double> = 1.5..4.0,
    val multipathProbability: Double = 0.005,
    val engineVibration: Boolean = true,
    /** When false, the HAL does not filter before decimation, so engine orders above fs/2 alias. */
    val halAntiAlias: Boolean = true,
    val baro: Boolean = false,
    val baroDynamicCoefficient: Double = 0.0,
    val imuGaps: Boolean = true,
    /** Rider hang-off / counter-lean coefficient range for torso-mounted phones (fraction of chassis lean). */
    val bodyMotion: Boolean = true,
    val headChecks: Boolean = true,
    val startLat: Double = 13.0827,
    val startLon: Double = 80.2707,
    val startAltM: Double = 900.0,
    val bootToUtcNs: Long = 1_759_626_000_000_000_000L - 1_000_000_000_000L,
    val t0Ns: Long = 1_000_000_000_000L,
    /** Sustained IMU rate drop to this rate between [rateDropFromS, rateDropToS] (HyperOS throttling). */
    val rateDropHz: Double? = null,
    val rateDropFromS: Double = 0.0,
    val rateDropToS: Double = 0.0,
    val accelRangeG: Double = 16.0,
    val tyreK: ClosedFloatingPointRange<Double> = 0.10..0.20,
    val leanLeadS: ClosedFloatingPointRange<Double> = 0.05..0.15,
    /** Per-ride fixed phone orientation; null = drawn at random (pocket) or typical mount. */
    val phoneOrientation: Quaternion? = null,
    val extraTailS: Double = 5.0,
    /** Initial heading (rad from north); null = drawn per seed. Fixed, the same program rides the same road. */
    val initialHeadingRad: Double? = null,
    /**
     * Engine vibration RMS at the phone (m/s²) instead of the per-placement draw; null = drawn. Field test 1: a 113 cc
     * single gave 1.2–3.4 m/s² of within-tick RMS through the rider's thigh.
     */
    val vibrationRmsOverride: Double? = null,
    /** Gyro vibration RMS (rad/s) instead of the per-placement value; null = default. */
    val gyroVibrationRmsOverride: Double? = null,
    /** See [RiderMotion]: rigid-mount micro-rotation (rad/s RMS per axis); 0 = an ideal rigid mount. */
    val mountMicroRotationRms: Double = 0.0,
    /** See [RiderMotion]: thigh sway amplitude scale. */
    val thighSwayScale: Double = 1.0,
)

/** Sensor imperfections for one simulated ride (research note §11). */
data class SensorParams(
    val accelNoise: Double,
    val accelBias: Vec3,
    val accelScale: Vec3,
    val gyroNoise: Double,
    val gyroBias: Vec3,
    val gyroBiasWalk: Double,
    val gyroScale: Vec3,
    val accelResolution: Double,
    val gyroResolution: Double,
    val accelRange: Double,
    val gnssSpeedSigma: Double,
    val gnssLagS: Double,
    val gnssPosSigma: Double,
    val gnssPosTauS: Double,
    val gnssAltSigma: Double,
    val tyreK: Double,
    val leanLeadS: Double,
    val vibrationRms: Double,
    val gyroVibrationRms: Double,
    val vibDir1: Vec3,
    val vibDir2: Vec3,
    val bodyAccelRms: Double,
) {
    companion object {
        fun draw(r: DeterministicRandom, o: SimOptions): SensorParams {
            val placement = o.placement
            val vib = when (placement) {
                SimPlacement.MOUNTED -> r.uniform(1.5, 5.0)
                SimPlacement.THIGH -> r.uniform(0.2, 0.8)
                SimPlacement.JACKET -> r.uniform(0.2, 0.6)
                SimPlacement.BAG -> r.uniform(0.1, 0.4)
            }
            val body = when (placement) {
                SimPlacement.MOUNTED -> 0.15
                SimPlacement.THIGH -> r.uniform(0.2, 0.5)
                SimPlacement.JACKET -> r.uniform(0.3, 0.6)
                SimPlacement.BAG -> r.uniform(0.4, 0.8)
            }
            fun signedRange(lo: Double, hi: Double) = (if (r.nextDouble() < 0.5) -1 else 1) * r.uniform(lo, hi)
            val deg = PI / 180
            return SensorParams(
                accelNoise = r.uniform(70e-6, 400e-6) * G0 * sqrt(100.0),
                accelBias = Vec3(signedRange(0.02, 0.12), signedRange(0.02, 0.12), signedRange(0.02, 0.12)),
                accelScale = Vec3(1 + signedRange(0.0, 0.008), 1 + signedRange(0.0, 0.008), 1 + signedRange(0.0, 0.008)),
                gyroNoise = r.uniform(3.8e-3, 14e-3) * deg * sqrt(100.0),
                gyroBias = Vec3(signedRange(0.05, 0.4) * deg, signedRange(0.05, 0.4) * deg, signedRange(0.05, 0.4) * deg),
                gyroBiasWalk = r.uniform(3.0, 10.0) * deg / 3600 / sqrt(3600.0),
                gyroScale = Vec3(1 + signedRange(0.0, 0.015), 1 + signedRange(0.0, 0.015), 1 + signedRange(0.0, 0.015)),
                accelResolution = 0.0024,
                gyroResolution = 0.0011,
                accelRange = o.accelRangeG * G0,
                gnssSpeedSigma = r.uniform(o.gnssSpeedSigmaRange.start, o.gnssSpeedSigmaRange.endInclusive),
                gnssLagS = r.uniform(o.gnssLagRangeS.start, o.gnssLagRangeS.endInclusive),
                gnssPosSigma = r.uniform(o.gnssPosSigmaRange.start, o.gnssPosSigmaRange.endInclusive),
                gnssPosTauS = r.uniform(30.0, 100.0),
                gnssAltSigma = 0.0, // set relative to position below
                tyreK = r.uniform(o.tyreK.start, o.tyreK.endInclusive),
                leanLeadS = r.uniform(o.leanLeadS.start, o.leanLeadS.endInclusive),
                vibrationRms = if (o.engineVibration) o.vibrationRmsOverride ?: vib else 0.0,
                gyroVibrationRms = if (o.engineVibration) {
                    o.gyroVibrationRmsOverride ?: if (placement == SimPlacement.MOUNTED) 0.03 else 0.005
                } else {
                    0.0
                },
                vibDir1 = r.unitVector(),
                vibDir2 = r.unitVector(),
                bodyAccelRms = if (o.bodyMotion) body else 0.0,
            ).let { it.copy(gnssAltSigma = it.gnssPosSigma * r.uniform(1.5, 2.5)) }
        }
    }
}
