package id.playz.tv.screentime

import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.os.Build
import android.provider.Settings
import android.view.Gravity
import android.view.KeyEvent
import android.view.LayoutInflater
import android.view.View
import android.view.WindowManager
import android.widget.TextView

class LockOverlayManager(private val context: Context) {
    private val wm = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private var overlayView: View? = null
    private var warningView: View? = null

    fun canDrawOverlays(): Boolean = Settings.canDrawOverlays(context)

    fun showLock(tvName: String) {
        if (isPinPromptActive || isSleepBlackoutActive) return
        if (lastLockInteractionAt == 0L) {
            recordLockInteraction()
        }
        hideWarning()
        // 1. Show SYSTEM_ALERT_WINDOW overlay if granted (Play-Store-safe over Netflix/YouTube)
        if (canDrawOverlays() && overlayView == null) {
            try {
                val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                } else {
                    @Suppress("DEPRECATION")
                    WindowManager.LayoutParams.TYPE_SYSTEM_ALERT
                }
                val params = WindowManager.LayoutParams(
                    WindowManager.LayoutParams.MATCH_PARENT,
                    WindowManager.LayoutParams.MATCH_PARENT,
                    type,
                    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                        WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
                        WindowManager.LayoutParams.FLAG_FULLSCREEN,
                    PixelFormat.TRANSLUCENT
                )
                val view = LayoutInflater.from(context).inflate(R.layout.overlay_lock, null)
                view.findViewById<TextView>(R.id.txtOverlaySub)?.text =
                    "$tvName is paused. Ask a parent if you need more time."
                @Suppress("DEPRECATION")
                view.systemUiVisibility = (
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                        View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                        View.SYSTEM_UI_FLAG_FULLSCREEN or
                        View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                        View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    )
                val askBtn = view.findViewById<android.widget.Button>(R.id.btnOverlayAskMoreTime)
                askBtn?.setOnClickListener {
                    recordLockInteraction()
                    val token = StateStore(context).deviceToken ?: return@setOnClickListener
                    askBtn.isEnabled = false
                    askBtn.text = "Sending…"
                    Thread {
                        val ok = try { TvApiClient().requestMoreTime(token, 15) } catch (_: Exception) { false }
                        view.post {
                            askBtn.text = if (ok) "Sent to Parent ✓" else "Try again later"
                            view.postDelayed({
                                askBtn.isEnabled = true
                                askBtn.text = "Ask for 15 min"
                            }, 60_000L)
                        }
                    }.start()
                }
                val pinBtn = view.findViewById<android.widget.Button>(R.id.btnOverlayPinUnlock)
                pinBtn?.setOnClickListener {
                    recordLockInteraction()
                    isPinPromptActive = true
                    removeOverlayViewOnly()
                    bringLockActivityToFront(tvName, openPin = true)
                }
                if (askBtn != null) {
                    askBtn.requestFocus()
                } else if (pinBtn != null) {
                    pinBtn.requestFocus()
                } else {
                    view.isFocusableInTouchMode = true
                    view.requestFocus()
                }
                view.setOnKeyListener { _, keyCode, _ ->
                    recordLockInteraction()
                    when (keyCode) {
                        KeyEvent.KEYCODE_BACK,
                        KeyEvent.KEYCODE_HOME,
                        KeyEvent.KEYCODE_APP_SWITCH,
                        KeyEvent.KEYCODE_MENU -> true
                        else -> false
                    }
                }
                view.setOnClickListener {
                    recordLockInteraction()
                    bringLockActivityToFront(tvName)
                }
                wm.addView(view, params)
                overlayView = view
            } catch (_: Exception) {
            }
        }

        // 2. Also pin LockActivity to foreground
        bringLockActivityToFront(tvName)
    }

    private fun removeOverlayViewOnly() {
        overlayView?.let { view ->
            try {
                wm.removeView(view)
            } catch (_: Exception) {
            }
            overlayView = null
        }
    }

    fun bringLockActivityToFront(tvName: String, openPin: Boolean = false) {
        val intent = Intent(context, LockActivity::class.java).apply {
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            )
            putExtra("tv_name", tvName)
            putExtra("open_pin", openPin)
        }
        try {
            context.startActivity(intent)
        } catch (_: Exception) {
        }
    }

    fun showWarning(remainingSeconds: Int, urgent: Boolean) {
        if (!canDrawOverlays()) return
        val mins = remainingSeconds / 60
        val secs = remainingSeconds % 60
        val timeText = String.format("%02d:%02d", mins, secs)
        val label = if (urgent) {
            "Locking in $timeText"
        } else {
            timeText
        }

        if (warningView == null) {
            try {
                val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                } else {
                    @Suppress("DEPRECATION")
                    WindowManager.LayoutParams.TYPE_SYSTEM_ALERT
                }
                val params = WindowManager.LayoutParams(
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    type,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                        WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                    PixelFormat.TRANSLUCENT
                ).apply {
                    gravity = Gravity.TOP or Gravity.END
                    x = 28
                    y = 36
                }
                val view = LayoutInflater.from(context).inflate(R.layout.overlay_warning, null)
                wm.addView(view, params)
                warningView = view
            } catch (_: Exception) {
                return
            }
        }

        warningView?.let { v ->
            v.setBackgroundResource(if (urgent) R.drawable.bg_warning_urgent else R.drawable.bg_warning_amber)
            v.findViewById<TextView>(R.id.txtWarningLabel)?.text = label
            v.findViewById<CountdownRingView>(R.id.ringWarningCountdown)?.setProgress(remainingSeconds / 120f)
            // Gentle visual pulse during the final 10 seconds
            if (remainingSeconds <= 10) {
                v.alpha = if (remainingSeconds % 2 == 0) 1.0f else 0.72f
            } else {
                v.alpha = 1.0f
            }
        }
    }

    fun hideWarning() {
        warningView?.let { view ->
            try {
                wm.removeView(view)
            } catch (_: Exception) {
            }
            warningView = null
        }
    }

    fun showSleepBlackout(tvName: String) {
        isSleepBlackoutActive = true
        hideWarning()
        if (canDrawOverlays()) {
            removeOverlayViewOnly()
            try {
                val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                } else {
                    @Suppress("DEPRECATION")
                    WindowManager.LayoutParams.TYPE_SYSTEM_ALERT
                }
                val params = WindowManager.LayoutParams(
                    WindowManager.LayoutParams.MATCH_PARENT,
                    WindowManager.LayoutParams.MATCH_PARENT,
                    type,
                    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                        WindowManager.LayoutParams.FLAG_FULLSCREEN,
                    PixelFormat.OPAQUE
                ).apply {
                    screenBrightness = 0f
                }
                val blackView = View(context).apply {
                    setBackgroundColor(0xFF000000.toInt())
                    isFocusableInTouchMode = true
                    requestFocus()
                    setOnClickListener {
                        isSleepBlackoutActive = false
                        recordLockInteraction()
                        removeOverlayViewOnly()
                        showLock(tvName)
                    }
                    setOnKeyListener { _, _, _ ->
                        isSleepBlackoutActive = false
                        recordLockInteraction()
                        removeOverlayViewOnly()
                        showLock(tvName)
                        true
                    }
                }
                wm.addView(blackView, params)
                overlayView = blackView
                return
            } catch (_: Exception) {
            }
        }
        isSleepBlackoutActive = false
        showLock(tvName)
    }

    fun hideLock() {
        isPinPromptActive = false
        isSleepBlackoutActive = false
        lastLockInteractionAt = 0L
        removeOverlayViewOnly()
        context.sendBroadcast(Intent(ACTION_UNLOCKED).setPackage(context.packageName))
    }

    companion object {
        const val ACTION_UNLOCKED = "id.playz.tv.screentime.ACTION_UNLOCKED"
        @Volatile
        var isPinPromptActive = false
        @Volatile
        var isSleepBlackoutActive = false
        @Volatile
        var lastLockInteractionAt = 0L

        fun recordLockInteraction() {
            lastLockInteractionAt = System.currentTimeMillis()
        }
    }
}
