package app.ridebuddy.engine.crash

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.Uri
import android.os.Handler
import android.os.SystemClock
import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.engine.logic.CrashAlarm
import app.ridebuddy.engine.logic.CrashAlarm.Action
import app.ridebuddy.engine.logic.CrashAlarm.EndReason
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.SosConfig
import app.ridebuddy.engine.logic.SosLocation
import app.ridebuddy.engine.logic.SosMessage
import app.ridebuddy.engine.record.SosStore
import kotlinx.serialization.json.JsonObject
import java.util.TimeZone

/**
 * Crash alarm and SOS for solo rides (flag `crash_detection`, consent (d); ARCHITECTURE §2.3, docs/research/engine.md
 * §15). Lives in `RideRecordingService` and runs on its `rb-engine` handler. When off it does nothing at all: it is
 * armed only for a ride started with the flag on **and** with the consent recorded in `sos.json`, it only reads core's
 * crash state (`RideSession.crashStatus()`), and every step runs inside the service's guard, so it cannot affect the
 * recording.
 *
 * Every candidate, cancel, send and test is written to `engine.log` (event names `crash_*` / `sos_*`), and, for a real
 * ride, as `.rbr` events (`crash_candidate`, `crash_alarm_ended`, `sos_sent`).
 */
class CrashAlarmController(
    private val context: Context,
    private val handler: Handler,
    private val sos: SosStore,
    /** Core's crash state for the current ride, or null (no ride, recovering). Engine thread. */
    private val crashStatus: () -> RideProcessor.CrashStatus?,
    private val lastLive: () -> LiveMetrics?,
    private val rideId: () -> String?,
    /** `.rbr` diagnostic event on the current ride (engine thread). */
    private val rbrEvent: (String, Map<String, Any?>) -> Unit,
    /** `RideSession.noteSosSent()` (engine thread). */
    private val noteSosSent: () -> Unit,
    private val log: (String, String?, Map<String, Any?>) -> Unit,
    /** `onCrashAlarm` event to the app (JSON `CrashAlarmState`). */
    private val broadcast: (JsonObject) -> Unit,
) {
    private val alarm = CrashAlarm()
    private val effects = CrashAlarmEffects(context)
    private val sms = SmsSender(context, handler) { e, f -> log(e, rideId(), f) }

    /** Armed for the current ride (flag on at start, consent given, not switched off since). Engine thread. */
    private var armed = false
    private var armedRideId: String? = null
    private var looping = false
    private var config = SosConfig()
    private var lastMessage: String? = null
    private var lastRecipients: List<String> = emptyList()
    private var startedUtcMs = 0L
    private var endedUtcMs: Long? = null
    private var publishedRemaining: Int? = null

    init {
        CrashAlarmHub.controller = this
        publish()
    }

    private fun now() = SystemClock.elapsedRealtime()

    // ------------------------------------------------------------------------------------------------ arming

    /** A ride began (or was recovered). Arms only with the flag on and consent (d) recorded. Engine thread. */
    fun rideStarted(flagOn: Boolean, id: String) {
        config = sos.read()
        armed = flagOn && config.consentGranted
        armedRideId = if (armed) id else null
        log(
            if (armed) "crash_detection_armed" else "crash_detection_not_armed", id,
            mapOf("flag" to flagOn, "consent" to config.consentGranted, "contacts" to config.contacts.size, "smsPermission" to sms.hasPermission()),
        )
        if (armed) ensureLoop()
        publish()
    }

    /** The ride stopped (or the session was abandoned): a real alarm ends, nothing more is watched. Engine thread. */
    fun rideEnded(reason: String) {
        if (armedRideId != null) log("crash_detection_disarmed", armedRideId, mapOf("reason" to reason))
        apply(alarm.abort(now(), EndReason.RIDE_STOPPED))
        armed = false
        armedRideId = null
        publish()
    }

    /** `setFeatureFlags` changed `crash_detection` mid-ride. Switching it on mid-ride does not arm (start options rule). */
    fun setFlag(on: Boolean) {
        if (on || !armed) return
        log("crash_detection_disarmed", armedRideId, mapOf("reason" to "flag_off"))
        armed = false
        apply(alarm.abort(now(), EndReason.FLAG_OFF))
        publish()
    }

    // ------------------------------------------------------------------------------------------------ inputs

    /** "Test the alarm": the full countdown, sound and screens; never sends. Throws when a real alarm is running. */
    fun startTest(): JsonObject {
        config = sos.read()
        if (!alarm.startTest(now())) throw EngineException(ErrorCode.INVALID_ARGUMENT, "a real crash alarm is in progress")
        startedUtcMs = System.currentTimeMillis()
        endedUtcMs = null
        lastRecipients = config.contacts.map { it.phone }
        lastMessage = SosMessage.sos(config.riderName, System.currentTimeMillis(), TimeZone.getDefault().id, location())
        log("crash_test_started", rideId(), mapOf("contacts" to config.contacts.size, "smsPermission" to sms.hasPermission(), "fullScreenIntent" to CrashAlarmEffects.canUseFullScreenIntent(context)))
        startEffects(test = true)
        ensureLoop()
        return state()
    }

    /** "I'm OK" from the alarm screen, the notification action or the app; posted to the engine thread. */
    fun userOk(source: String) {
        handler.post {
            try {
                val was = alarm.phase
                val actions = alarm.userOk(now())
                if (actions.isNotEmpty()) log("crash_alarm_ok", rideId(), mapOf("source" to source, "phase" to was.name, "cause" to alarm.cause?.name))
                apply(actions)
            } catch (e: Exception) {
                // never an uncaught exception on rb-engine (it would end the recording process)
                effects.stopSoundAndVibration()
                log("crash_alarm_error", rideId(), mapOf("where" to "user_ok", "error" to e.toString()))
            }
        }
    }

    fun state(): JsonObject = J.obj(
        "phase" to alarm.phase.name,
        "cause" to alarm.cause?.name,
        "remainingS" to alarm.remainingS(now()),
        "countdownS" to (CrashAlarm.COUNTDOWN_MS / 1000).toInt(),
        "startedAtUtcMs" to (if (alarm.phase == CrashAlarm.Phase.IDLE) null else startedUtcMs),
        "endedAtUtcMs" to endedUtcMs,
        "endReason" to alarm.endReason?.name,
        "sentTo" to alarm.sentTo,
        "failed" to alarm.failed,
        "recipients" to lastRecipients.size,
        "message" to lastMessage,
        "armed" to armed,
        "rideId" to armedRideId,
    )

    // ------------------------------------------------------------------------------------------------ loop

    private fun ensureLoop() {
        if (looping) return
        looping = true
        handler.post(loop)
    }

    private val loop = object : Runnable {
        override fun run() {
            try {
                step()
            } catch (e: Exception) {
                log("crash_alarm_error", rideId(), mapOf("error" to e.toString()))
            }
            if (armed || alarm.active) {
                handler.postDelayed(this, if (alarm.active) 250 else 1_000)
            } else {
                looping = false
            }
        }
    }

    private fun input(): CrashAlarm.CrashInput? {
        if (!armed) return null
        val s = crashStatus() ?: return null
        return CrashAlarm.CrashInput(s.state.name.let { it == "COUNTDOWN" || it == "ALERT" }, s.event?.tNs, s.state.name)
    }

    private fun step() {
        apply(alarm.tick(now(), input()))
        val r = alarm.remainingS(now())
        if (r != publishedRemaining) {
            publishedRemaining = r
            publish()
        }
    }

    // ------------------------------------------------------------------------------------------------ actions

    private fun apply(actions: List<Action>) {
        if (actions.isEmpty()) return
        for (a in actions) {
            when (a) {
                is Action.StartAlarm -> onStart(a)
                is Action.StopAlarm -> onStop(a.reason)
                Action.SendSos -> sendSos()
                Action.SendAllClear -> followUp("sos_all_clear", SosMessage.allClear(config.riderName, System.currentTimeMillis(), TimeZone.getDefault().id))
                Action.SendMovingAgain -> followUp(
                    "sos_moving_again",
                    SosMessage.movingAgain(config.riderName, System.currentTimeMillis(), TimeZone.getDefault().id, location()),
                )
                Action.Silence -> {
                    effects.stopSoundAndVibration()
                    log("crash_alarm_silenced", rideId(), emptyMap())
                }
            }
        }
        publish()
    }

    private fun onStart(a: Action.StartAlarm) {
        config = sos.read()
        startedUtcMs = System.currentTimeMillis()
        endedUtcMs = null
        lastRecipients = config.contacts.map { it.phone }
        lastMessage = null
        val ev = crashStatus()?.event
        val fields = mapOf(
            "trigger" to ev?.trigger?.name, "peakAccelMps2" to ev?.peakAccelMps2?.let { Math.round(it * 10) / 10.0 }, "saturated" to ev?.saturated,
            "speedBeforeMps" to ev?.speedBeforeMps?.let { Math.round(it * 10) / 10.0 },
            "orientationChangeDeg" to ev?.orientationChangeRad?.let { Math.round(Math.toDegrees(it)) }, "tumbled" to ev?.tumbled,
        )
        rbrEvent("crash_candidate", fields)
        log("crash_candidate", rideId(), fields + mapOf("contacts" to config.contacts.size, "smsPermission" to sms.hasPermission(), "fullScreenIntent" to CrashAlarmEffects.canUseFullScreenIntent(context)))
        startEffects(test = false)
    }

    private fun startEffects(test: Boolean) {
        effects.ensureChannel()
        val fx = effects.startSoundAndVibration()
        notifyCountdown(test)
        log("crash_alarm_started", rideId(), fx + mapOf("test" to test))
        // With the app visible the alarm screen can be opened directly (full-screen intents only take over a locked
        // or off screen); from the background Android may refuse, which is fine: the notification is the way in.
        try {
            context.startActivity(Intent(context, CrashAlarmActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        } catch (e: Exception) {
            log("crash_alarm_activity_not_started", rideId(), mapOf("error" to e.javaClass.simpleName))
        }
    }

    private fun notifyCountdown(test: Boolean) {
        val n = config.contacts.size
        val who = when {
            test -> "Test: nothing will be sent."
            n == 0 -> "No emergency contacts are set up: nobody will be texted."
            sms.canSend() -> "An SOS SMS goes to $n contact${if (n == 1) "" else "s"} when it ends."
            else -> "When it ends, your SMS app opens with the SOS ready to send."
        }
        effects.notify(
            if (test) "Test: crash alarm" else "Crash detected? Are you OK?",
            "$who Hold I'M OK on the alarm screen, or tap I'm OK here.",
            System.currentTimeMillis() + (alarm.remainingS(now()) ?: 0) * 1000L,
            "I'm OK",
            null,
            fullScreen = true,
        )
    }

    private fun onStop(reason: EndReason) {
        endedUtcMs = System.currentTimeMillis()
        effects.stopSoundAndVibration()
        val test = alarm.cause == CrashAlarm.Cause.TEST
        if (!test) rbrEvent("crash_alarm_ended", mapOf("reason" to reason.name))
        log(if (test) "crash_test_ended" else "crash_alarm_ended", rideId(), mapOf("reason" to reason.name, "sentTo" to alarm.sentTo))
        when (reason) {
            EndReason.TEST_COMPLETE -> effects.notify(
                "Test finished: nothing was sent",
                if (config.contacts.isEmpty()) "No emergency contacts are set up yet." else
                    "A real alarm would now ${if (sms.canSend()) "text" else "open your SMS app for"} ${config.contacts.size} contact(s).",
                null, null, null, fullScreen = false,
            )
            else -> effects.cancelNotification()
        }
    }

    /** Countdown over: SMS when allowed, otherwise the composer (a person must press Send). */
    private fun sendSos() {
        config = sos.read()
        val loc = location()
        val text = SosMessage.sos(config.riderName, System.currentTimeMillis(), TimeZone.getDefault().id, loc)
        lastMessage = text
        val numbers = config.contacts.map { it.phone }
        lastRecipients = numbers
        val base = mapOf("contacts" to numbers.size, "location" to (loc?.source ?: "none"), "locationAgeS" to loc?.ageS?.let { Math.round(it) })
        if (!config.consentGranted || numbers.isEmpty()) {
            log("sos_not_sent", rideId(), base + mapOf("reason" to if (numbers.isEmpty()) "no_contacts" else "no_consent"))
            lastRecipients = emptyList() // consent withdrawn mid-ride: not even the composer is offered
            alarm.onSosResult(0, 0, composer = true)
            effects.notify("Crash alarm: no SOS sent", "No emergency contacts with consent are set up in Ride Buddy.", null, "I'm OK", null, fullScreen = true)
            return
        }
        if (!sms.canSend()) {
            log("sos_composer_fallback", rideId(), base + mapOf("reason" to if (!sms.hasTelephony()) "no_telephony" else "no_sms_permission"))
            composerFallback(text, numbers)
            return
        }
        log("sos_sending", rideId(), base)
        sms.send(numbers, text, SMS_TIMEOUT_MS) { r ->
            alarm.onSosResult(r.sent.size, r.failed.size, composer = r.sent.isEmpty())
            if (r.sent.isNotEmpty()) {
                noteSosSent()
                log("sos_sent", rideId(), base + mapOf("sent" to r.sent.size, "failed" to r.failed.size))
                effects.notify(
                    "SOS sent to ${r.sent.size} contact${if (r.sent.size == 1) "" else "s"}",
                    "Sent at ${SosMessage.time(System.currentTimeMillis(), TimeZone.getDefault().id)}" +
                        (if (r.failed.isNotEmpty()) "; ${r.failed.size} failed." else ".") + " Tap I'm OK to tell them you are safe.",
                    null, "I'm OK", if (r.failed.isNotEmpty()) composerIntent(text, r.failed.keys.toList()) else null, fullScreen = true,
                )
            } else {
                log("sos_failed", rideId(), base + mapOf("failed" to r.failed.values.toList()))
                composerFallback(text, numbers)
            }
            publish()
        }
    }

    private fun composerFallback(text: String, numbers: List<String>) {
        alarm.onSosResult(0, 0, composer = true)
        effects.notify(
            "Crash alarm: SOS not sent automatically",
            "Tap Send SOS SMS: your SMS app opens with the message ready. Someone must press Send.",
            null, "I'm OK", composerIntent(text, numbers), fullScreen = true,
        )
    }

    private fun followUp(event: String, text: String) {
        if (!sms.canSend() || lastRecipients.isEmpty() || alarm.sentTo == 0) {
            log("${event}_skipped", rideId(), mapOf("smsPermission" to sms.hasPermission()))
            return
        }
        lastMessage = text
        log(event, rideId(), mapOf("contacts" to lastRecipients.size))
        sms.send(lastRecipients, text, SMS_TIMEOUT_MS) { r -> log("${event}_result", rideId(), mapOf("sent" to r.sent.size, "failed" to r.failed.size)) }
    }

    /** The composer intent for the alarm screen's "Open SMS app" button (null when there is nothing to send). */
    fun composerForScreen(): Intent? {
        val text = lastMessage ?: return null
        if (lastRecipients.isEmpty()) return null
        return composerIntent(text, lastRecipients)
    }

    private fun composerIntent(text: String, numbers: List<String>): Intent =
        Intent(Intent.ACTION_SENDTO, Uri.parse(SosMessage.composerUri(numbers))).putExtra("sms_body", text).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    // ------------------------------------------------------------------------------------------------ location

    /** The ride's newest fix; else the phone's last known GPS/network fix (with its age). */
    @SuppressLint("MissingPermission")
    private fun location(): SosLocation? {
        lastLive()?.let { m ->
            val p = m.position
            if (p != null) return SosLocation(p.lat, p.lon, p.hAccM, m.gnss.fixAgeS, "ride")
        }
        if (context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED &&
            context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED
        ) return null
        return try {
            val lm = context.getSystemService(LocationManager::class.java) ?: return null
            val best = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
                .mapNotNull { runCatching { lm.getLastKnownLocation(it) }.getOrNull() }
                .maxByOrNull { it.elapsedRealtimeNanos } ?: return null
            val ageS = (SystemClock.elapsedRealtimeNanos() - best.elapsedRealtimeNanos) / 1e9
            SosLocation(best.latitude, best.longitude, if (best.hasAccuracy()) best.accuracy.toDouble() else null, ageS, "last_known")
        } catch (e: Exception) {
            null
        }
    }

    // ------------------------------------------------------------------------------------------------ out

    private fun publish() {
        val s = state()
        CrashAlarmHub.publish(s)
        try {
            broadcast(s)
        } catch (e: Exception) {
            // no clients
        }
    }

    fun shutdown() {
        effects.stopSoundAndVibration()
        if (alarm.active) log("crash_alarm_lost", rideId(), mapOf("reason" to "service_destroyed", "phase" to alarm.phase.name))
        CrashAlarmHub.detach(this)
    }

    companion object {
        const val SMS_TIMEOUT_MS = 60_000L
    }
}
