package app.ridebuddy.core.model

import kotlinx.serialization.json.Json

/**
 * JSON settings for every contract payload: explicit nulls (CONTRACTS §4 "nullable fields are null"), defaults
 * encoded (schemaVersion always present), and no special floating-point values (NaN/∞ are bugs, not data).
 */
val RideJson: Json = Json {
    encodeDefaults = true
    explicitNulls = true
    ignoreUnknownKeys = true
    allowSpecialFloatingPointValues = false
}
