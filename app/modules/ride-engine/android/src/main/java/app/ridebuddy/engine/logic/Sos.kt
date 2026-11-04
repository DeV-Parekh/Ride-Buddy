package app.ridebuddy.engine.logic

import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * The rider's emergency contacts and consent as the engine keeps them (`engine/sos.json`, written by the UI process
 * through `setEmergencyContacts`; docs/research/engine.md §15). The engine never reads them from JS at alarm time:
 * when the countdown ends, JS may be suspended or dead.
 */
data class SosConfig(
    val contacts: List<SosContact> = emptyList(),
    /** The name the SMS gives for the rider ("Dev"); null = "A Ride Buddy rider". */
    val riderName: String? = null,
    /** ARCHITECTURE §6 consent (d): crash detection and emergency-contact SMS. Without it nothing is armed or sent. */
    val consentGranted: Boolean = false,
    val consentNoticeVersion: String? = null,
    val updatedAtUtcMs: Long = 0,
) {
    fun toJson(): JsonObject = J.obj(
        "contacts" to contacts.map { J.obj("name" to it.name, "phone" to it.phone) },
        "riderName" to riderName,
        "consentGranted" to consentGranted,
        "consentNoticeVersion" to consentNoticeVersion,
        "updatedAtUtcMs" to updatedAtUtcMs,
    )

    companion object {
        const val MAX_CONTACTS = 5
        const val MAX_NAME = 40

        /**
         * Strict: the app shows a validation error instead of saving a contact the engine could not text. Throws
         * [EngineException] `INVALID_ARGUMENT` with `details.field`.
         */
        fun fromJson(o: JsonObject, nowUtcMs: Long): SosConfig {
            fun bad(field: String, why: String): Nothing = throw EngineException(ErrorCode.INVALID_ARGUMENT, "emergency contacts: $why", mapOf("field" to field))
            val list = o.arr("contacts") ?: bad("contacts", "contacts must be a list")
            if (list.size > MAX_CONTACTS) bad("contacts", "at most $MAX_CONTACTS contacts")
            val contacts = list.mapIndexed { i, el ->
                val c = el as? JsonObject ?: bad("contacts[$i]", "a contact must be an object")
                val name = c.str("name")?.trim()?.takeIf { it.isNotEmpty() } ?: bad("contacts[$i].name", "name missing")
                if (name.length > MAX_NAME) bad("contacts[$i].name", "name longer than $MAX_NAME characters")
                val phone = PhoneNumbers.normalize(c.str("phone").orEmpty()) ?: bad("contacts[$i].phone", "not a phone number")
                SosContact(name, phone)
            }
            if (contacts.map { it.phone }.distinct().size != contacts.size) bad("contacts", "the same number twice")
            val rider = o.str("riderName")?.trim()?.takeIf { it.isNotEmpty() }
            if (rider != null && rider.length > MAX_NAME) bad("riderName", "name longer than $MAX_NAME characters")
            return SosConfig(
                contacts = contacts,
                riderName = rider,
                consentGranted = o.bool("consentGranted") ?: false,
                consentNoticeVersion = o.str("consentNoticeVersion"),
                updatedAtUtcMs = nowUtcMs,
            )
        }

        /** Lenient read of the stored file: anything broken reads as "no contacts, no consent" (never armed by accident). */
        fun fromStored(text: String?): SosConfig {
            if (text == null) return SosConfig()
            return try {
                val o = J.parseObject(text)
                fromJson(o, o.long("updatedAtUtcMs") ?: 0)
            } catch (e: Exception) {
                SosConfig()
            }
        }
    }
}

data class SosContact(val name: String, val phone: String)

object PhoneNumbers {
    /**
     * Digits with an optional leading `+`, 7–15 digits (E.164 allows at most 15). Spaces, dashes, dots and
     * parentheses are dropped; anything else is not a phone number. National formats (an Indian 10-digit mobile
     * without +91) are kept as typed: the phone's own network routes them, as it does for a call.
     */
    fun normalize(raw: String): String? {
        val t = raw.trim()
        if (t.isEmpty()) return null
        val plus = t.startsWith("+")
        val body = (if (plus) t.substring(1) else t).filterNot { it == ' ' || it == '-' || it == '.' || it == '(' || it == ')' }
        if (body.isEmpty() || body.any { it !in '0'..'9' }) return null
        if (body.length !in 7..15) return null
        return (if (plus) "+" else "") + body
    }
}

/** Where the rider was last seen, for the SMS. */
data class SosLocation(val lat: Double, val lon: Double, val accuracyM: Double?, val ageS: Double?, val source: String)

/**
 * SOS and follow-up texts. Plain ASCII only (GSM 7-bit alphabet, no "±" or curly quotes), so one SMS holds 160
 * characters instead of 70 for UCS-2; longer texts are sent as a multipart SMS. The link is a plain Google Maps
 * search URL that opens on any phone.
 */
object SosMessage {
    fun mapsLink(l: SosLocation): String = "https://maps.google.com/?q=%.5f,%.5f".format(Locale.ROOT, l.lat, l.lon)

    fun time(utcMs: Long, zone: String): String {
        val z = try {
            ZoneId.of(zone)
        } catch (e: Exception) {
            ZoneId.of("UTC")
        }
        return DateTimeFormatter.ofPattern("HH:mm, d MMM", Locale.ENGLISH).withZone(z).format(Instant.ofEpochMilli(utcMs))
    }

    private fun who(riderName: String?) = ascii(riderName ?: "A Ride Buddy rider")

    private fun where(l: SosLocation?): String {
        if (l == null) return "Location unknown (no GPS fix)."
        val acc = l.accuracyM?.let { " (+/-${Math.round(it.coerceAtLeast(1.0))} m" } ?: " ("
        val age = l.ageS?.let { a -> if (a < 90) "now" else "${Math.round(a / 60)} min old" } ?: "time unknown"
        return "Last location: ${mapsLink(l)}$acc, $age)."
    }

    /** The SOS after an unanswered crash alarm. */
    fun sos(riderName: String?, utcMs: Long, zone: String, location: SosLocation?): String =
        "SOS from Ride Buddy: ${who(riderName)} may have crashed at ${time(utcMs, zone)} and did not answer a 30 s alarm. " +
            "${where(location)} Please call them now. Automatic message."

    /** The rider pressed "I'm OK" after the SOS was sent. */
    fun allClear(riderName: String?, utcMs: Long, zone: String): String =
        "Ride Buddy update: ${who(riderName)} pressed I'M OK at ${time(utcMs, zone)}. The earlier SOS was a false alarm or they are safe. Call them if unsure."

    /** The phone moved at riding speed again after the SOS: they may be fine, or in a vehicle. */
    fun movingAgain(riderName: String?, utcMs: Long, zone: String, location: SosLocation?): String =
        "Ride Buddy update: ${who(riderName)}'s phone is moving at riding speed again at ${time(utcMs, zone)}. " +
            "They may be OK or being driven. ${where(location)} Please call them."

    /** Keeps printable ASCII only (names typed in another script become '?'; the number still identifies the sender). */
    fun ascii(s: String): String = buildString {
        for (c in s) append(if (c in ' '..'~') c else '?')
    }.trim()

    /** `smsto:` URI for the composer fallback: numbers joined with ';' (accepted by AOSP Messages and Google Messages). */
    fun composerUri(phones: List<String>): String = "smsto:" + phones.joinToString(";")
}
