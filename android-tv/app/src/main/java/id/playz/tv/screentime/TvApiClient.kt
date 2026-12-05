package id.playz.tv.screentime

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class PairCodeResponse(
    val code: String,
    val pairSecret: String,
    val displayCode: String,
    val pairUrl: String
)

data class PairStatusResponse(
    val paired: Boolean,
    val expired: Boolean,
    val deviceToken: String?,
    val tvId: String?,
    val tvName: String?
)

class TvApiClient {
    val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    fun requestPairCode(deviceType: String = "tv"): PairCodeResponse {
        val payload = JSONObject().put("deviceType", deviceType).toString()
        val req = Request.Builder()
            .url("${BuildConfig.SERVER_BASE_URL}/api/tv/pair/request")
            .post(payload.toRequestBody(jsonMedia))
            .build()
        http.newCall(req).execute().use { res ->
            val body = res.body?.string() ?: "{}"
            val obj = JSONObject(body)
            return PairCodeResponse(
                code = obj.getString("code"),
                pairSecret = obj.getString("pairSecret"),
                displayCode = obj.getString("displayCode"),
                pairUrl = obj.getString("pairUrl")
            )
        }
    }

    fun checkPairStatus(code: String, secret: String): PairStatusResponse {
        val req = Request.Builder()
            .url("${BuildConfig.SERVER_BASE_URL}/api/tv/pair/status?code=$code")
            .addHeader("x-pair-secret", secret)
            .get()
            .build()
        http.newCall(req).execute().use { res ->
            val body = res.body?.string() ?: "{}"
            val obj = JSONObject(body)
            return PairStatusResponse(
                paired = obj.optBoolean("paired", false),
                expired = obj.optBoolean("expired", false) || res.code == 404,
                deviceToken = obj.optString("deviceToken", "").takeIf { it.isNotEmpty() },
                tvId = obj.optString("tvId", "").takeIf { it.isNotEmpty() },
                tvName = obj.optString("tvName", "").takeIf { it.isNotEmpty() }
            )
        }
    }

    fun pollState(deviceToken: String): Pair<TvLockState, String?>? {
        val req = Request.Builder()
            .url("${BuildConfig.SERVER_BASE_URL}/api/tv/poll")
            .addHeader("x-device-token", deviceToken)
            .get()
            .build()
        http.newCall(req).execute().use { res ->
            if (res.code == 401) throw SecurityException("Unpaired")
            if (!res.isSuccessful) return null
            val obj = JSONObject(res.body?.string() ?: "{}")
            val shotId = obj.optString("pendingScreenshotRequestId", "").takeIf { it.isNotEmpty() }
            return Pair(parseState(obj), shotId)
        }
    }

    fun uploadScreenshot(deviceToken: String, requestId: String?, imageDataUrl: String?, error: String?) {
        val payload = JSONObject()
            .put("requestId", requestId ?: "")
            .put("imageDataUrl", imageDataUrl)
            .put("error", error)
            .toString()
        val req = Request.Builder()
            .url("${BuildConfig.SERVER_BASE_URL}/api/tv/screenshot")
            .addHeader("x-device-token", deviceToken)
            .post(payload.toRequestBody(jsonMedia))
            .build()
        try {
            http.newCall(req).execute().close()
        } catch (_: Exception) {
        }
    }

    fun uploadAppUsage(deviceToken: String, date: String, apps: List<AppUsageEntry>) {
        if (apps.isEmpty()) return
        val arr = org.json.JSONArray()
        for (app in apps) {
            arr.put(
                JSONObject()
                    .put("packageName", app.packageName)
                    .put("appName", app.appName)
                    .put("secondsUsed", app.secondsUsed)
            )
        }
        val payload = JSONObject()
            .put("date", date)
            .put("apps", arr)
            .toString()
        val req = Request.Builder()
            .url("${BuildConfig.SERVER_BASE_URL}/api/tv/usage")
            .addHeader("x-device-token", deviceToken)
            .post(payload.toRequestBody(jsonMedia))
            .build()
        try {
            http.newCall(req).execute().close()
        } catch (_: Exception) {
        }
    }

    fun sendAck(deviceToken: String, isAwake: Boolean, enforcementMode: String) {
        val payload = JSONObject()
            .put("isAwake", isAwake)
            .put("appVersion", BuildConfig.VERSION_NAME)
            .put("enforcementMode", enforcementMode)
            .toString()
        val req = Request.Builder()
            .url("${BuildConfig.SERVER_BASE_URL}/api/tv/ack")
            .addHeader("x-device-token", deviceToken)
            .post(payload.toRequestBody(jsonMedia))
            .build()
        try {
            http.newCall(req).execute().close()
        } catch (_: Exception) {
        }
    }

    fun uploadAppUsage(deviceToken: String, date: String, apps: List<AppUsageEntry>) {
        if (apps.isEmpty()) return
        val arr = org.json.JSONArray()
        for (app in apps) {
            arr.put(
                JSONObject()
                    .put("packageName", app.packageName)
                    .put("appName", app.appName)
                    .put("secondsUsed", app.secondsUsed)
            )
        }
        val payload = JSONObject()
            .put("date", date)
            .put("apps", arr)
            .toString()
        val req = Request.Builder()
            .url("${BuildConfig.SERVER_BASE_URL}/api/tv/usage")
            .addHeader("x-device-token", deviceToken)
            .post(payload.toRequestBody(jsonMedia))
            .build()
        try {
            http.newCall(req).execute().close()
        } catch (_: Exception) {
        }
    }

    fun connectWebSocket(deviceToken: String, listener: WebSocketListener): WebSocket {
        val req = Request.Builder()
            .url("${BuildConfig.WS_BASE_URL}/ws/tv")
            .addHeader("x-device-token", deviceToken)
            .build()
        return http.newWebSocket(req, listener)
    }

    fun requestMoreTime(deviceToken: String, minutes: Int = 15): Boolean {
        val body = JSONObject().put("minutes", minutes).toString()
            .toRequestBody("application/json".toMediaType())
        val req = Request.Builder()
            .url("${BuildConfig.SERVER_BASE_URL}/api/tv/request-time")
            .addHeader("x-device-token", deviceToken)
            .post(body)
            .build()
        return http.newCall(req).execute().use { it.isSuccessful }
    }

    companion object {
        fun parseState(obj: JSONObject): TvLockState {
            val isLocked = obj.optBoolean("isLocked", false)
            val isPaused = obj.optBoolean("isPaused", false)
            val rem = obj.optInt("remainingSeconds", 0)
            val endsAt = if (obj.isNull("timerEndsAt")) 0L else obj.optLong("timerEndsAt", 0L)
            val name = obj.optString("name", obj.optString("tvName", "Living Room TV"))
            val pin = obj.optString("parentPin", "")
            val isMuted = obj.optBoolean("isMuted", false)
            val blockedArr = obj.optJSONArray("blockedApps")
            val blockedApps = if (blockedArr != null) {
                buildSet {
                    for (i in 0 until blockedArr.length()) {
                        val p = blockedArr.optString(i, "").trim()
                        if (p.isNotEmpty()) add(p)
                    }
                }
            } else emptySet()
            val limitsObj = obj.optJSONObject("appLimits")
            val appLimits = if (limitsObj != null) {
                buildMap {
                    val keys = limitsObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val v = limitsObj.optInt(k, 0)
                        if (k.isNotBlank() && v > 0) put(k, v)
                    }
                }
            } else emptyMap()
            val guardSettingsApps = obj.optBoolean("guardSettingsApps", false)
            return TvLockState(
                isLocked = isLocked,
                isPaused = isPaused,
                remainingSeconds = rem,
                timerEndsAt = endsAt,
                tvName = name,
                parentPin = pin,
                isMuted = isMuted,
                blockedApps = blockedApps,
                appLimits = appLimits,
                guardSettingsApps = guardSettingsApps
            )
        }
    }
}
