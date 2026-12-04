package id.playz.tv.screentime

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

data class TvLockState(
    val isLocked: Boolean = false,
    val isPaused: Boolean = false,
    val remainingSeconds: Int = 0,
    val timerEndsAt: Long = 0L,
    val tvName: String = "Living Room TV",
    val parentPin: String = "",
    val isMuted: Boolean = false,
    val autoPaused: Boolean = false
)

class StateStore(context: Context) {
    private val prefs: SharedPreferences = createPrefs(context.applicationContext)

    private fun createPrefs(ctx: Context): SharedPreferences {
        val legacy = ctx.getSharedPreferences("tv_screentime_prefs", Context.MODE_PRIVATE)
        return try {
            val masterKey = MasterKey.Builder(ctx)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            val encrypted = EncryptedSharedPreferences.create(
                ctx,
                "tv_screentime_secure_prefs",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
            // One-time migration from legacy plaintext SharedPreferences
            if (!encrypted.contains("migrated_v1") && legacy.all.isNotEmpty()) {
                val ed = encrypted.edit()
                legacy.getString("device_token", null)?.let { ed.putString("device_token", it) }
                legacy.getString("tv_id", null)?.let { ed.putString("tv_id", it) }
                legacy.getString("parent_pin", null)?.let { ed.putString("parent_pin", it) }
                legacy.getString("tv_name", null)?.let { ed.putString("tv_name", it) }
                ed.putBoolean("is_locked", legacy.getBoolean("is_locked", false))
                ed.putBoolean("is_paused", legacy.getBoolean("is_paused", false))
                ed.putInt("remaining_seconds", legacy.getInt("remaining_seconds", 0))
                ed.putLong("timer_ends_at", legacy.getLong("timer_ends_at", 0L))
                ed.putBoolean("migrated_v1", true).apply()
                legacy.edit().clear().apply()
            } else if (!encrypted.contains("migrated_v1")) {
                encrypted.edit().putBoolean("migrated_v1", true).apply()
            }
            encrypted
        } catch (_: Exception) {
            legacy
        }
    }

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
            .putBoolean("is_muted", state.isMuted)
            .putBoolean("auto_paused", state.autoPaused)
            .apply()
    }

    fun loadState(): TvLockState {
        val isLocked = prefs.getBoolean("is_locked", false)
        val isPaused = prefs.getBoolean("is_paused", false)
        val savedRem = prefs.getInt("remaining_seconds", 0)
        val endsAt = prefs.getLong("timer_ends_at", 0L)
        val tvName = prefs.getString("tv_name", "Living Room TV") ?: "Living Room TV"
        val parentPin = prefs.getString("parent_pin", "") ?: ""
        val isMuted = prefs.getBoolean("is_muted", false)
        val autoPaused = prefs.getBoolean("auto_paused", false)

        if (!isLocked && !isPaused && !autoPaused && endsAt > 0L) {
            val now = System.currentTimeMillis()
            val rem = ((endsAt - now) / 1000L).toInt().coerceAtLeast(0)
            if (rem <= 0) {
                return TvLockState(isLocked = true, isPaused = false, remainingSeconds = 0, timerEndsAt = 0L, tvName = tvName, parentPin = parentPin, isMuted = isMuted, autoPaused = false)
            }
            return TvLockState(isLocked = false, isPaused = false, remainingSeconds = rem, timerEndsAt = endsAt, tvName = tvName, parentPin = parentPin, isMuted = isMuted, autoPaused = false)
        }

        return TvLockState(isLocked, isPaused, savedRem, endsAt, tvName, parentPin, isMuted, autoPaused)
    }

    fun clearPairing() {
        prefs.edit().clear().apply()
    }
}
