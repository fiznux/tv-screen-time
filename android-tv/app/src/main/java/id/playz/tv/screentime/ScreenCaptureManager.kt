package id.playz.tv.screentime

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Handler
import android.os.Looper
import android.util.Base64
import java.io.ByteArrayOutputStream

object ScreenCaptureManager {
    private var mediaProjection: MediaProjection? = null
    var accessibilityCaptureProvider: ((callback: (String?, String?) -> Unit) -> Unit)? = null
    var accessibilitySleepProvider: (() -> Boolean)? = null

    fun hasProjection(): Boolean = mediaProjection != null

    fun setMediaProjection(context: Context, resultCode: Int, data: Intent) {
        val mgr = context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        mediaProjection?.stop()
        mediaProjection = mgr.getMediaProjection(resultCode, data)
    }

    fun captureScreenshot(context: Context, callback: (imageDataUrl: String?, error: String?) -> Unit) {
        // 1. Prefer AccessibilityService.takeScreenshot on full flavor (Android 11+) if enabled
        val a11yProvider = accessibilityCaptureProvider
        if (a11yProvider != null) {
            a11yProvider(callback)
            return
        }

        // 2. Otherwise use MediaProjection (Play-Store-safe)
        val projection = mediaProjection
        if (projection == null) {
            callback(null, "Screenshot permission not granted on TV yet. Open Screen Time Control on TV and tap Enable TV Screenshot.")
            return
        }

        val dm = context.resources.displayMetrics
        val width = (dm.widthPixels / 2).coerceIn(480, 960)
        val height = (dm.heightPixels * width / dm.widthPixels.coerceAtLeast(1)).coerceIn(270, 540)
        val density = dm.densityDpi

        val handler = Handler(Looper.getMainLooper())
        var virtualDisplay: VirtualDisplay? = null
        val reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
        var finished = false

        val cleanup = {
            try { virtualDisplay?.release() } catch (_: Exception) {}
            try { reader.close() } catch (_: Exception) {}
        }

        reader.setOnImageAvailableListener({ r ->
            if (finished) return@setOnImageAvailableListener
            val image = r.acquireLatestImage() ?: return@setOnImageAvailableListener
            finished = true
            try {
                val plane = image.planes[0]
                val buffer = plane.buffer
                val pixelStride = plane.pixelStride
                val rowStride = plane.rowStride
                val rowPadding = rowStride - pixelStride * width
                val bmp = Bitmap.createBitmap(width + rowPadding / pixelStride, height, Bitmap.Config.ARGB_8888)
                bmp.copyPixelsFromBuffer(buffer)
                val cropped = Bitmap.createBitmap(bmp, 0, 0, width, height)
                if (cropped !== bmp) bmp.recycle()
                val dataUrl = bitmapToDataUrl(cropped)
                cropped.recycle()
                cleanup()
                callback(dataUrl, null)
            } catch (e: Exception) {
                cleanup()
                callback(null, e.message ?: "Capture failed")
            } finally {
                image.close()
            }
        }, handler)

        virtualDisplay = projection.createVirtualDisplay(
            "ScreenTimeShot",
            width,
            height,
            density,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            reader.surface,
            null,
            handler
        )

        handler.postDelayed({
            if (!finished) {
                finished = true
                cleanup()
                callback(null, "Timed out capturing TV screen")
            }
        }, 4000L)
    }

    fun bitmapToDataUrl(bitmap: Bitmap): String {
        val scaled = if (bitmap.width > 960) {
            val h = (bitmap.height * 960f / bitmap.width).toInt().coerceAtLeast(1)
            Bitmap.createScaledBitmap(bitmap, 960, h, true)
        } else {
            bitmap
        }
        val out = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 65, out)
        if (scaled !== bitmap) scaled.recycle()
        val b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        return "data:image/jpeg;base64,$b64"
    }
}
