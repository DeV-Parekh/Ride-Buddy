package app.ridebuddy.engine.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import app.ridebuddy.core.model.GnssStatus
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.engine.ipc.Ipc
import app.ridebuddy.engine.logic.EngineState

/**
 * Notifications (PHASE2_PLAN §1.7): the silent ongoing ride notification (`ride_recording`, LOW) with Pause/Resume and
 * Open — Stop is only in the app (long press) so a pocket cannot end a ride — and high-priority alerts (`ride_alerts`)
 * such as "recording interrupted — tap to resume". Framework `Notification.Builder` only (research R6).
 */
class RideNotification(private val context: Context) {
    private val nm: NotificationManager? = context.getSystemService(NotificationManager::class.java)

    fun ensureChannels() {
        val m = nm ?: return
        m.createNotificationChannel(
            NotificationChannel(CHANNEL_RECORDING, "Ride recording", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Shown while a ride is being recorded"
                setShowBadge(false)
                setSound(null, null)
                enableVibration(false)
            },
        )
        m.createNotificationChannel(
            NotificationChannel(CHANNEL_ALERTS, "Ride alerts", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Recording interrupted, low battery or storage"
            },
        )
    }

    private fun smallIcon(): Int {
        val id = context.resources.getIdentifier("ic_stat_ride", "drawable", context.packageName)
        return if (id != 0) id else android.R.drawable.ic_menu_mylocation
    }

    private fun deepLink(path: String, request: Int): PendingIntent {
        val i = Intent(Intent.ACTION_VIEW, Uri.parse("ridebuddy://$path"))
            .setPackage(context.packageName)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return PendingIntent.getActivity(context, request, i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    private fun serviceAction(action: String, request: Int): PendingIntent =
        PendingIntent.getService(
            context, request, Intent(context, RideRecordingService::class.java).setAction(action),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    /** The ongoing notification text: "Recording · 1:23:45 · 64.2 km · GPS ✓". */
    fun text(state: EngineState, live: LiveMetrics?, metric: Boolean = true): String {
        val label = when (state) {
            EngineState.PAUSED -> "Paused"
            EngineState.RECOVERING -> "Resuming"
            EngineState.STOPPING, EngineState.FINALIZING -> "Analysing your ride"
            else -> "Recording"
        }
        if (live == null) return label
        val s = live.elapsedS.toLong()
        val time = "%d:%02d:%02d".format(s / 3600, (s / 60) % 60, s % 60)
        val dist = live.distanceM.value?.let { if (metric) "%.1f km".format(it / 1000) else "%.1f mi".format(it / 1609.344) } ?: "— km"
        val gps = when (live.gnss.status) {
            GnssStatus.FIX -> "GPS ✓"
            GnssStatus.STALE -> "GPS weak"
            GnssStatus.NO_FIX -> "No GPS"
        }
        return "$label · $time · $dist · $gps"
    }

    fun recording(state: EngineState, live: LiveMetrics?): Notification {
        val b = Notification.Builder(context, CHANNEL_RECORDING)
            .setSmallIcon(smallIcon())
            .setContentTitle("Ride Buddy")
            .setContentText(text(state, live))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setContentIntent(deepLink("ride/live", 1))
        if (android.os.Build.VERSION.SDK_INT >= 31) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        when (state) {
            EngineState.RECORDING ->
                b.addAction(Notification.Action.Builder(null, "Pause", serviceAction(Ipc.ACTION_NOTIF_PAUSE, 2)).build())
            EngineState.PAUSED ->
                b.addAction(Notification.Action.Builder(null, "Resume", serviceAction(Ipc.ACTION_NOTIF_RESUME, 3)).build())
            else -> Unit
        }
        b.addAction(Notification.Action.Builder(null, "Open", deepLink("ride/live", 4)).build())
        return b.build()
    }

    /** Re-posts the ongoing notification (Android 14+ lets users swipe it away while the service keeps running). */
    fun update(state: EngineState, live: LiveMetrics?) {
        try {
            nm?.notify(ID_RECORDING, recording(state, live))
        } catch (e: SecurityException) {
            // POST_NOTIFICATIONS denied: the service runs without a visible status (onboarding explains it)
        }
    }

    fun alert(id: Int, title: String, text: String, path: String) {
        val n = Notification.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(smallIcon())
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setAutoCancel(true)
            .setCategory(Notification.CATEGORY_ERROR)
            .setContentIntent(deepLink(path, 10 + id))
            .build()
        try {
            nm?.notify(id, n)
        } catch (e: SecurityException) {
            // notifications denied
        }
    }

    fun interrupted() = alert(
        ID_INTERRUPTED, "Ride recording was interrupted", "Tap to resume your ride. The part recorded so far is safe.", "ride/recover",
    )

    fun cancel(id: Int) {
        nm?.cancel(id)
    }

    companion object {
        const val CHANNEL_RECORDING = "ride_recording"
        const val CHANNEL_ALERTS = "ride_alerts"
        const val ID_RECORDING = 4201
        const val ID_INTERRUPTED = 4202
        const val ID_BATTERY = 4203
        const val ID_STORAGE = 4204
        const val ID_GPS_RESTORE = 4205
    }
}

/**
 * The recording's partial wake lock (D4, research §4.3): tag `RideBuddy:ride`, not reference counted, 4 h timeout,
 * renewed hourly while recording, released on stop and in `onDestroy`.
 */
class WakeLockHolder(context: Context, private val log: (String, Map<String, Any?>) -> Unit) {
    private val lock: PowerManager.WakeLock? =
        context.getSystemService(PowerManager::class.java)?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "RideBuddy:ride")?.apply {
            setReferenceCounted(false)
        }
    private var acquiredAtMs = 0L

    val held: Boolean get() = lock?.isHeld == true

    fun acquire(nowMs: Long) {
        lock?.acquire(TIMEOUT_MS)
        acquiredAtMs = nowMs
        log("wakelock_acquired", mapOf("timeoutMs" to TIMEOUT_MS))
    }

    /** Renews the lock once an hour has passed since the last acquire. */
    fun renewIfDue(nowMs: Long) {
        if (lock != null && nowMs - acquiredAtMs >= RENEW_MS) acquire(nowMs)
    }

    fun release() {
        if (lock?.isHeld == true) {
            lock.release()
            log("wakelock_released", emptyMap())
        }
    }

    companion object {
        const val TIMEOUT_MS = 4L * 60 * 60 * 1000
        const val RENEW_MS = 60L * 60 * 1000
    }
}
