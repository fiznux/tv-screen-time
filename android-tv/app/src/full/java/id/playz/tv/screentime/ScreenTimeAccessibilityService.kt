package id.playz.tv.screentime

import android.accessibilityservice.AccessibilityService
import android.graphics.Bitmap
import android.os.Build
import android.view.Display
import android.view.accessibility.AccessibilityEvent

/**
 * Full-enforcement flavor AccessibilityService:
 * 1. Immediately re-pins LockActivity whenever the user attempts to leave it while locked.
 * 2. On Android 11+ (API 30+), provides silent screenshot capture for parent remote view.
 */
class ScreenTimeAccessibilityService : AccessibilityService() {
    override fun onServiceConnected() {
        super.onServiceConnected()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            ScreenCaptureManager.accessibilitySleepProvider = {
                performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN)
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            ScreenCaptureManager.accessibilityCaptureProvider = { callback ->
                takeScreenshot(
                    Display.DEFAULT_DISPLAY,
                    mainExecutor,
                    object : TakeScreenshotCallback {
                        override fun onSuccess(screenshot: ScreenshotResult) {
                            try {
                                val hwBmp = Bitmap.wrapHardwareBuffer(
                                    screenshot.hardwareBuffer,
                                    screenshot.colorSpace
                                )
                                if (hwBmp != null) {
                                    val swBmp = hwBmp.copy(Bitmap.Config.ARGB_8888, false)
                                    hwBmp.recycle()
                                    val dataUrl = ScreenCaptureManager.bitmapToDataUrl(swBmp)
                                    swBmp.recycle()
                                    callback(dataUrl, null)
                                } else {
                                    callback(null, "Empty screenshot buffer")
                                }
                            } catch (e: Exception) {
                                callback(null, e.message ?: "Screenshot decode failed")
                            } finally {
                                screenshot.hardwareBuffer.close()
                            }
                        }

                        override fun onFailure(errorCode: Int) {
                            callback(null, "Accessibility screenshot error ($errorCode)")
                        }
                    }
                )
            }
        }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event?.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        val pkg = event.packageName?.toString() ?: return
        if (pkg == packageName) return

        val state = StateStore(this).loadState()
        if (state.isLocked || AppUsageTracker.isPackageBlockedNow(this, state, pkg)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                performGlobalAction(GLOBAL_ACTION_DISMISS_NOTIFICATION_SHADE)
            }
            LockOverlayManager(this).showLock(state.tvName)
        }
    }

    override fun onInterrupt() {
        // No-op
    }

    override fun onDestroy() {
        ScreenCaptureManager.accessibilityCaptureProvider = null
        ScreenCaptureManager.accessibilitySleepProvider = null
        super.onDestroy()
    }
}
