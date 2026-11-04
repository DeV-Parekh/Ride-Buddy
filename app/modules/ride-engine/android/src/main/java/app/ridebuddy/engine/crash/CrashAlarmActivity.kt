package app.ridebuddy.engine.crash

import android.app.Activity
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import app.ridebuddy.engine.logic.int
import app.ridebuddy.engine.logic.str
import kotlinx.serialization.json.JsonObject

/**
 * The full-screen crash alarm (runs in `:engine`, framework views only, research R6). Shown over the lock screen
 * (`showWhenLocked`, `turnScreenOn`) by the alarm notification's full-screen intent, or opened directly while the app is
 * visible. "I'M OK" needs a **1.2 s hold**: a pocket or a gloved brush cannot cancel an SOS by accident, a
 * rider can. It renders [CrashAlarmHub.state] and never decides anything itself.
 */
class CrashAlarmActivity : Activity() {
    private lateinit var title: TextView
    private lateinit var big: TextView
    private lateinit var body: TextView
    private lateinit var ok: Button
    private lateinit var sms: Button
    private lateinit var close: Button
    private val listener: (JsonObject) -> Unit = { render(it) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setContentView(build())
    }

    override fun onStart() {
        super.onStart()
        CrashAlarmHub.addListener(listener)
        val s = CrashAlarmHub.state
        if (s == null) finish() else render(s)
    }

    override fun onStop() {
        CrashAlarmHub.removeListener(listener)
        super.onStop()
    }

    @Deprecated("Back must not dismiss a running alarm by accident")
    override fun onBackPressed() {
        val phase = CrashAlarmHub.state?.str("phase")
        if (phase == "COUNTDOWN") {
            Toast.makeText(this, "Hold I'M OK to cancel the alarm", Toast.LENGTH_SHORT).show()
            return
        }
        @Suppress("DEPRECATION")
        super.onBackPressed()
    }

    private companion object {
        const val HOLD_MS = 1_200L
    }

    private fun dp(v: Float): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, resources.displayMetrics).toInt()

    private fun text(sizeSp: Float, bold: Boolean = false, color: Int = Color.WHITE) = TextView(this).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
        setTextColor(color)
        gravity = Gravity.CENTER
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

    private fun button(label: String, bg: Int, fg: Int, heightDp: Float) = Button(this).apply {
        text = label
        setTextColor(fg)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, if (heightDp > 100) 30f else 18f)
        typeface = Typeface.DEFAULT_BOLD
        isAllCaps = false
        background = GradientDrawable().apply {
            setColor(bg)
            cornerRadius = dp(10f).toFloat()
        }
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(heightDp)).apply { topMargin = dp(14f) }
    }

    private fun build(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.rgb(0x17, 0x0B, 0x0B))
            setPadding(dp(24f), dp(40f), dp(24f), dp(32f))
        }
        title = text(26f, bold = true)
        big = text(96f, bold = true, color = Color.rgb(0xFF, 0xC8, 0x3D))
        body = text(18f, color = Color.rgb(0xF2, 0xE6, 0xE6))
        ok = button("Hold: I'M OK", Color.rgb(0x2E, 0xC2, 0x7E), Color.BLACK, 140f).apply {
            contentDescription = "I'm OK. Press and hold to cancel the alarm."
            val done = Runnable {
                performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
                if (!CrashAlarmHub.userOk("screen")) finish()
            }
            // A 1.2 s hold on the screen (a pocket or a gloved brush rarely holds that long); accessibility services
            // use the long-click action instead.
            setOnTouchListener { v, e ->
                when (e.actionMasked) {
                    android.view.MotionEvent.ACTION_DOWN -> {
                        v.isPressed = true
                        v.postDelayed(done, HOLD_MS)
                    }
                    android.view.MotionEvent.ACTION_UP, android.view.MotionEvent.ACTION_CANCEL -> {
                        v.isPressed = false
                        if (v.removeCallbacks(done) && e.actionMasked == android.view.MotionEvent.ACTION_UP) {
                            Toast.makeText(this@CrashAlarmActivity, "Keep holding to cancel", Toast.LENGTH_SHORT).show()
                        }
                    }
                }
                true
            }
            setOnLongClickListener {
                done.run()
                true
            }
        }
        sms = button("Open SMS app with the SOS", Color.rgb(0xFF, 0xC8, 0x3D), Color.BLACK, 64f).apply {
            setOnClickListener {
                val i = CrashAlarmHub.controller?.composerForScreen()
                if (i == null) {
                    Toast.makeText(this@CrashAlarmActivity, "No emergency contacts set up", Toast.LENGTH_SHORT).show()
                } else {
                    try {
                        startActivity(i)
                    } catch (e: Exception) {
                        Toast.makeText(this@CrashAlarmActivity, "No SMS app found", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        }
        close = button("Close", Color.rgb(0x3A, 0x2C, 0x2C), Color.WHITE, 56f).apply { setOnClickListener { finish() } }
        root.addView(title)
        root.addView(big)
        root.addView(body)
        root.addView(ok)
        root.addView(sms)
        root.addView(close)
        return root
    }

    private fun render(s: JsonObject) {
        val phase = s.str("phase")
        val test = s.str("cause") == "TEST"
        val sent = s.int("sentTo") ?: 0
        val recipients = s.int("recipients") ?: 0
        ok.visibility = View.GONE
        sms.visibility = View.GONE
        close.visibility = View.GONE
        when (phase) {
            "COUNTDOWN" -> {
                title.text = if (test) "TEST ALARM" else "CRASH DETECTED?"
                big.text = (s.int("remainingS") ?: 0).toString()
                body.text = when {
                    test -> "This is a test. Nothing will be sent. Hold the green button to stop it."
                    recipients == 0 -> "No emergency contacts are set up, so nobody will be texted. Hold the green button if you are OK."
                    else -> "If you do not answer, Ride Buddy sends an SOS with your location to $recipients contact${if (recipients == 1) "" else "s"}."
                }
                ok.text = "Hold: I'M OK"
                ok.visibility = View.VISIBLE
            }
            "SENDING" -> {
                title.text = "SENDING SOS"
                big.text = "…"
                body.text = "Texting your emergency contacts."
                ok.text = "Hold: I'M OK"
                ok.visibility = View.VISIBLE
            }
            "SENT" -> {
                title.text = "SOS SENT"
                big.text = "$sent"
                body.text = "SOS sent to $sent contact${if (sent == 1) "" else "s"}" +
                    ((s.int("failed") ?: 0).takeIf { it > 0 }?.let { ", $it failed" } ?: "") +
                    ". The network accepted it; delivery is not confirmed. Hold I'M OK to tell them you are safe."
                ok.text = "Hold: I'M OK, tell them"
                ok.visibility = View.VISIBLE
                if ((s.int("failed") ?: 0) > 0) sms.visibility = View.VISIBLE
            }
            "COMPOSER" -> {
                title.text = "SOS NOT SENT"
                big.text = "!"
                body.text = if (recipients == 0) "No emergency contacts are set up." else
                    "Ride Buddy could not text automatically. Open the SMS app: the SOS is ready, someone must press Send."
                ok.text = "Hold: I'M OK"
                ok.visibility = View.VISIBLE
                if (recipients > 0) sms.visibility = View.VISIBLE
            }
            "TEST_DONE" -> {
                title.text = "TEST FINISHED"
                big.text = "✓"
                body.text = "Nothing was sent. A real alarm would now text $recipients contact${if (recipients == 1) "" else "s"}:\n\n" + (s.str("message") ?: "")
                close.visibility = View.VISIBLE
            }
            else -> {
                title.text = if (s.str("endReason") == "RIDING_RESUMED") "RIDING AGAIN" else "ALARM CANCELLED"
                big.text = "✓"
                body.text = when (s.str("endReason")) {
                    "RIDING_RESUMED" -> "You are moving at riding speed again, so the alarm stopped."
                    "USER_OK" -> if (sent > 0) "Glad you are OK. Your contacts are being told." else "Glad you are OK. Nothing was sent."
                    else -> "The alarm stopped."
                }
                close.visibility = View.VISIBLE
            }
        }
    }
}
