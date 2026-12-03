package id.playz.tv.screentime

import android.accessibilityservice.AccessibilityService
import android.view.accessibility.AccessibilityEvent

/**
 * Full-enforcement flavor AccessibilityService:
 * Immediately re-pins LockActivity whenever the user attempts to leave it
 * (e.g. pressing Home or launching Netflix/YouTube) while the TV is locked.
 */
class ScreenTimeAccessibilityService : AccessibilityService() {
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event?.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        val pkg = event.packageName?.toString() ?: return
        if (pkg == packageName) return

        val state = StateStore(this).loadState()
        if (state.isLocked) {
            LockOverlayManager(this).showLock(state.tvName)
        }
    }

    override fun onInterrupt() {
        // No-op
    }
}
