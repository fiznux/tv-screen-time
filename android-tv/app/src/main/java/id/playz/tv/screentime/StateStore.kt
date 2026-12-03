package id.playz.tv.screentime

import android.content.Context
import android.content.SharedPreferences

data class TvLockState(
    val isLocked: Boolean = false,
    val isPaused: Boolean = false,
    val remainingSeconds: Int = 0,
    val timerEndsAt: Long = 0L,
    val tvName: String = "Living Room TV",
    val parentPin: String = "1234"
)

class StateStore(context: Context) {
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences("tv_screentime_prefs", Context.MODE_PRIVATE)

    var deviceToken: String?
        get() = prefs.getString("device_token", null)
        set(value) = prefs.edit().putString("device_token", value).apply()

    var tvId: String?
        get() = prefs.getString("tv_id", null)
        set(value) = prefs.edit().putString("tv_id", value).apply()

    fun saveState(state: TvLockState) {
        prefs.edit()
            .putBoolean("is_locked", state.isLocked)
            .putBoolean("is_paused", state.isPaused)
            .putInt("remaining_seconds", state.remainingSeconds)
            .putLong("timer_ends_at", state.timerEndsAt)
            .putString("tv_name", state.tvName)
            .putString("parent_pin", state.parentPin)
            .apply()
    }

    fun loadState(): TvLockState {
        val isLocked = prefs.getBoolean("is_locked", false)
        val isPaused = prefs.getBoolean("is_paused", false)
        val savedRem = prefs.getInt("remaining_seconds", 0)
        val endsAt = prefs.getLong("timer_ends_at", 0L)
        val tvName = prefs.getString("tv_name", "Living Room TV") ?: "Living Room TV"
        val parentPin = prefs.getString("parent_pin", "1234") ?: "1234"

        if (!isLocked && !isPaused && endsAt > 0L) {
            val now = System.currentTimeMillis()
            val rem = ((endsAt - now) / 1000L).toInt().coerceAtLeast(0)
            if (rem <= 0) {
                return TvLockState(isLocked = true, isPaused = false, remainingSeconds = 0, timerEndsAt = 0L, tvName = tvName, parentPin = parentPin)
            }
            return TvLockState(isLocked = false, isPaused = false, remainingSeconds = rem, timerEndsAt = endsAt, tvName = tvName, parentPin = parentPin)
        }

        return TvLockState(isLocked, isPaused, savedRem, endsAt, tvName, parentPin)
    }

    fun clearPairing() {
        prefs.edit().clear().apply()
    }
}
