package id.playz.tv.screentime

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.app.UiModeManager
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.Executors

class ScreenTimeService : Service() {
    private lateinit var store: StateStore
    private lateinit var overlay: LockOverlayManager
    private val api = TvApiClient()
    private val executor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private var webSocket: WebSocket? = null
    private var isRunning = false
    private var wsConnected = false
    private var lastChimedSecond = -1
    private var toneGenerator: ToneGenerator? = null
    private var lastAppliedMute: Boolean? = null
    private var lastUsageUploadMs = 0L

    private val screenWakeReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (!isRunning) return
            val action = intent?.action
            var state = store.loadState()
            if (action == Intent.ACTION_SCREEN_OFF) {
                if (!state.isLocked && !state.isPaused && state.remainingSeconds > 0) {
                    state = state.copy(autoPaused = true, timerEndsAt = 0L)
                    store.saveState(state)
                }
            } else if (action == Intent.ACTION_SCREEN_ON || action == Intent.ACTION_USER_PRESENT) {
                if (!state.isLocked && !state.isPaused && state.autoPaused && state.remainingSeconds > 0) {
                    state = state.copy(
                        autoPaused = false,
                        timerEndsAt = System.currentTimeMillis() + state.remainingSeconds * 1000L
                    )
                    store.saveState(state)
                }
            }
            applyLockState(state)
            webSocket?.let { sendHeartbeat(it) }
        }
    }

    private val tickRunnable = object : Runnable {
        override fun run() {
            if (!isRunning) return
            val state = store.loadState()
            applyLockState(state)
            broadcastUiUpdate(state)
            mainHandler.postDelayed(this, 1000L)
        }
    }

    private val pollFallbackRunnable = object : Runnable {
        override fun run() {
            if (!isRunning) return
            val token = store.deviceToken
            if (token != null && !wsConnected) {
                executor.execute {
                    try {
                        val polled = api.pollState(token)
                        if (polled != null) {
                            val (state, shotId) = polled
                            store.saveState(state)
                            mainHandler.post { applyLockState(state) }
                            if (shotId != null) {
                                mainHandler.post { handleScreenshotRequest(shotId) }
                            }
                        }
                    } catch (_: SecurityException) {
                        store.clearPairing()
                        mainHandler.post {
                            overlay.hideLock()
                            stopSelf()
                        }
                    } catch (_: Exception) {
                    }
                }
            }
            mainHandler.postDelayed(this, 8000L)
        }
    }

    override fun onCreate() {
        super.onCreate()
        store = StateStore(this)
        overlay = LockOverlayManager(this)
        createNotificationChannel()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                101,
                buildNotification("Screen Time Control active"),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(101, buildNotification("Screen Time Control active"))
        }
        isRunning = true

        // Immediately restore persisted lock state after reboot/restart
        applyLockState(store.loadState())
        val wakeFilter = android.content.IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        registerReceiver(screenWakeReceiver, wakeFilter)
        mainHandler.post(tickRunnable)
        mainHandler.post(pollFallbackRunnable)
        connectSocket()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent != null && intent.hasExtra(EXTRA_PROJECTION_CODE)) {
            val resultCode = intent.getIntExtra(EXTRA_PROJECTION_CODE, Int.MIN_VALUE)
            @Suppress("DEPRECATION")
            val projData = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(EXTRA_PROJECTION_DATA, Intent::class.java)
            } else {
                intent.getParcelableExtra(EXTRA_PROJECTION_DATA)
            }
            if (projData != null) {
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        startForeground(
                            101,
                            buildNotification("Screen Time Control active"),
                            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                        )
                    } else {
                        startForeground(101, buildNotification("Screen Time Control active"))
                    }
                    ScreenCaptureManager.setMediaProjection(this, resultCode, projData)
                    broadcastUiUpdate(store.loadState())
                } catch (_: Exception) {
                }
            }
        }
        if (webSocket == null && store.deviceToken != null) {
            connectSocket()
        }
        return START_STICKY
    }

    private fun connectSocket() {
        val token = store.deviceToken ?: return
        webSocket?.close(1000, null)
        webSocket = api.connectWebSocket(token, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                wsConnected = true
                sendHeartbeat(webSocket)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                try {
                    val obj = JSONObject(text)
                    when (obj.optString("type")) {
                        "state" -> {
                            val next = TvApiClient.parseState(obj)
                            store.saveState(next)
                            mainHandler.post {
                                applyLockState(next)
                                broadcastUiUpdate(next)
                            }
                        }
                        "unpaired" -> {
                            store.clearPairing()
                            mainHandler.post { overlay.hideLock() }
                            stopSelf()
                        }
                        "take_screenshot" -> {
                            val reqId = obj.optString("requestId", "")
                            mainHandler.post { handleScreenshotRequest(reqId) }
                        }
                        "sleep_tv" -> {
                            mainHandler.post {
                                performTvSleep(store.loadState().tvName)
                            }
                        }
                    }
                } catch (_: Exception) {
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                wsConnected = false
                scheduleReconnect()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                wsConnected = false
                scheduleReconnect()
            }
        })
    }

    private fun handleScreenshotRequest(requestId: String) {
        val token = store.deviceToken ?: return
        ScreenCaptureManager.captureScreenshot(this) { dataUrl, error ->
            executor.execute {
                api.uploadScreenshot(token, requestId, dataUrl, error)
            }
        }
    }

    private fun sendHeartbeat(ws: WebSocket) {
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        val isAwake = pm.isInteractive
        val mode = if (BuildConfig.ENABLE_ACCESSIBILITY_SERVICE) "overlay+accessibility" else "overlay"
        val msg = JSONObject()
            .put("type", "heartbeat")
            .put("isAwake", isAwake)
            .put("enforcementMode", mode)
            .toString()
        ws.send(msg)
        maybeUploadAppUsage(isAwake)
    }

    private fun maybeUploadAppUsage(isAwake: Boolean) {
        if (!isAwake) return
        val token = store.deviceToken ?: return
        val now = System.currentTimeMillis()
        if (now - lastUsageUploadMs < 60_000L) return
        if (!AppUsageTracker.hasUsagePermission(this)) return
        lastUsageUploadMs = now
        executor.execute {
            val apps = AppUsageTracker.getTodayUsage(this)
            if (apps.isNotEmpty()) {
                api.uploadAppUsage(token, AppUsageTracker.getTodayDateString(), apps)
            }
        }
    }

    private fun scheduleReconnect() {
        if (!isRunning || store.deviceToken == null) return
        mainHandler.postDelayed({ connectSocket() }, 4000L)
    }

    private fun isTelevisionDevice(): Boolean {
        val uiMode = getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager
        return uiMode?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION
    }

    private fun performTvSleep(tvName: String) {
        val slept = ScreenCaptureManager.accessibilitySleepProvider?.invoke() == true
        if (!slept) {
            overlay.showSleepBlackout(tvName)
        }
    }

    private fun applyLockState(state: TvLockState) {
        applyMuteState(state.isMuted)
        val hasAppRules = state.guardSettingsApps || state.blockedApps.isNotEmpty() || state.appLimits.isNotEmpty()
        val fgBlocked = !state.isLocked && hasAppRules &&
            AppUsageTracker.isPackageBlockedNow(this, state, AppUsageTracker.getForegroundPackage(this))
        if (state.isLocked || fgBlocked) {
            lastChimedSecond = -1
            overlay.showLock(state.tvName)
            if (state.isLocked &&
                isTelevisionDevice() &&
                !LockOverlayManager.isSleepBlackoutActive &&
                !LockOverlayManager.isPinPromptActive
            ) {
                val lastAt = LockOverlayManager.lastLockInteractionAt
                if (lastAt == 0L) {
                    LockOverlayManager.recordLockInteraction()
                } else if (System.currentTimeMillis() - lastAt >= LOCK_INACTIVITY_SLEEP_MS) {
                    performTvSleep(state.tvName)
                }
            }
        } else {
            overlay.hideLock()
            if (!state.isPaused && state.remainingSeconds in 1..120) {
                overlay.showWarning(state.remainingSeconds, state.remainingSeconds <= 30)
                maybePlayCountdownChime(state.remainingSeconds)
            } else {
                overlay.hideWarning()
            }
        }
    }

    private fun applyMuteState(muted: Boolean) {
        if (lastAppliedMute == muted) return
        lastAppliedMute = muted
        try {
            val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.adjustStreamVolume(
                    AudioManager.STREAM_MUSIC,
                    if (muted) AudioManager.ADJUST_MUTE else AudioManager.ADJUST_UNMUTE,
                    0
                )
            } else {
                @Suppress("DEPRECATION")
                am.setStreamMute(AudioManager.STREAM_MUSIC, muted)
            }
        } catch (_: Exception) {
        }
    }

    private fun maybePlayCountdownChime(remainingSeconds: Int) {
        if (remainingSeconds != 60 && remainingSeconds != 10) return
        if (lastChimedSecond == remainingSeconds) return
        lastChimedSecond = remainingSeconds
        try {
            if (toneGenerator == null) {
                toneGenerator = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 45)
            }
            val tone = if (remainingSeconds == 60) ToneGenerator.TONE_PROP_BEEP2 else ToneGenerator.TONE_PROP_BEEP
            toneGenerator?.startTone(tone, 260)
        } catch (_: Exception) {
        }
    }

    private fun broadcastUiUpdate(state: TvLockState) {
        val i = Intent(ACTION_STATE_UPDATE).setPackage(packageName).apply {
            putExtra("is_locked", state.isLocked)
            putExtra("is_paused", state.isPaused)
            putExtra("remaining_seconds", state.remainingSeconds)
            putExtra("tv_name", state.tvName)
            putExtra("ws_connected", wsConnected)
        }
        sendBroadcast(i)
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel("screentime_fg", "Screen Time Control", NotificationManager.IMPORTANCE_LOW)
            getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
        }
    }

    private fun buildNotification(text: String): Notification {
        return NotificationCompat.Builder(this, "screentime_fg")
            .setContentTitle("Screen Time Control")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_lock_idle_lock)
            .setOngoing(true)
            .build()
    }

    override fun onDestroy() {
        isRunning = false
        try {
            unregisterReceiver(screenWakeReceiver)
        } catch (_: Exception) {
        }
        mainHandler.removeCallbacksAndMessages(null)
        webSocket?.close(1000, null)
        toneGenerator?.release()
        toneGenerator = null
        overlay.hideWarning()
        overlay.hideLock()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val ACTION_STATE_UPDATE = "id.playz.tv.screentime.STATE_UPDATE"
        const val EXTRA_PROJECTION_CODE = "projection_result_code"
        const val EXTRA_PROJECTION_DATA = "projection_result_data"
        private const val LOCK_INACTIVITY_SLEEP_MS = 15 * 60_000L
    }
}
