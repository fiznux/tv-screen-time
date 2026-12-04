package id.playz.tv.screentime

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.KeyEvent
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class LockActivity : AppCompatActivity() {
    private lateinit var store: StateStore

    private val unlockReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            dismissToBackground()
        }
    }

    private fun dismissToBackground() {
        moveTaskToBack(true)
        finish()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
                WindowManager.LayoutParams.FLAG_FULLSCREEN
        )
        setContentView(R.layout.activity_lock)
        enableImmersiveLockMode()

        store = StateStore(this)
        val tvName = intent.getStringExtra("tv_name") ?: store.loadState().tvName
        findViewById<TextView>(R.id.txtLockTvName).text = tvName

        findViewById<Button>(R.id.btnParentPinUnlock)?.setOnClickListener {
            showPinUnlockDialog()
        }

        val askBtn = findViewById<Button>(R.id.btnAskMoreTime)
        askBtn?.setOnClickListener {
            val token = store.deviceToken ?: return@setOnClickListener
            askBtn.isEnabled = false
            askBtn.text = "Sending…"
            Thread {
                val ok = try { TvApiClient().requestMoreTime(token, 15) } catch (_: Exception) { false }
                runOnUiThread {
                    askBtn.text = if (ok) "Sent to Parent ✓" else "Try again later"
                    askBtn.postDelayed({
                        askBtn.isEnabled = true
                        askBtn.text = "Ask for 15 min"
                    }, 60_000L)
                }
            }.start()
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // Intentionally blocked while device is locked
            }
        })

        val filter = IntentFilter(LockOverlayManager.ACTION_UNLOCKED)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(unlockReceiver, filter, RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(unlockReceiver, filter)
        }

        if (intent.getBooleanExtra("open_pin", false)) {
            showPinUnlockDialog()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.getBooleanExtra("open_pin", false)) {
            showPinUnlockDialog()
        }
    }

    private fun showPinUnlockDialog() {
        LockOverlayManager.isPinPromptActive = true
        val input = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
            hint = "4-digit PIN"
        }
        AlertDialog.Builder(this)
            .setTitle("Parent Offline Unlock")
            .setMessage("Enter your 4-digit household emergency PIN:")
            .setView(input)
            .setPositiveButton("Unlock") { _, _ ->
                val entered = input.text?.toString()?.trim() ?: ""
                val state = store.loadState()
                if (state.parentPin.length != 4) {
                    LockOverlayManager.isPinPromptActive = false
                    Toast.makeText(this, "Offline PIN not set yet — ask a parent to unlock from their phone", Toast.LENGTH_SHORT).show()
                } else if (entered == state.parentPin) {
                    LockOverlayManager.isPinPromptActive = false
                    store.saveState(state.copy(isLocked = false, isPaused = false, remainingSeconds = 0, timerEndsAt = 0L))
                    LockOverlayManager(this).hideLock()
                    dismissToBackground()
                } else {
                    LockOverlayManager.isPinPromptActive = false
                    Toast.makeText(this, "Incorrect PIN", Toast.LENGTH_SHORT).show()
                }
            }
            .setNegativeButton("Cancel") { _, _ ->
                LockOverlayManager.isPinPromptActive = false
            }
            .setOnCancelListener {
                LockOverlayManager.isPinPromptActive = false
            }
            .show()
    }

    private fun enableImmersiveLockMode() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (store.loadState().isLocked) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_BACK,
                KeyEvent.KEYCODE_HOME,
                KeyEvent.KEYCODE_APP_SWITCH,
                KeyEvent.KEYCODE_MENU,
                KeyEvent.KEYCODE_SEARCH,
                KeyEvent.KEYCODE_VOLUME_UP,
                KeyEvent.KEYCODE_VOLUME_DOWN,
                KeyEvent.KEYCODE_VOLUME_MUTE,
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            enableImmersiveLockMode()
        } else {
            val state = store.loadState()
            if (state.isLocked) {
                LockOverlayManager(this).bringLockActivityToFront(state.tvName)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        enableImmersiveLockMode()
        if (!store.loadState().isLocked) {
            dismissToBackground()
        }
    }

    override fun onStop() {
        super.onStop()
        val state = store.loadState()
        if (state.isLocked) {
            LockOverlayManager.isPinPromptActive = false
            LockOverlayManager(this).bringLockActivityToFront(state.tvName)
        }
    }

    override fun onDestroy() {
        try {
            unregisterReceiver(unlockReceiver)
        } catch (_: Exception) {
        }
        super.onDestroy()
    }
}
