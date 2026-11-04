package app.ridebuddy.engine.voice

import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.core.model.MotionState
import app.ridebuddy.core.model.RecordingState
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.bool
import app.ridebuddy.engine.logic.double
import app.ridebuddy.engine.logic.int
import app.ridebuddy.engine.logic.str
import kotlinx.serialization.json.JsonObject
import kotlin.math.abs
import kotlin.math.roundToLong

/**
 * Break reminders and spoken prompts (feature A6, engine.md §17), Android-free so it is unit-tested on the JVM.
 *
 * Settings come from the app (`engine/voice-settings.json`, written by the UI process). How a prompt is delivered:
 * - [Delivery.NOTIFICATION]: a "Break reminder" notification (channel `ride_breaks`, the phone's notification sound);
 * - [Delivery.SPEECH]: text-to-speech in the engine process (screen off) with transient-may-duck focus, plus the same
 *   notification for a break reminder. The prompter falls back to the notification when speech is not allowed
 *   (silent/vibrate, Do Not Disturb, a call) or focus is refused.
 */
data class VoiceSettings(
    /** Flag `break_reminder` (default on) and the rider's switch. */
    val breakReminderEnabled: Boolean = true,
    /** Minutes of riding since the last break before a reminder; 60–180 (research: the "2 hours" driver rule). */
    val breakIntervalMin: Int = DEFAULT_BREAK_MIN,
    /** Flag `voice_prompts` (default off) and the rider's switch. */
    val voiceEnabled: Boolean = false,
    /** SPEECH = spoken prompts; SOUND_ONLY = the notification sound only (for phones where speech pauses a video app). */
    val voiceMode: VoiceMode = VoiceMode.SPEECH,
    /** Spoken ride-time/distance summary every N minutes of riding; 0 = off. Never speed. */
    val summaryEveryMin: Int = 0,
    val metric: Boolean = true,
) {
    fun toJson(): JsonObject = J.obj(
        "breakReminderEnabled" to breakReminderEnabled, "breakIntervalMin" to breakIntervalMin, "voiceEnabled" to voiceEnabled,
        "voiceMode" to voiceMode.name, "summaryEveryMin" to summaryEveryMin, "units" to if (metric) "metric" else "imperial",
    )

    companion object {
        const val DEFAULT_BREAK_MIN = 120
        val SUMMARY_CHOICES = setOf(0, 15, 30, 60)

        /** Strict: the module rejects bad values (INVALID_ARGUMENT) instead of storing them. */
        fun fromJson(o: JsonObject): VoiceSettings {
            val interval = o.int("breakIntervalMin") ?: DEFAULT_BREAK_MIN
            require(interval in 60..180) { "breakIntervalMin must be 60–180" }
            val summary = o.int("summaryEveryMin") ?: 0
            require(summary in SUMMARY_CHOICES) { "summaryEveryMin must be 0, 15, 30 or 60" }
            val mode = o.str("voiceMode")?.let { m -> VoiceMode.entries.firstOrNull { it.name == m } ?: throw IllegalArgumentException("unknown voiceMode $m") }
            val units = o.str("units") ?: "metric"
            require(units == "metric" || units == "imperial") { "units must be metric or imperial" }
            return VoiceSettings(
                breakReminderEnabled = o.bool("breakReminderEnabled") ?: true,
                breakIntervalMin = interval,
                voiceEnabled = o.bool("voiceEnabled") ?: false,
                voiceMode = mode ?: VoiceMode.SPEECH,
                summaryEveryMin = summary,
                metric = units == "metric",
            )
        }

        /** Lenient read of the stored file (a damaged file falls back to the defaults: reminder on, voice off). */
        fun readOrDefault(text: String?): VoiceSettings = try {
            if (text == null) VoiceSettings() else fromJson(J.parseObject(text))
        } catch (e: Exception) {
            VoiceSettings()
        }
    }
}

enum class VoiceMode { SPEECH, SOUND_ONLY }

enum class PromptKind { BREAK, SUMMARY }

enum class Delivery { SPEECH, NOTIFICATION, SILENT_NOTIFICATION }

data class Prompt(
    val kind: PromptKind,
    /** Spoken text (also the notification body). Never contains a speed. */
    val speech: String,
    val title: String,
    val body: String,
    val delivery: Delivery,
    /** Minutes of riding since the last break, for a break prompt. */
    val ridingMin: Long,
)

/** The policy's persistent state (`engine/voice-state.json`), so a restarted service keeps its break timer. */
data class VoiceState(
    val rideId: String,
    /** Moving time (s) at the end of the last break (ride start = 0). */
    val movingAtBreakS: Double = 0.0,
    /** Moving time (s) of the last break prompt since that break; null = none yet. */
    val lastBreakPromptMovingS: Double? = null,
    val lastSummaryMovingS: Double = 0.0,
) {
    fun toJson(): JsonObject = J.obj(
        "rideId" to rideId, "movingAtBreakS" to movingAtBreakS, "lastBreakPromptMovingS" to lastBreakPromptMovingS,
        "lastSummaryMovingS" to lastSummaryMovingS,
    )

    companion object {
        fun fromJson(o: JsonObject): VoiceState? {
            val id = o.str("rideId") ?: return null
            return VoiceState(id, o.double("movingAtBreakS") ?: 0.0, o.double("lastBreakPromptMovingS"), o.double("lastSummaryMovingS") ?: 0.0)
        }
    }
}

class VoicePolicy(initial: VoiceState, private val persist: (VoiceState) -> Unit = {}) {
    var state: VoiceState = initial
        private set

    /** Wall time the bike became still (stopped or user-paused); null while moving. */
    private var stillSinceUtcMs: Long? = null
    private var pending: Pending? = null

    private class Pending(val kind: PromptKind, val dueAtUtcMs: Long)

    /**
     * One call per second from the engine thread with the latest live snapshot. Returns the prompt to deliver now, or
     * null. A due prompt waits for a calm moment (not braking, not in a corner, |a| < 1.5 m/s²) for up to
     * [CALM_WAIT_MS]; after that a break reminder is posted as a silent notification and a summary is dropped.
     */
    fun onTick(live: LiveMetrics?, nowUtcMs: Long, settings: VoiceSettings): Prompt? {
        if (live == null || live.rideId != state.rideId) return null
        val moving = live.state == RecordingState.RECORDING && live.motion == MotionState.MOVING
        val movingS = live.movingTimeS

        if (!moving) {
            if (stillSinceUtcMs == null) stillSinceUtcMs = nowUtcMs
            pending = null // nothing is said while stopped: the rider may be taking the break already
            return null
        }
        stillSinceUtcMs?.let { since ->
            stillSinceUtcMs = null
            if (nowUtcMs - since >= BREAK_MIN_MS) update(state.copy(movingAtBreakS = movingS, lastBreakPromptMovingS = null))
        }

        val ridingS = movingS - state.movingAtBreakS
        if (pending == null) {
            val intervalS = settings.breakIntervalMin * 60.0
            val sinceLast = state.lastBreakPromptMovingS?.let { movingS - it }
            val breakDue = settings.breakReminderEnabled && ridingS >= intervalS && (sinceLast == null || sinceLast >= REPEAT_S)
            val summaryDue = settings.voiceEnabled && settings.voiceMode == VoiceMode.SPEECH && settings.summaryEveryMin > 0 &&
                movingS - state.lastSummaryMovingS >= settings.summaryEveryMin * 60.0
            pending = when {
                breakDue -> Pending(PromptKind.BREAK, nowUtcMs)
                summaryDue -> Pending(PromptKind.SUMMARY, nowUtcMs)
                else -> null
            }
        }
        val p = pending ?: return null
        val calm = isCalm(live)
        val waitedOut = nowUtcMs - p.dueAtUtcMs >= CALM_WAIT_MS
        if (!calm && !waitedOut) return null
        pending = null
        return when (p.kind) {
            PromptKind.BREAK -> {
                update(state.copy(lastBreakPromptMovingS = movingS))
                breakPrompt(ridingS, settings, if (calm) deliveryFor(settings) else Delivery.SILENT_NOTIFICATION)
            }
            PromptKind.SUMMARY -> {
                update(state.copy(lastSummaryMovingS = movingS))
                if (!calm) null else summaryPrompt(live, settings)
            }
        }
    }

    private fun update(s: VoiceState) {
        if (s == state) return
        state = s
        persist(s)
    }

    companion object {
        /** A stop (or pause) of 10 min or more is a break (research A6). */
        const val BREAK_MIN_MS = 10L * 60 * 1000
        /** After a reminder, silence for 20 min of riding (research A6: "one prompt, then silence for 20 min"). */
        const val REPEAT_S = 20.0 * 60
        const val CALM_WAIT_MS = 120_000L
        const val CALM_ACCEL_MPS2 = 1.5

        fun deliveryFor(s: VoiceSettings): Delivery =
            if (s.voiceEnabled && s.voiceMode == VoiceMode.SPEECH) Delivery.SPEECH else Delivery.NOTIFICATION

        /** Not braking, not in a corner, and no strong longitudinal or lateral acceleration. Unknown values count as calm. */
        fun isCalm(live: LiveMetrics): Boolean {
            if (live.braking.active) return false
            if (live.corner != null) return false // entry, apex or exit of a corner
            val long = live.longAccelMps2.value
            val lat = live.latAccelMps2.value
            if (long != null && abs(long) >= CALM_ACCEL_MPS2) return false
            if (lat != null && abs(lat) >= CALM_ACCEL_MPS2) return false
            return true
        }

        /** "1 hour 20 minutes" (spoken), "1 h 20 min" (written). */
        fun durationWords(minutes: Long, spoken: Boolean): String {
            val h = minutes / 60
            val m = minutes % 60
            val hu = if (spoken) (if (h == 1L) "hour" else "hours") else "h"
            val mu = if (spoken) (if (m == 1L) "minute" else "minutes") else "min"
            return when {
                h == 0L -> "$m $mu"
                m == 0L -> "$h $hu"
                else -> "$h $hu $m $mu"
            }
        }

        fun breakPrompt(ridingS: Double, settings: VoiceSettings, delivery: Delivery): Prompt {
            val min = (ridingS / 60).toLong()
            return Prompt(
                kind = PromptKind.BREAK,
                speech = "You have been riding for ${durationWords(min, spoken = true)} since your last break. Time for a short stop?",
                title = "Break reminder · ${durationWords(min, spoken = false)} of riding",
                body = "Time rule: ${durationWords(min, spoken = false)} of riding since your last stop of 10 min or more " +
                    "(your setting: every ${durationWords(settings.breakIntervalMin.toLong(), spoken = false)}). It is not a fatigue measurement.",
                delivery = delivery,
                ridingMin = min,
            )
        }

        fun summaryPrompt(live: LiveMetrics, settings: VoiceSettings): Prompt {
            val min = (live.movingTimeS / 60).toLong()
            val d = live.distanceM.value
            val dist = when {
                d == null -> null
                settings.metric -> "${(d / 1000).roundToLong()} kilometres"
                else -> "${(d / 1609.344).roundToLong()} miles"
            }
            val speech = "Riding time ${durationWords(min, spoken = true)}." + (dist?.let { " Distance $it." } ?: "")
            return Prompt(PromptKind.SUMMARY, speech, "Ride summary", speech, Delivery.SPEECH, min)
        }
    }
}

/** Convenience for the stored files. */
fun voiceStateOrNull(text: String?, rideId: String): VoiceState? = try {
    text?.let { VoiceState.fromJson(J.parseObject(it)) }?.takeIf { it.rideId == rideId }
} catch (e: Exception) {
    null
}

