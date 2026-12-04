package id.playz.tv.screentime

import android.app.UiModeManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {
    private lateinit var store: StateStore
    private val api = TvApiClient()
    private val executor = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())

    private var activeCode: String? = null
    private var activePairSecret: String? = null
    private var pendingPermissionCheck: String? = null
    private var pollingPair = false
    private var forcePermissionsStep = false
    private var lastKnownLocked: Boolean? = null

    private val stateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent == null) return
            val isLocked = intent.getBooleanExtra("is_locked", false)
            val isPaused = intent.getBooleanExtra("is_paused", false)
            val rem = intent.getIntExtra("remaining_seconds", 0)
            val tvName = intent.getStringExtra("tv_name") ?: "TV"
            val wsConnected = intent.getBooleanExtra("ws_connected", false)
            val wasLocked = lastKnownLocked
            lastKnownLocked = isLocked
            updatePairedUi(TvLockState(isLocked, isPaused, rem, 0L, tvName), wsConnected)
            if (wasLocked == true && !isLocked && store.deviceToken != null) {
                moveTaskToBack(true)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        store = StateStore(this)

        findViewById<TextView>(R.id.txtDeviceModeBadge)?.text =
            if (detectDeviceType() == "tv") "ANDROID TV" else "PHONE / TABLET"

        findViewById<Button>(R.id.btnRefreshCode).setOnClickListener { requestNewPairCode() }

        findViewById<Button>(R.id.btnOverlayPermission).setOnClickListener {
            showOverlayDisclosureAndRequest()
        }

        findViewById<Button>(R.id.btnScreenshotPermission).setOnClickListener {
            showScreenshotDisclosureAndRequest()
        }

        val btnA11y = findViewById<Button>(R.id.btnAccessibilityPermission)
        if (BuildConfig.ENABLE_ACCESSIBILITY_SERVICE && (!isTvAccessibilityStub() || isAccessibilityGuardEnabled())) {
            btnA11y.visibility = View.VISIBLE
            btnA11y.setOnClickListener { showAccessibilityDisclosureAndRequest() }
        } else {
            btnA11y.visibility = View.GONE
        }

        val filter = IntentFilter(ScreenTimeService.ACTION_STATE_UPDATE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(stateReceiver, filter, RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(stateReceiver, filter)
        }

        findViewById<Button>(R.id.btnSyncNow)?.setOnClickListener {
            forceSyncNow()
        }
        findViewById<Button>(R.id.btnContinueToPair)?.setOnClickListener {
            forcePermissionsStep = false
            updateFlowStep()
        }
        findViewById<Button>(R.id.btnBackToPermissions)?.setOnClickListener {
            forcePermissionsStep = true
            updateFlowStep()
        }
        findViewById<Button>(R.id.btnPairedPermissions)?.setOnClickListener {
            forcePermissionsStep = true
            updateFlowStep()
        }

        // Stay on Step 1 until user taps Continue once overlay is granted
        if (store.deviceToken == null && !Settings.canDrawOverlays(this)) {
            forcePermissionsStep = true
        }
        updateFlowStep()
        if (store.deviceToken != null) {
            startScreenTimeService()
            showPairedPanel()
        } else {
            showPairingPanel()
            requestNewPairCode()
        }
    }

    override fun onResume() {
        super.onResume()
        refreshPermissionButtons()
        if (pendingPermissionCheck != "screenshot") {
            verifyPendingPermissionCheck()
        }
    }

    private fun isTvAccessibilityStub(): Boolean {
        val resolvedPkg = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
            .resolveActivity(packageManager)?.packageName ?: ""
        return resolvedPkg.isEmpty() || resolvedPkg.contains("frameworkpackagestubs", ignoreCase = true)
    }

    private fun isAccessibilityGuardEnabled(): Boolean {
        val enabled = Settings.Secure.getString(
            contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        ) ?: return false
        return enabled.contains(packageName, ignoreCase = true)
    }

    private fun refreshPermissionButtons() {
        val hasOverlay = Settings.canDrawOverlays(this)
        val hasShot = ScreenCaptureManager.hasProjection() || ScreenCaptureManager.accessibilityCaptureProvider != null
        val hasA11y = isAccessibilityGuardEnabled()

        val overlayBtn = findViewById<Button>(R.id.btnOverlayPermission)
        overlayBtn.text = if (hasOverlay) "✓ Display Over Apps — Granted" else "○ Grant Display Over Apps"
        overlayBtn.setBackgroundResource(if (hasOverlay) R.drawable.bg_pill_granted else R.drawable.bg_pill_primary)

        val shotBtn = findViewById<Button>(R.id.btnScreenshotPermission)
        shotBtn.text = if (hasShot) "✓ TV Screenshot — Enabled" else "○ Enable TV Screenshot (Optional)"
        shotBtn.setBackgroundResource(if (hasShot) R.drawable.bg_pill_granted else R.drawable.bg_pill_secondary)

        val a11yBtn = findViewById<Button>(R.id.btnAccessibilityPermission)
        if (a11yBtn != null && a11yBtn.visibility == View.VISIBLE) {
            a11yBtn.text = if (hasA11y) "✓ Lock Guard — Enabled" else "○ Enable Lock Guard (Optional)"
            a11yBtn.setBackgroundResource(if (hasA11y) R.drawable.bg_pill_granted else R.drawable.bg_pill_secondary)
        }

        val summary = findViewById<TextView>(R.id.txtPermissionsSummary)
        val enabledCount = listOf(hasOverlay, hasShot, hasA11y).count { it }
        summary?.text = if (hasOverlay) {
            "STEP 1 OF 2 • $enabledCount ACTIVE (READY)"
        } else {
            "STEP 1 OF 2 • ACTION NEEDED"
        }

        val continueBtn = findViewById<Button>(R.id.btnContinueToPair)
        if (continueBtn != null) {
            if (store.deviceToken != null) {
                continueBtn.visibility = View.VISIBLE
                continueBtn.text = "← Back to Status"
                continueBtn.setBackgroundResource(R.drawable.bg_pill_primary)
                continueBtn.setTextColor(0xFFFFFFFF.toInt())
            } else if (hasOverlay) {
                continueBtn.visibility = View.VISIBLE
                continueBtn.text = "Continue to Pair (Step 2) →"
                continueBtn.setBackgroundResource(R.drawable.bg_pill_primary)
                continueBtn.setTextColor(0xFFFFFFFF.toInt())
            } else {
                continueBtn.visibility = View.GONE
            }
        }
        updateFlowStep()
    }

    private fun updateFlowStep() {
        val pairing = findViewById<LinearLayout>(R.id.panelPairing)
        val paired = findViewById<LinearLayout>(R.id.panelPaired)
        val perms = findViewById<LinearLayout>(R.id.panelPermissions)

        val isPaired = store.deviceToken != null
        val needsOverlay = !Settings.canDrawOverlays(this)

        when {
            forcePermissionsStep -> {
                perms?.visibility = View.VISIBLE
                pairing?.visibility = View.GONE
                paired?.visibility = View.GONE
            }
            isPaired -> {
                perms?.visibility = View.GONE
                pairing?.visibility = View.GONE
                paired?.visibility = View.VISIBLE
            }
            needsOverlay -> {
                perms?.visibility = View.VISIBLE
                pairing?.visibility = View.GONE
                paired?.visibility = View.GONE
            }
            else -> {
                perms?.visibility = View.GONE
                pairing?.visibility = View.VISIBLE
                paired?.visibility = View.GONE
            }
        }
    }

    private fun verifyPendingPermissionCheck() {
        val check = pendingPermissionCheck ?: return
        pendingPermissionCheck = null
        val box = findViewById<TextView>(R.id.txtPermissionFeedback) ?: return

        val (ok, okMsg, failMsg) = when (check) {
            "overlay" -> Triple(
                Settings.canDrawOverlays(this),
                "✓ Confirmed! Display Over Apps is now ON.",
                "Display Over Apps is still OFF — tap again and enable Screen Time Control."
            )
            "screenshot" -> Triple(
                ScreenCaptureManager.hasProjection() || ScreenCaptureManager.accessibilityCaptureProvider != null,
                "✓ Confirmed! TV Screenshot is enabled.",
                "TV Screenshot was not enabled."
            )
            "accessibility" -> Triple(
                isAccessibilityGuardEnabled(),
                "✓ Confirmed! Accessibility Lock Guard is ON.",
                "Lock Guard is still OFF — enable Screen Time Control in Accessibility."
            )
            else -> return
        }

        box.text = if (ok) okMsg else failMsg
        box.setTextColor(if (ok) 0xFF4ADE80.toInt() else 0xFFFBBF24.toInt())
        box.visibility = View.VISIBLE
    }

    private fun showScreenshotDisclosureAndRequest() {
        AlertDialog.Builder(this)
            .setTitle("Allow Parent TV Screenshot")
            .setMessage(
                "Screen Time Control only captures a single frame when a parent explicitly taps the Screenshot button in their household dashboard at tv.playz.id."
            )
            .setPositiveButton("Continue") { _, _ ->
                pendingPermissionCheck = "screenshot"
                val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                @Suppress("DEPRECATION")
                startActivityForResult(mgr.createScreenCaptureIntent(), REQ_MEDIA_PROJECTION)
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_MEDIA_PROJECTION) {
            if (resultCode == RESULT_OK && data != null) {
                val serviceIntent = Intent(this, ScreenTimeService::class.java).apply {
                    putExtra(ScreenTimeService.EXTRA_PROJECTION_CODE, resultCode)
                    putExtra(ScreenTimeService.EXTRA_PROJECTION_DATA, data)
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    startForegroundService(serviceIntent)
                } else {
                    startService(serviceIntent)
                }
                handler.postDelayed({
                    refreshPermissionButtons()
                    verifyPendingPermissionCheck()
                }, 350L)
            } else {
                refreshPermissionButtons()
                verifyPendingPermissionCheck()
            }
        }
    }

    companion object {
        private const val REQ_MEDIA_PROJECTION = 2001
    }

    private fun showOverlayDisclosureAndRequest() {
        AlertDialog.Builder(this)
            .setTitle("Display Over Other Apps")
            .setMessage(
                "Android requires opening Settings to enable this lock overlay.\n\n" +
                    "On the next screen:\n" +
                    "1. Find \"Screen Time Control\" (green TV icon)\n" +
                    "2. Turn \"Display over other apps\" ON\n" +
                    "3. Press Back to return"
            )
            .setPositiveButton("Open Settings") { _, _ ->
                pendingPermissionCheck = "overlay"
                val overlayIntent = Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:$packageName")
                )
                try {
                    startActivity(overlayIntent)
                } catch (_: Exception) {
                    startActivity(
                        Intent(
                            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:$packageName")
                        )
                    )
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun showAccessibilityDisclosureAndRequest() {
        val a11yIntent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
        val resolvedPkg = a11yIntent.resolveActivity(packageManager)?.packageName ?: ""
        val isTvStub = resolvedPkg.isEmpty() || resolvedPkg.contains("frameworkpackagestubs", ignoreCase = true)

        val msg = if (isTvStub) {
            "Screen Time Control Lock Guard uses AccessibilityService solely to keep the lock screen active when someone presses Home while locked.\n\n" +
                "On this TV:\n" +
                "1. Tap \"Open TV Settings\"\n" +
                "2. Go to Device Preferences → Accessibility\n" +
                "3. Turn \"Screen Time Control\" ON, then press Back"
        } else {
            "Screen Time Control Lock Guard uses Android AccessibilityService solely to detect when a user exits the lock screen (e.g. pressing Home) while the TV is locked and immediately bring the lock screen back. No personal data or screen content is read or transmitted."
        }

        AlertDialog.Builder(this)
            .setTitle("Optional Accessibility Lock Guard")
            .setMessage(msg)
            .setPositiveButton(if (isTvStub) "Open TV Settings" else "Open Accessibility Settings") { _, _ ->
                pendingPermissionCheck = "accessibility"
                try {
                    if (isTvStub) {
                        startActivity(Intent(Settings.ACTION_SETTINGS))
                    } else {
                        startActivity(a11yIntent)
                    }
                } catch (_: Exception) {
                    try {
                        startActivity(Intent(Settings.ACTION_SETTINGS))
                    } catch (_: Exception) {
                        Toast.makeText(this, "Open Settings → Device Preferences → Accessibility", Toast.LENGTH_LONG).show()
                    }
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun showPairingPanel() {
        updateFlowStep()
    }

    private fun showPairedPanel() {
        forcePermissionsStep = false
        updateFlowStep()
        updatePairedUi(store.loadState(), false)
    }

    private fun updatePairedUi(state: TvLockState, wsConnected: Boolean) {
        findViewById<TextView>(R.id.txtTvName).text = state.tvName
        findViewById<TextView>(R.id.txtTimerState).text = when {
            state.isLocked -> "LOCKED"
            state.isPaused -> "PAUSED (${formatSeconds(state.remainingSeconds)})"
            state.remainingSeconds > 0 -> "TIME LEFT: ${formatSeconds(state.remainingSeconds)}"
            else -> "FREE (No active timer)"
        }
        findViewById<TextView>(R.id.txtConnectionState).text =
            if (wsConnected) "Connected live to tv.playz.id" else "Syncing with tv.playz.id..."
        findViewById<TextView>(R.id.txtPinSyncStatus)?.text =
            if (state.parentPin.length == 4) "Offline PIN: Synced & ready" else "Offline PIN: Waiting for sync"
    }

    private fun forceSyncNow() {
        val token = store.deviceToken ?: return
        val btn = findViewById<Button>(R.id.btnSyncNow)
        btn?.isEnabled = false
        btn?.text = "Syncing..."
        executor.execute {
            try {
                val polled = api.pollState(token)
                handler.post {
                    btn?.isEnabled = true
                    btn?.text = "Sync Now"
                    if (polled != null) {
                        store.saveState(polled.first)
                        updatePairedUi(polled.first, true)
                        Toast.makeText(this, "Synced with tv.playz.id", Toast.LENGTH_SHORT).show()
                    } else {
                        Toast.makeText(this, "Sync failed — check Wi-Fi", Toast.LENGTH_SHORT).show()
                    }
                }
            } catch (e: Exception) {
                handler.post {
                    btn?.isEnabled = true
                    btn?.text = "Sync Now"
                    Toast.makeText(this, "Sync error: ${e.message}", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun formatSeconds(secs: Int): String {
        val m = secs / 60
        val s = secs % 60
        return String.format("%02d:%02d", m, s)
    }

    private fun detectDeviceType(): String {
        val uiModeManager = getSystemService(Context.UI_MODE_SERVICE) as UiModeManager
        return if (uiModeManager.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION) "tv" else "phone"
    }

    private fun requestNewPairCode() {
        pollingPair = false
        val deviceType = detectDeviceType()
        executor.execute {
            try {
                val res = api.requestPairCode(deviceType)
                activeCode = res.code
                activePairSecret = res.pairSecret
                val qr = generateQrBitmap(res.pairUrl, 400)
                handler.post {
                    findViewById<TextView>(R.id.txtPairCode).text = res.displayCode
                    findViewById<ImageView>(R.id.imgQrCode).setImageBitmap(qr)
                    pollingPair = true
                    pollPairStatusLoop()
                }
            } catch (_: Exception) {
                handler.post {
                    findViewById<TextView>(R.id.txtPairCode).text = "RETRY"
                }
            }
        }
    }

    private fun pollPairStatusLoop() {
        val code = activeCode ?: return
        val secret = activePairSecret ?: return
        if (!pollingPair || store.deviceToken != null) return

        executor.execute {
            try {
                val status = api.checkPairStatus(code, secret)
                if (status.paired && status.deviceToken != null) {
                    store.deviceToken = status.deviceToken
                    store.tvId = status.tvId
                    store.saveState(TvLockState(tvName = status.tvName ?: "Living Room TV"))
                    pollingPair = false
                    handler.post {
                        startScreenTimeService()
                        showPairedPanel()
                        if (Settings.canDrawOverlays(this@MainActivity)) {
                            handler.postDelayed({ moveTaskToBack(true) }, 2000L)
                        }
                    }
                    return@execute
                }
                if (status.expired) {
                    handler.post { requestNewPairCode() }
                    return@execute
                }
            } catch (_: Exception) {
            }
            handler.postDelayed({ pollPairStatusLoop() }, 2500L)
        }
    }

    private fun startScreenTimeService() {
        val intent = Intent(this, ScreenTimeService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    private fun generateQrBitmap(text: String, size: Int): Bitmap {
        val matrix = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, size, size)
        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.RGB_565)
        for (x in 0 until size) {
            for (y in 0 until size) {
                bmp.setPixel(x, y, if (matrix.get(x, y)) Color.BLACK else Color.WHITE)
            }
        }
        return bmp
    }

    override fun onDestroy() {
        pollingPair = false
        try {
            unregisterReceiver(stateReceiver)
        } catch (_: Exception) {
        }
        super.onDestroy()
    }
}
