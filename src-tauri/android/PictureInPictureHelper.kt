package com.hghubx.app

import android.app.Activity
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Rect
import android.graphics.drawable.Icon
import android.os.Build
import android.util.Log
import android.util.Rational
import android.webkit.WebView
import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * Native Android Picture-in-Picture helper for standard HGhubX (com.hghubx.app).
 *
 * Uses only Android framework APIs (zero extra Gradle/Maven dependencies) with API-isolated
 * wrappers so minSdkVersion 24 (Android 7) loads cleanly while Android 8-11 use onUserLeaveHint
 * and Android 12+ use PictureInPictureParams.Builder.setAutoEnterEnabled + seamless resize.
 */
class PictureInPictureHelper(
  private val onAction: (action: String) -> Unit,
) {
  private data class PipState(
    val enabled: Boolean = false,
    val playing: Boolean = false,
    val canPrev: Boolean = false,
    val canNext: Boolean = false,
    val width: Int = 0,
    val height: Int = 0,
    val hasRect: Boolean = false,
    val rectLeft: Double = 0.0,
    val rectTop: Double = 0.0,
    val rectRight: Double = 0.0,
    val rectBottom: Double = 0.0,
    val viewportWidth: Double = 0.0,
    val viewportHeight: Double = 0.0,
    val playLabel: String = "Play",
    val pauseLabel: String = "Pause",
    val prevLabel: String = "Previous",
    val nextLabel: String = "Next",
  )

  private object Api26Pip {
    // Strictly inside Android's legal [100/239 (~0.4184), 239/100 (2.39)] bounds to avoid
    // floating-point edge rejections across OEM WindowManager implementations.
    private const val MIN_RATIO = 0.419
    private const val MAX_RATIO = 2.389

    fun isInPipMode(activity: Activity): Boolean {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
      return try {
        activity.isInPictureInPictureMode
      } catch (_: Throwable) {
        false
      }
    }

    private fun gcd(a: Int, b: Int): Int {
      var x = kotlin.math.abs(a)
      var y = kotlin.math.abs(b)
      while (y != 0) {
        val t = x % y
        x = y
        y = t
      }
      return if (x > 0) x else 1
    }

    fun clampedAspectRatio(width: Int, height: Int): Rational {
      if (width <= 0 || height <= 0) return Rational(16, 9)
      val ratio = width.toDouble() / height.toDouble()
      if (!ratio.isFinite() || ratio <= 0.0) return Rational(16, 9)
      if (ratio < MIN_RATIO) return Rational(419, 1000)
      if (ratio > MAX_RATIO) return Rational(2389, 1000)
      val divisor = gcd(width, height)
      var w = (width / divisor).coerceAtLeast(1)
      var h = (height / divisor).coerceAtLeast(1)
      val maxSide = maxOf(w, h)
      if (maxSide > 10_000) {
        val scale = 10_000.0 / maxSide.toDouble()
        w = (w * scale).roundToInt().coerceAtLeast(1)
        h = (h * scale).roundToInt().coerceAtLeast(1)
      }
      return Rational(w, h)
    }

    private fun buildSourceRect(activity: Activity, webView: WebView?, state: PipState): Rect? {
      if (!state.hasRect || webView == null || !webView.isAttachedToWindow) return null
      if (webView.width <= 0 || webView.height <= 0) return null
      if (state.rectRight <= state.rectLeft || state.rectBottom <= state.rectTop) return null
      val density = webView.resources.displayMetrics.density.coerceAtLeast(1f).toDouble()
      val scaleX = if (state.viewportWidth > 0.0) {
        (webView.width.toDouble() / state.viewportWidth).coerceIn(0.5, 8.0)
      } else {
        density
      }
      val scaleY = if (state.viewportHeight > 0.0) {
        (webView.height.toDouble() / state.viewportHeight).coerceIn(0.5, 8.0)
      } else {
        density
      }
      val location = IntArray(2)
      webView.getLocationInWindow(location)
      val decor = activity.window?.decorView
      val maxW = (decor?.width ?: (location[0] + webView.width)).coerceAtLeast(0)
      val maxH = (decor?.height ?: (location[1] + webView.height)).coerceAtLeast(0)
      if (maxW <= 0 || maxH <= 0) return null
      val left = (location[0] + state.rectLeft * scaleX).roundToInt().coerceIn(0, maxW)
      val top = (location[1] + state.rectTop * scaleY).roundToInt().coerceIn(0, maxH)
      val right = (location[0] + state.rectRight * scaleX).roundToInt().coerceIn(0, maxW)
      val bottom = (location[1] + state.rectBottom * scaleY).roundToInt().coerceIn(0, maxH)
      if (right - left < 16 || bottom - top < 16) return null
      return Rect(left, top, right, bottom)
    }

    private fun actionPendingIntent(activity: Activity, action: String, requestCode: Int): PendingIntent {
      val intent = Intent(action).setPackage(activity.packageName)
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      return PendingIntent.getBroadcast(activity, requestCode, intent, flags)
    }

    private fun buildActions(activity: Activity, state: PipState): List<RemoteAction> {
      val actions = ArrayList<RemoteAction>(3)
      if (state.canPrev) {
        val icon = Icon.createWithResource(activity, android.R.drawable.ic_media_previous)
        actions.add(
          RemoteAction(
            icon,
            state.prevLabel,
            state.prevLabel,
            actionPendingIntent(activity, ACTION_PIP_PREV, REQ_PIP_PREV),
          ),
        )
      }
      val toggleIcon = Icon.createWithResource(
        activity,
        if (state.playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
      )
      val toggleLabel = if (state.playing) state.pauseLabel else state.playLabel
      actions.add(
        RemoteAction(
          toggleIcon,
          toggleLabel,
          toggleLabel,
          actionPendingIntent(activity, ACTION_PIP_TOGGLE, REQ_PIP_TOGGLE),
        ),
      )
      if (state.canNext) {
        val icon = Icon.createWithResource(activity, android.R.drawable.ic_media_next)
        actions.add(
          RemoteAction(
            icon,
            state.nextLabel,
            state.nextLabel,
            actionPendingIntent(activity, ACTION_PIP_NEXT, REQ_PIP_NEXT),
          ),
        )
      }
      return actions
    }

    fun buildParams(
      activity: Activity,
      webView: WebView?,
      state: PipState,
      includeSourceRect: Boolean,
    ): PictureInPictureParams {
      val builder = PictureInPictureParams.Builder()
        .setAspectRatio(clampedAspectRatio(state.width, state.height))
        .setActions(buildActions(activity, state))
      if (includeSourceRect && !isInPipMode(activity)) {
        buildSourceRect(activity, webView, state)?.let { builder.setSourceRectHint(it) }
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        Api31Pip.applyAutoEnter(builder, autoEnter = state.enabled && state.playing)
      }
      return builder.build()
    }

    fun applyParams(activity: Activity, webView: WebView?, state: PipState) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      if (activity.isFinishing || activity.isDestroyed) return
      // On Android 12+ always push params so autoEnterEnabled stays strictly synced.
      // On Android 8-11 update params while already in PiP so RemoteAction icons & ratio refresh live.
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S && !isInPipMode(activity)) return
      val wantSourceRect = state.enabled && state.playing
      try {
        val params = buildParams(activity, webView, state, includeSourceRect = wantSourceRect)
        activity.setPictureInPictureParams(params)
      } catch (firstErr: Throwable) {
        if (wantSourceRect) {
          try {
            val fallback = buildParams(activity, webView, state, includeSourceRect = false)
            activity.setPictureInPictureParams(fallback)
            Log.w(LOG_TAG, "setPictureInPictureParams retried without sourceRectHint: ${firstErr.javaClass.simpleName}")
            return
          } catch (fallbackErr: Throwable) {
            Log.w(LOG_TAG, "setPictureInPictureParams failed: ${fallbackErr.javaClass.simpleName} auto=$wantSourceRect")
            return
          }
        }
        // OEM PiP AppOps denial or transitional window state must never crash playback.
        Log.w(LOG_TAG, "setPictureInPictureParams failed: ${firstErr.javaClass.simpleName} auto=$wantSourceRect")
      }
    }

    fun clearParams(activity: Activity) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
      if (activity.isFinishing || activity.isDestroyed) return
      try {
        val builder = PictureInPictureParams.Builder()
          .setActions(emptyList())
        Api31Pip.applyAutoEnter(builder, autoEnter = false)
        activity.setPictureInPictureParams(builder.build())
      } catch (_: Throwable) {}
    }

    fun enterPip(activity: Activity, webView: WebView?, state: PipState): Boolean {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
      if (activity.isFinishing || activity.isDestroyed || isInPipMode(activity)) return false
      return try {
        val params = buildParams(activity, webView, state, includeSourceRect = true)
        activity.enterPictureInPictureMode(params)
      } catch (firstErr: Throwable) {
        try {
          val fallback = buildParams(activity, webView, state, includeSourceRect = false)
          val ok = activity.enterPictureInPictureMode(fallback)
          Log.w(LOG_TAG, "enterPictureInPictureMode retried without sourceRectHint: ${firstErr.javaClass.simpleName} ok=$ok")
          ok
        } catch (fallbackErr: Throwable) {
          Log.w(LOG_TAG, "enterPictureInPictureMode failed: ${fallbackErr.javaClass.simpleName}")
          false
        }
      }
    }
  }

  private object Api31Pip {
    fun applyAutoEnter(builder: PictureInPictureParams.Builder, autoEnter: Boolean) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
      builder.setAutoEnterEnabled(autoEnter)
      builder.setSeamlessResizeEnabled(true)
    }
  }

  private var state: PipState = PipState()
  private var paramsApplied = false
  @Volatile private var cachedSupported: Boolean? = null
  private var receiverRegistered = false
  private var released = false

  private val actionReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      if (released) return
      when (intent?.action) {
        ACTION_PIP_PREV -> onAction("prev")
        ACTION_PIP_TOGGLE -> onAction("toggle")
        ACTION_PIP_NEXT -> onAction("next")
      }
    }
  }

  fun isSupported(context: Context): Boolean {
    cachedSupported?.let { return it }
    val supported = if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      false
    } else {
      try {
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
      } catch (_: Throwable) {
        false
      }
    }
    cachedSupported = supported
    return supported
  }

  fun isInPipMode(activity: Activity): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    return Api26Pip.isInPipMode(activity)
  }

  fun shouldAutoEnterPip(): Boolean {
    val cur = state
    return !released && cur.enabled && cur.playing
  }

  fun register(activity: Activity) {
    if (released || receiverRegistered || !isSupported(activity)) return
    val filter = IntentFilter().apply {
      addAction(ACTION_PIP_PREV)
      addAction(ACTION_PIP_TOGGLE)
      addAction(ACTION_PIP_NEXT)
    }
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        activity.registerReceiver(actionReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
      } else {
        @Suppress("DEPRECATION")
        activity.registerReceiver(actionReceiver, filter)
      }
      receiverRegistered = true
    } catch (_: Throwable) {
      receiverRegistered = false
    }
  }

  fun updateState(activity: Activity, webView: WebView?, payloadJson: String) {
    if (released || !isSupported(activity)) return
    if (!receiverRegistered) register(activity)
    val parsed = parseState(payloadJson) ?: return
    if (paramsApplied && parsed == state) return
    state = parsed
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S || isInPipMode(activity)) {
      Api26Pip.applyParams(activity, webView, parsed)
      paramsApplied = true
    }
  }

  fun clearState(activity: Activity) {
    state = PipState()
    paramsApplied = false
    if (released || !isSupported(activity)) return
    Api26Pip.clearParams(activity)
  }

  fun onUserLeaveHint(activity: Activity, webView: WebView?) {
    if (released) return
    if (Build.VERSION.SDK_INT !in Build.VERSION_CODES.O until Build.VERSION_CODES.S) return
    if (!isSupported(activity)) return
    val cur = state
    if (!cur.enabled || !cur.playing) return
    if (activity.isFinishing || activity.isDestroyed || isInPipMode(activity)) return
    if (!receiverRegistered) register(activity)
    Api26Pip.enterPip(activity, webView, cur)
  }

  fun enterPipNow(activity: Activity, webView: WebView?): Boolean {
    if (released || !isSupported(activity)) return false
    if (!receiverRegistered) register(activity)
    return Api26Pip.enterPip(activity, webView, state)
  }

  fun release(activity: Activity) {
    released = true
    state = PipState()
    paramsApplied = false
    if (receiverRegistered) {
      receiverRegistered = false
      try {
        activity.unregisterReceiver(actionReceiver)
      } catch (_: Throwable) {}
    }
  }

  private fun sanitizeLabel(raw: String?, fallback: String): String {
    val clean = (raw ?: "").replace(CONTROL_CHARS_REGEX, " ").trim().take(32)
    return if (clean.isNotEmpty()) clean else fallback
  }

  private fun finiteDouble(obj: JSONObject, key: String): Double? {
    if (!obj.has(key) || obj.isNull(key)) return null
    val v = obj.optDouble(key, Double.NaN)
    return if (v.isFinite()) v else null
  }

  private fun parseState(payloadJson: String): PipState? {
    return try {
      val obj = JSONObject(payloadJson)
      val labels = obj.optJSONObject("labels")
      val left = finiteDouble(obj, "rectLeft")
      val top = finiteDouble(obj, "rectTop")
      val right = finiteDouble(obj, "rectRight")
      val bottom = finiteDouble(obj, "rectBottom")
      val hasRect = left != null && top != null && right != null && bottom != null
      PipState(
        enabled = obj.optBoolean("enabled", false),
        playing = obj.optBoolean("playing", false),
        canPrev = obj.optBoolean("canPrev", false),
        canNext = obj.optBoolean("canNext", false),
        width = obj.optInt("width", 0).coerceAtLeast(0),
        height = obj.optInt("height", 0).coerceAtLeast(0),
        hasRect = hasRect,
        rectLeft = left ?: 0.0,
        rectTop = top ?: 0.0,
        rectRight = right ?: 0.0,
        rectBottom = bottom ?: 0.0,
        viewportWidth = finiteDouble(obj, "viewportWidth") ?: 0.0,
        viewportHeight = finiteDouble(obj, "viewportHeight") ?: 0.0,
        playLabel = sanitizeLabel(labels?.optString("play"), "Play"),
        pauseLabel = sanitizeLabel(labels?.optString("pause"), "Pause"),
        prevLabel = sanitizeLabel(labels?.optString("prev"), "Previous"),
        nextLabel = sanitizeLabel(labels?.optString("next"), "Next"),
      )
    } catch (_: Throwable) {
      null
    }
  }

  companion object {
    private const val LOG_TAG = "HGhubXPip"
    private val CONTROL_CHARS_REGEX = Regex("[\\u0000-\\u001f]+")

    private const val ACTION_PIP_PREV = "com.hghubx.app.action.PIP_PREV"
    private const val ACTION_PIP_TOGGLE = "com.hghubx.app.action.PIP_TOGGLE"
    private const val ACTION_PIP_NEXT = "com.hghubx.app.action.PIP_NEXT"

    private const val REQ_PIP_PREV = 9201
    private const val REQ_PIP_TOGGLE = 9202
    private const val REQ_PIP_NEXT = 9203
  }
}
