package app.ridebuddy.core.estimation

import app.ridebuddy.core.model.Placement

/**
 * Placement-dependent noise parameters (research §2.2, §3.1, §4.2). All are engineering estimates to be tuned on
 * recorded rides; they set how much the filters trust the accelerometer and the gyro's vertical projection.
 *
 * @property unmodelledAccel σ of body/mount accelerations not explained by the vehicle model (m/s²).
 * @property speedAccelPsd error PSD of the IMU forward acceleration in the speed filter (m/s²/√Hz).
 * @property bodyYawRate σ of rider-body yaw rate relative to the bike, averaged over 1 s (rad/s).
 * @property axisForgettingS forgetting time constant of the forward-axis regression (s).
 * @property phoneHeightM height of the phone above the tyre contact line (m). In a turn the phone rides on a radius
 *   smaller by h·sin φ, so its centripetal acceleration is ψ̇²(R − h·sin φ) = v·ψ̇ − ψ̇²·h·sin φ (research §2.2).
 * @property longAccelNoise σ of the 3 Hz low-passed longitudinal acceleration that body or mount motion adds on
 *   top of the filter's bias uncertainty (m/s², estimate checked in simulation).
 */
data class PlacementParams(
    val unmodelledAccel: Double,
    val speedAccelPsd: Double,
    val bodyYawRate: Double,
    val axisForgettingS: Double,
    val phoneHeightM: Double,
    val longAccelNoise: Double,
) {
    companion object {
        fun of(p: Placement): PlacementParams = when (p) {
            Placement.MOUNTED -> PlacementParams(0.3, 0.2, 0.01, 300.0, 1.0, 0.12)
            Placement.BODY -> PlacementParams(0.6, 0.5, 0.05, 30.0, 0.9, 0.3)
            Placement.BAG -> PlacementParams(0.8, 0.7, 0.08, 30.0, 1.2, 0.4)
            Placement.UNKNOWN -> PlacementParams(0.6, 0.5, 0.05, 60.0, 0.95, 0.3)
        }
    }
}
