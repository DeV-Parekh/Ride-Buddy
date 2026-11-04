package app.ridebuddy.engine.crash

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.Ringtone
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import app.ridebuddy.engine.ipc.Ipc
import app.ridebuddy.engine.service.RideRecordingService

/**
 * What the rider sees, hears and feels during a crash alarm (docs/research/engine.md §15.2):
 * - a `crash_alarm` channel notification (IMPORTANCE_HIGH, CATEGORY_ALARM, public on the lock screen) with a
 *   full-screen intent to [CrashAlarmActivity] and an "I'm OK" action. Android 14+ grants `USE_FULL_SCREEN_INTENT`
 *   only to calling/alarm apps by default; without it ([canUseFullScreenIntent] false) the same notification shows as a
 *   heads-up banner instead of taking over the lock screen, and the sound and vibration still run;
 * - the alarm sound on the **alarm** stream (`USAGE_ALARM`: it plays in silent/vibrate mode; Do Not Disturb lets
 *   alarms through by default), looping, played by the service itself (a channel sound plays only once);
 * - a repeating vibration;
 * - a 60 s screen-on wake lock so the countdown can be read.
 */
class CrashAlarmEffects(private val context: Context) {
    private val nm: NotificationManager? = context.getSystemService(NotificationManager::class.java)
    private var ringtone: Ringtone? = null
    private var vibrating = false
    private var screen: PowerManager.WakeLock? = null

    fun ensureChannel() = ensureChannel(context)

    private fun smallIcon(): Int {
        val id = context.resources.getIdentifier("ic_stat_ride", "drawable", context.packageName)
        return if (id != 0) id else android.R.drawable.stat_sys_warning
    }

    private fun activityIntent(): PendingIntent = PendingIntent.getActivity(
        context, 4301,
        Intent(context, CrashAlarmActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun okIntent(): PendingIntent = PendingIntent.getService(
        context, 4302, Intent(context, RideRecordingService::class.java).setAction(Ipc.ACTION_CRASH_OK),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** Posts or updates the alarm notification. [deadlineUtcMs] non-null shows a count-down chronometer. */
    fun notify(title: String, text: String, deadlineUtcMs: Long?, okLabel: String?, composer: Intent?, fullScreen: Boolean) {
        val b = Notification.Builder(context, CHANNEL)
            .setSmallIcon(smallIcon())
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setCategory(Notification.CATEGORY_ALARM)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(deadlineUtcMs != null)
            .setAutoCancel(deadlineUtcMs == null)
            .setOnlyAlertOnce(true)
            .setContentIntent(activityIntent())
        if (deadlineUtcMs != null) {
            b.setWhen(deadlineUtcMs).setShowWhen(true).setUsesChronometer(true).setChronometerCountDown(true)
        }
        if (fullScreen) b.setFullScreenIntent(activityIntent(), true)
        if (okLabel != null) b.addAction(Notification.Action.Builder(null, okLabel, okIntent()).build())
        if (composer != null) {
            val pi = PendingIntent.getActivity(context, 4303, composer, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            b.addAction(Notification.Action.Builder(null, "Send SOS SMS", pi).build())
        }
        try {
            nm?.notify(NOTIFICATION_ID, b.build())
        } catch (e: SecurityException) {
            // notifications denied: the sound, vibration and (when allowed) the alarm screen still work
        }
    }

    fun cancelNotification() {
        nm?.cancel(NOTIFICATION_ID)
    }

    /** Starts the looping alarm sound and vibration (idempotent). Returns what could be started, for engine.log. */
    fun startSoundAndVibration(): Map<String, Any?> {
        val out = LinkedHashMap<String, Any?>()
        if (ringtone == null) {
            try {
                val uri: Uri? = RingtoneManager.getActualDefaultRingtoneUri(context, RingtoneManager.TYPE_ALARM)
                    ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
                    ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
                val r = uri?.let { RingtoneManager.getRingtone(context, it) }
                if (r != null) {
                    r.audioAttributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()
                    if (Build.VERSION.SDK_INT >= 28) r.isLooping = true
                    r.play()
                    ringtone = r
                }
                out["sound"] = r != null
            } catch (e: Exception) {
                out["sound"] = false
                out["soundError"] = e.toString()
            }
        }
        out["alarmVolume"] = alarmVolume()
        if (!vibrating) {
            try {
                vibrator()?.let {
                    @Suppress("DEPRECATION")
                    it.vibrate(VibrationEffect.createWaveform(longArrayOf(0, 900, 500), 0), AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build())
                    vibrating = true
                }
            } catch (e: Exception) {
                out["vibrationError"] = e.toString()
            }
            out["vibration"] = vibrating
        }
        try {
            if (screen == null) {
                @Suppress("DEPRECATION")
                screen = context.getSystemService(PowerManager::class.java)
                    ?.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP, "RideBuddy:crashAlarm")
                    ?.apply {
                        setReferenceCounted(false)
                        acquire(60_000)
                    }
            }
        } catch (e: Exception) {
            out["screenWakeError"] = e.toString()
        }
        return out
    }

    fun stopSoundAndVibration() {
        try {
            ringtone?.stop()
        } catch (e: Exception) {
            // already stopped
        }
        ringtone = null
        if (vibrating) {
            try {
                vibrator()?.cancel()
            } catch (e: Exception) {
                // no vibrator
            }
            vibrating = false
        }
        try {
            screen?.takeIf { it.isHeld }?.release()
        } catch (e: Exception) {
            // released
        }
        screen = null
    }

    private fun vibrator(): Vibrator? =
        if (Build.VERSION.SDK_INT >= 31) context.getSystemService(VibratorManager::class.java)?.defaultVibrator
        else @Suppress("DEPRECATION") context.getSystemService(Vibrator::class.java)

    private fun alarmVolume(): Int? = try {
        context.getSystemService(AudioManager::class.java)?.getStreamVolume(AudioManager.STREAM_ALARM)
    } catch (e: Exception) {
        null
    }

    companion object {
        const val CHANNEL = "crash_alarm"
        const val NOTIFICATION_ID = 4206

        fun ensureChannel(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            if (nm.getNotificationChannel(CHANNEL) != null) return
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, "Crash alarm", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "The 30-second alarm after a possible crash, before an SOS SMS is sent"
                    setSound(null, null) // the service plays a looping alarm itself
                    enableVibration(false)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                    setShowBadge(false)
                },
            )
        }

        /** Android 14+: may this app show full-screen intents (alarm over the lock screen)? Always true below 34. */
        fun canUseFullScreenIntent(context: Context): Boolean =
            if (Build.VERSION.SDK_INT >= 34) context.getSystemService(NotificationManager::class.java)?.canUseFullScreenIntent() ?: false else true

        /** Is the crash alarm channel (and the app's notifications) switched on? */
        fun channelEnabled(context: Context): Boolean {
            val nm = context.getSystemService(NotificationManager::class.java) ?: return false
            if (!nm.areNotificationsEnabled()) return false
            val ch = nm.getNotificationChannel(CHANNEL) ?: return true // created on first alarm, enabled by default
            return ch.importance != NotificationManager.IMPORTANCE_NONE
        }

        fun alarmVolumeOf(context: Context): Map<String, Int?> = try {
            val am = context.getSystemService(AudioManager::class.java)
            mapOf("volume" to am?.getStreamVolume(AudioManager.STREAM_ALARM), "max" to am?.getStreamMaxVolume(AudioManager.STREAM_ALARM))
        } catch (e: Exception) {
            mapOf("volume" to null, "max" to null)
        }
    }
}
