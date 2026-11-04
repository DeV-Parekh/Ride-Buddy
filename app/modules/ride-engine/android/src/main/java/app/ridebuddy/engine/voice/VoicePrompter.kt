package app.ridebuddy.engine.voice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.engine.record.AtomicFile
import java.io.File
import java.util.Locale
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicInteger

/**
 * Delivers [VoicePolicy] prompts from the `:engine` process (feature A6, engine.md §17), so they work with the screen
 * off and the UI process gone:
 * - speech: Android [TextToSpeech] with `USAGE_ASSISTANCE_NAVIGATION_GUIDANCE` / `CONTENT_TYPE_SPEECH` attributes and
 *   `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK`, focus abandoned when the utterance ends. Music players duck; some video and
 *   podcast players pause instead (they opt out of ducking for speech) — the rider can then choose "notification
 *   sound only" in Settings → Breaks & voice;
 * - never speaks while the ringer is silent or vibrate, Do Not Disturb filters interruptions, or a call is active:
 *   it posts the notification instead, which the system itself silences as the rider set it;
 * - break reminders are notifications on the `ride_breaks` channel (phone's default sound); when speech is used, the
 *   notification goes on the silent `ride_breaks_quiet` channel so the rider does not hear both.
 */
class VoicePrompter(
    private val context: Context,
    engineDir: File,
    private val rideId: String,
    private val io: Executor,
    private val log: (String, Map<String, Any?>) -> Unit,
) {
    private val settingsFile = File(engineDir, SETTINGS_FILE)
    private val stateFile = File(engineDir, STATE_FILE)
    private val main = Handler(Looper.getMainLooper())
    private val nm: NotificationManager? = context.getSystemService(NotificationManager::class.java)
    private val audio: AudioManager? = context.getSystemService(AudioManager::class.java)

    @Volatile private var settings = VoiceSettings()
    @Volatile private var tts: TextToSpeech? = null
    @Volatile private var ttsReady = false
    private var ticks = 0L
    @Volatile private var policy: VoicePolicy? = null
    private val focusRequests = HashMap<String, AudioFocusRequest>()
    private val utteranceIds = AtomicInteger()

    /** Loads settings and the persisted break timer (background thread), then starts TTS if voice is on. */
    fun start() {
        io.execute {
            settings = VoiceSettings.readOrDefault(AtomicFile.readText(settingsFile))
            val restored = voiceStateOrNull(AtomicFile.readText(stateFile), rideId)
            policy = VoicePolicy(restored ?: VoiceState(rideId)) { s -> io.execute { writeState(s) } }
            if (restored == null) writeState(VoiceState(rideId))
            log("voice_start", mapOf("breakReminder" to settings.breakReminderEnabled, "voice" to settings.voiceEnabled, "mode" to settings.voiceMode.name, "restored" to (restored != null)))
            if (settings.voiceEnabled && settings.voiceMode == VoiceMode.SPEECH) main.post { ensureTts() }
        }
    }

    /** Once a second on the engine thread. Re-reads the settings every 30 s (the rider may change them mid-ride). */
    fun onTick(live: LiveMetrics?) {
        ticks++
        if (ticks % 30 == 0L) io.execute {
            val s = VoiceSettings.readOrDefault(AtomicFile.readText(settingsFile))
            if (s != settings) {
                settings = s
                if (s.voiceEnabled && s.voiceMode == VoiceMode.SPEECH) main.post { ensureTts() }
            }
        }
        val p = policy ?: return
        val prompt = p.onTick(live, System.currentTimeMillis(), settings) ?: return
        deliver(prompt) { outcome -> log("voice_prompt", mapOf("kind" to prompt.kind.name, "ridingMin" to prompt.ridingMin, "outcome" to outcome)) }
    }

    fun shutdown() {
        main.post {
            try {
                tts?.stop()
                tts?.shutdown()
            } catch (e: Exception) {
                // already gone
            }
            tts = null
            ttsReady = false
            focusRequests.values.forEach { audio?.abandonAudioFocusRequest(it) }
            focusRequests.clear()
        }
    }

    /**
     * Delivers [prompt]; [done] gets the outcome: `SPOKEN`, `NOTIFIED`, or `NOTIFIED_<reason>` when speech was wanted
     * but not allowed (SILENT_MODE, DO_NOT_DISTURB, IN_CALL, FOCUS_DENIED, TTS_UNAVAILABLE).
     */
    fun deliver(prompt: Prompt, done: (String) -> Unit) {
        if (prompt.delivery != Delivery.SPEECH) {
            if (prompt.kind == PromptKind.BREAK) notify(prompt, quiet = prompt.delivery == Delivery.SILENT_NOTIFICATION)
            done(if (prompt.kind == PromptKind.BREAK) "NOTIFIED" else "DROPPED")
            return
        }
        val blocked = speechBlockedReason()
        if (blocked != null) {
            if (prompt.kind == PromptKind.BREAK) notify(prompt, quiet = false)
            done("NOTIFIED_$blocked")
            return
        }
        main.post {
            speak(prompt.speech) { ok, reason ->
                if (prompt.kind == PromptKind.BREAK) notify(prompt, quiet = ok)
                done(if (ok) "SPOKEN" else "NOTIFIED_$reason")
            }
        }
    }

    /** Why speech must not be used right now, or null. */
    fun speechBlockedReason(): String? {
        val a = audio ?: return "TTS_UNAVAILABLE"
        if (a.ringerMode != AudioManager.RINGER_MODE_NORMAL) return "SILENT_MODE"
        val filter = nm?.currentInterruptionFilter ?: NotificationManager.INTERRUPTION_FILTER_ALL
        if (filter != NotificationManager.INTERRUPTION_FILTER_ALL && filter != NotificationManager.INTERRUPTION_FILTER_UNKNOWN) return "DO_NOT_DISTURB"
        if (a.mode == AudioManager.MODE_IN_CALL || a.mode == AudioManager.MODE_IN_COMMUNICATION || a.mode == AudioManager.MODE_RINGTONE) return "IN_CALL"
        return null
    }

    /** Main thread. Starts the TTS engine once; it becomes ready asynchronously. */
    private fun ensureTts(onReady: ((Boolean) -> Unit)? = null) {
        val existing = tts
        if (existing != null) {
            if (ttsReady) onReady?.invoke(true) else if (onReady != null) main.postDelayed({ onReady(ttsReady) }, TTS_INIT_WAIT_MS)
            return
        }
        tts = TextToSpeech(context.applicationContext) { status ->
            val t = tts
            ttsReady = status == TextToSpeech.SUCCESS && t != null && configure(t)
            log("voice_tts_init", mapOf("ok" to ttsReady, "status" to status))
            onReady?.invoke(ttsReady)
        }
    }

    private fun configure(t: TextToSpeech): Boolean {
        t.setAudioAttributes(SPEECH_ATTRIBUTES)
        val lang = listOf(Locale.forLanguageTag("en-IN"), Locale.UK, Locale.US).firstOrNull { t.isLanguageAvailable(it) >= TextToSpeech.LANG_AVAILABLE }
            ?: return false
        t.language = lang
        t.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) = Unit
            override fun onDone(utteranceId: String?) = release(utteranceId)

            @Deprecated("Deprecated in Java", ReplaceWith("onError(utteranceId, errorCode)"))
            @Suppress("OVERRIDE_DEPRECATION")
            override fun onError(utteranceId: String?) = release(utteranceId)
            override fun onError(utteranceId: String?, errorCode: Int) = release(utteranceId)
        })
        return true
    }

    private fun release(utteranceId: String?) {
        main.post {
            val r = utteranceId?.let { focusRequests.remove(it) } ?: return@post
            audio?.abandonAudioFocusRequest(r)
        }
    }

    /** Main thread: request transient-may-duck focus, speak, abandon focus when done. */
    private fun speak(text: String, done: (Boolean, String?) -> Unit) {
        ensureTts { ready ->
            val t = tts
            if (!ready || t == null) {
                done(false, "TTS_UNAVAILABLE")
                return@ensureTts
            }
            val a = audio ?: return@ensureTts done(false, "TTS_UNAVAILABLE")
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(SPEECH_ATTRIBUTES)
                .setOnAudioFocusChangeListener { /* a short prompt: nothing to pause */ }
                .build()
            if (a.requestAudioFocus(request) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                done(false, "FOCUS_DENIED")
                return@ensureTts
            }
            val id = "rb-voice-${utteranceIds.incrementAndGet()}"
            focusRequests[id] = request
            val result = t.speak(text, TextToSpeech.QUEUE_ADD, Bundle(), id)
            if (result != TextToSpeech.SUCCESS) {
                focusRequests.remove(id)
                a.abandonAudioFocusRequest(request)
                done(false, "TTS_UNAVAILABLE")
            } else {
                done(true, null)
            }
        }
    }

    private fun ensureChannels() {
        val m = nm ?: return
        m.createNotificationChannel(
            NotificationChannel(CHANNEL_BREAKS, "Break reminders", NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = "A time rule: after the riding time you chose without a stop of 10 minutes or more"
            },
        )
        m.createNotificationChannel(
            NotificationChannel(CHANNEL_BREAKS_QUIET, "Break reminders (after a spoken prompt)", NotificationManager.IMPORTANCE_LOW).apply {
                description = "The written copy of a spoken break reminder"
                setSound(null, null)
                enableVibration(false)
            },
        )
    }

    private fun notify(prompt: Prompt, quiet: Boolean) {
        try {
            ensureChannels()
            val id = context.resources.getIdentifier("ic_stat_ride", "drawable", context.packageName)
            val open = Intent(Intent.ACTION_VIEW, Uri.parse("ridebuddy://ride/live")).setPackage(context.packageName)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            val n = Notification.Builder(context, if (quiet) CHANNEL_BREAKS_QUIET else CHANNEL_BREAKS)
                .setSmallIcon(if (id != 0) id else android.R.drawable.ic_menu_recent_history)
                .setContentTitle(prompt.title)
                .setContentText(prompt.body)
                .setStyle(Notification.BigTextStyle().bigText(prompt.body))
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_REMINDER)
                .setContentIntent(PendingIntent.getActivity(context, 7101, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
                .build()
            nm?.notify(ID_BREAK, n)
        } catch (e: SecurityException) {
            // POST_NOTIFICATIONS denied: nothing can be shown
        }
    }

    private fun writeState(s: VoiceState) {
        try {
            AtomicFile.writeText(stateFile, s.toJson().toString())
        } catch (e: Exception) {
            log("voice_state_write_failed", mapOf("error" to e.toString()))
        }
    }

    /**
     * Settings → "Play a test prompt" (UI process): the same checks and focus handling as a ride prompt. [done] gets
     * `SPOKEN` or the reason speech was not used.
     */
    fun test(s: VoiceSettings, done: (String) -> Unit) {
        val prompt = VoicePolicy.breakPrompt(120 * 60.0, s, VoicePolicy.deliveryFor(s.copy(voiceEnabled = true)))
        if (s.voiceMode == VoiceMode.SOUND_ONLY) {
            notify(prompt.copy(title = "Test · ${prompt.title}"), quiet = false)
            done("NOTIFIED")
            return
        }
        val blocked = speechBlockedReason()
        if (blocked != null) return done(blocked)
        main.post { speak("This is how Ride Buddy reminds you to take a break. " + prompt.speech) { ok, reason -> done(if (ok) "SPOKEN" else reason ?: "TTS_UNAVAILABLE") } }
    }

    companion object {
        const val SETTINGS_FILE = "voice-settings.json"
        const val STATE_FILE = "voice-state.json"
        const val CHANNEL_BREAKS = "ride_breaks"
        const val CHANNEL_BREAKS_QUIET = "ride_breaks_quiet"
        const val ID_BREAK = 4301
        const val TTS_INIT_WAIT_MS = 3_000L

        val SPEECH_ATTRIBUTES: AudioAttributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()

        /** UI process: stores the settings for the engine (atomic; the service re-reads them every 30 s). */
        fun writeSettings(engineDir: File, s: VoiceSettings) = AtomicFile.writeText(File(engineDir, SETTINGS_FILE), s.toJson().toString())

        fun readSettings(engineDir: File): VoiceSettings = VoiceSettings.readOrDefault(AtomicFile.readText(File(engineDir, SETTINGS_FILE)))
    }
}
