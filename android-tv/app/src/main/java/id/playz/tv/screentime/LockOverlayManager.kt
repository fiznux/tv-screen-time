package id.playz.tv.screentime

import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.os.Build
import android.provider.Settings
import android.view.KeyEvent
import android.view.LayoutInflater
import android.view.View
import android.view.WindowManager
import android.widget.TextView

class LockOverlayManager(private val context: Context) {
    private val wm = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private var overlayView: View? = null

    fun canDrawOverlays(): Boolean = Settings.canDrawOverlays(context)

    fun showLock(tvName: String) {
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
                    "$tvName is locked. Unlock from your phone at tv.playz.id."
                @Suppress("DEPRECATION")
                view.systemUiVisibility = (
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                        View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                        View.SYSTEM_UI_FLAG_FULLSCREEN or
                        View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                        View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    )
                view.isFocusableInTouchMode = true
                view.requestFocus()
                view.setOnKeyListener { _, keyCode, _ ->
                    when (keyCode) {
                        KeyEvent.KEYCODE_BACK,
                        KeyEvent.KEYCODE_HOME,
                        KeyEvent.KEYCODE_APP_SWITCH,
                        KeyEvent.KEYCODE_MENU,
                        KeyEvent.KEYCODE_VOLUME_UP,
                        KeyEvent.KEYCODE_VOLUME_DOWN,
                        KeyEvent.KEYCODE_VOLUME_MUTE -> true
                        else -> false
                    }
                }
                wm.addView(view, params)
                overlayView = view
            } catch (_: Exception) {
            }
        }

        // 2. Also pin LockActivity to foreground
        bringLockActivityToFront(tvName)
    }

    fun bringLockActivityToFront(tvName: String) {
        val intent = Intent(context, LockActivity::class.java).apply {
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            )
            putExtra("tv_name", tvName)
        }
        try {
            context.startActivity(intent)
        } catch (_: Exception) {
        }
    }

    fun hideLock() {
        overlayView?.let { view ->
            try {
                wm.removeView(view)
            } catch (_: Exception) {
            }
            overlayView = null
        }
        context.sendBroadcast(Intent(ACTION_UNLOCKED).setPackage(context.packageName))
    }

    companion object {
        const val ACTION_UNLOCKED = "id.playz.tv.screentime.ACTION_UNLOCKED"
    }
}
