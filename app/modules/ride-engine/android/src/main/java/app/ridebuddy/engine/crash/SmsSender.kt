package app.ridebuddy.engine.crash

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.telephony.SmsManager
import android.telephony.SubscriptionManager
import java.util.concurrent.atomic.AtomicInteger

/**
 * Sends the SOS with [SmsManager] (docs/research/engine.md §15.3). Any app holding the runtime permission `SEND_SMS`
 * may send; the default-SMS-app role is only needed to *write* the SMS database. "Sent" here means the radio handed the
 * message to the network (the `sentIntent` result `RESULT_OK`); delivery to the contact's phone is not confirmed.
 *
 * Dual SIM: the default SMS subscription is used ([SmsManager.createForSubscriptionId] never shows the "which SIM?"
 * dialog that `getDefault()` can raise, which nobody could answer from a pocket). With no default set, the system
 * picks SIM slot 0.
 */
class SmsSender(private val context: Context, private val handler: Handler, private val log: (String, Map<String, Any?>) -> Unit) {
    data class Result(val sent: List<String>, val failed: Map<String, Int>)

    fun hasPermission(): Boolean = context.checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED

    fun hasTelephony(): Boolean {
        val pm = context.packageManager
        return if (Build.VERSION.SDK_INT >= 33) pm.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_MESSAGING) else pm.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)
    }

    fun canSend(): Boolean = hasPermission() && hasTelephony()

    @Suppress("DEPRECATION")
    private fun manager(): SmsManager {
        val sub = SubscriptionManager.getDefaultSmsSubscriptionId()
        if (Build.VERSION.SDK_INT >= 31) {
            val base = context.getSystemService(SmsManager::class.java) ?: throw IllegalStateException("no SmsManager")
            return if (sub != SubscriptionManager.INVALID_SUBSCRIPTION_ID) base.createForSubscriptionId(sub) else base
        }
        return if (sub != SubscriptionManager.INVALID_SUBSCRIPTION_ID) SmsManager.getSmsManagerForSubscriptionId(sub) else SmsManager.getDefault()
    }

    /**
     * Sends [text] to every number (multipart when longer than one SMS) and calls [done] on [handler] once every part
     * reported back or after [timeoutMs] (parts without a report count as failed, code -2).
     */
    @SuppressLint("MissingPermission", "UnspecifiedRegisterReceiverFlag")
    fun send(numbers: List<String>, text: String, timeoutMs: Long, done: (Result) -> Unit) {
        val action = "${context.packageName}.ridebuddy.SMS_SENT.${SEQ.incrementAndGet()}.${System.nanoTime()}"
        val sm = try {
            manager()
        } catch (e: Exception) {
            log("sms_manager_unavailable", mapOf("error" to e.toString()))
            handler.post { done(Result(emptyList(), numbers.associateWith { -3 })) }
            return
        }
        val parts = sm.divideMessage(text)
        val expected = HashMap<String, Int>() // number -> parts still outstanding
        val codes = HashMap<String, Int>() // number -> first failure code
        var finished = false
        lateinit var receiver: BroadcastReceiver
        val timeout = Runnable {
            if (!finished) {
                finished = true
                finish(numbers, expected, codes, receiver, done, timedOut = true)
            }
        }
        receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                if (finished) return
                val n = i.getStringExtra(EXTRA_NUMBER) ?: return
                val left = (expected[n] ?: return) - 1
                expected[n] = left
                if (resultCode != Activity.RESULT_OK && n !in codes) codes[n] = resultCode
                if (expected.values.all { it <= 0 }) {
                    finished = true
                    handler.removeCallbacks(timeout)
                    finish(numbers, expected, codes, this, done, timedOut = false)
                }
            }
        }
        val filter = IntentFilter(action)
        if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(receiver, filter, null, handler, Context.RECEIVER_NOT_EXPORTED)
        else context.registerReceiver(receiver, filter, null, handler)
        handler.postDelayed(timeout, timeoutMs)
        for ((idx, n) in numbers.withIndex()) {
            expected[n] = parts.size
            val intents = ArrayList<PendingIntent>()
            for (p in parts.indices) {
                val i = Intent(action).setPackage(context.packageName).putExtra(EXTRA_NUMBER, n)
                intents.add(PendingIntent.getBroadcast(context, REQ_BASE + idx * 64 + p.coerceAtMost(63), i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT))
            }
            try {
                if (parts.size == 1) sm.sendTextMessage(n, null, parts[0], intents[0], null)
                else sm.sendMultipartTextMessage(n, null, parts, intents, null)
                log("sms_queued", mapOf("to" to mask(n), "parts" to parts.size))
            } catch (e: Exception) {
                expected[n] = 0
                codes[n] = -1
                log("sms_send_threw", mapOf("to" to mask(n), "error" to e.toString()))
            }
        }
        if (expected.values.all { it <= 0 } && !finished) {
            finished = true
            handler.removeCallbacks(timeout)
            handler.post { finish(numbers, expected, codes, receiver, done, timedOut = false) }
        }
    }

    private fun finish(numbers: List<String>, expected: Map<String, Int>, codes: MutableMap<String, Int>, r: BroadcastReceiver, done: (Result) -> Unit, timedOut: Boolean) {
        try {
            context.unregisterReceiver(r)
        } catch (e: IllegalArgumentException) {
            // already unregistered
        }
        if (timedOut) for (n in numbers) if ((expected[n] ?: 0) > 0 && n !in codes) codes[n] = -2
        val sent = numbers.filter { it !in codes }
        log("sms_result", mapOf("sent" to sent.size, "failed" to codes.mapKeys { mask(it.key) }, "timedOut" to timedOut))
        done(Result(sent, codes.toMap()))
    }

    companion object {
        private const val EXTRA_NUMBER = "app.ridebuddy.engine.extra.SMS_NUMBER"
        private const val REQ_BASE = 7_000
        private val SEQ = AtomicInteger(0)

        /** Numbers in logs keep only the last 3 digits (engine.log ends up in debug bundles). */
        fun mask(n: String): String = if (n.length <= 3) "***" else "*".repeat(n.length - 3) + n.takeLast(3)
    }
}
