package app.ridebuddy.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Confidence level, CONTRACTS §3.1. Ordered from worst to best so `minOf` gives the cap. */
@Serializable
enum class Confidence {
    @SerialName("low") LOW,
    @SerialName("medium") MEDIUM,
    @SerialName("high") HIGH,
    ;

    fun cap(other: Confidence?): Confidence = if (other == null) this else minOf(this, other)
}

fun minConfidence(vararg c: Confidence?): Confidence? = c.filterNotNull().minOrNull()

/**
 * A measured or estimated quantity: value + confidence + 1σ standard uncertainty (CONTRACTS §3.1).
 * A quantity that cannot be estimated has `value == null` (never 0 or a guess) and then `confidence == null`.
 */
@Serializable
data class MeasuredValue(
    val value: Double?,
    val confidence: Confidence?,
    val sd: Double?,
) {
    init {
        require(value == null || value.isFinite()) { "MeasuredValue must be finite or null, was $value" }
        require(sd == null || (sd.isFinite() && sd >= 0)) { "sd must be finite and ≥ 0, was $sd" }
        require((value == null) == (confidence == null)) { "confidence is null iff value is null" }
    }

    companion object {
        val UNAVAILABLE = MeasuredValue(null, null, null)

        /** Build a value, mapping non-finite inputs to [UNAVAILABLE] and non-finite sd to null. */
        fun of(value: Double?, confidence: Confidence?, sd: Double?): MeasuredValue {
            if (value == null || !value.isFinite() || confidence == null) return UNAVAILABLE
            val cleanSd = sd?.takeIf { it.isFinite() && it >= 0 }
            return MeasuredValue(value, confidence, cleanSd)
        }
    }
}

/**
 * The normative confidence rules of CONTRACTS §3.2 (metric rule only; callers apply caps with [Confidence.cap]).
 */
object ConfidenceRules {
    fun speed(sdMps: Double): Confidence = when {
        sdMps <= 0.3 -> Confidence.HIGH
        sdMps <= 1.0 -> Confidence.MEDIUM
        else -> Confidence.LOW
    }

    fun distance(sdM: Double, valueM: Double): Confidence {
        if (valueM <= 0) return if (sdM <= 1.0) Confidence.HIGH else Confidence.LOW
        val r = sdM / valueM
        return when {
            r <= 0.01 -> Confidence.HIGH
            r <= 0.03 -> Confidence.MEDIUM
            else -> Confidence.LOW
        }
    }

    fun lean(sdRad: Double): Confidence = when {
        sdRad <= 0.035 -> Confidence.HIGH
        sdRad <= 0.087 -> Confidence.MEDIUM
        else -> Confidence.LOW
    }

    fun acceleration(sdMps2: Double): Confidence = when {
        sdMps2 <= 0.3 -> Confidence.HIGH
        sdMps2 <= 0.8 -> Confidence.MEDIUM
        else -> Confidence.LOW
    }

    fun elevation(baroStable: Boolean, medianVAccM: Double?): Confidence = when {
        baroStable -> Confidence.HIGH
        medianVAccM != null && medianVAccM <= 5.0 -> Confidence.MEDIUM
        else -> Confidence.LOW
    }

    fun score(basisCount: Int): Confidence = when {
        basisCount >= 20 -> Confidence.HIGH
        basisCount >= 8 -> Confidence.MEDIUM
        else -> Confidence.LOW
    }
}
