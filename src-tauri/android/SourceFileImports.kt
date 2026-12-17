package com.hghubx.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.util.JsonReader
import android.util.JsonToken
import android.webkit.JavascriptInterface
import androidx.core.content.IntentCompat
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.StringReader
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Holds JSON source files delivered by the system file manager or the share sheet.
 *
 * Reads only what the system granted for this one open/share operation. Validated payloads are
 * staged to private `<cacheDir>/pending-source-imports/<id>.json` files so Rust can import them
 * directly via `source_resolve_file_import(id)` without transferring megabytes synchronously
 * across Chromium's `@JavascriptInterface` bridge.
 *
 * A message stays queued until the web dialog confirms it through [ack], so a cold start, the
 * startup overlay, the source onboarding page or an Activity recreation does not lose the file.
 */
object SourceFileImports {
  private const val MAX_BYTES = 20 * 1024 * 1024
  private const val MAX_PENDING = 8
  private const val DISPLAY_NAME_LIMIT = 120
  private const val HANDLED_EXTRA = "com.hghubx.app.sourceFileHandled"
  private const val CACHE_DIR_NAME = "pending-source-imports"
  private const val STALE_AGE_MS = 30L * 60L * 1000L

  private class Message(
    val id: String,
    val name: String,
    val error: String,
    val hasPayload: Boolean,
    val key: String,
    val cacheFile: File?,
  ) {
    val serializedJson: String = JSONObject()
      .put("id", id)
      .put("name", name)
      .put("input", "")
      .put("error", error)
      .put("hasPayload", hasPayload)
      .toString()
  }

  private val lock = Any()
  private val queue = ArrayDeque<Message>()
  private val pendingReads = HashSet<String>()
  private var startupPruned = false
  private val worker = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "hghubx-source-file").apply { isDaemon = true }
  }

  private fun stageDir(context: Context): File = File(context.cacheDir, CACHE_DIR_NAME)

  private fun pruneStaleFilesLockedSnapshot(context: Context) {
    val activeNames = synchronized(lock) {
      queue.mapNotNull { it.cacheFile?.name }.toHashSet()
    }
    val dir = stageDir(context)
    val files = dir.listFiles() ?: return
    val cutoff = System.currentTimeMillis() - STALE_AGE_MS
    for (file in files) {
      if (!file.isFile) continue
      if (activeNames.contains(file.name)) continue
      if (file.name.endsWith(".part") || file.lastModified() < cutoff) {
        runCatching { file.delete() }
      }
    }
  }

  fun hasPending(): Boolean = synchronized(lock) { queue.isNotEmpty() }

  fun capture(context: Context, intent: Intent?, notify: () -> Unit): Boolean {
    val uri = sourceUri(intent) ?: return false
    if (intent == null || intent.getBooleanExtra(HANDLED_EXTRA, false)) return false
    // Keep a persistable grant when the provider offers one; this protects the background read
    // across a slow cold start without requiring storage permissions. Providers that only grant a
    // one-shot URI permission simply continue with that temporary grant.
    if ((intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0) {
      runCatching {
        context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
    }
    val key = uri.toString()
    synchronized(lock) {
      // An Activity recreation reuses the same Intent; a file already waiting must not queue twice.
      if (pendingReads.contains(key) || queue.any { it.key == key }) {
        intent.putExtra(HANDLED_EXTRA, true)
        return false
      }
      if (queue.size + pendingReads.size >= MAX_PENDING) {
        intent.putExtra(HANDLED_EXTRA, true)
        return false
      }
      val id = UUID.randomUUID().toString()
      pendingReads.add(key)
      intent.putExtra(HANDLED_EXTRA, true)
      val appContext = context.applicationContext
      worker.execute {
        var message: Message? = null
        try {
          pruneStaleFilesLockedSnapshot(appContext)
          val name = displayName(appContext, uri)
          message = readAndStage(appContext, id, name, key, uri)
        } catch (_: Throwable) {
          message = Message(id, "source.json", "read_failed", false, key, null)
        } finally {
          synchronized(lock) {
            pendingReads.remove(key)
            message?.let { queue.addLast(it) }
          }
          notify()
        }
      }
      return true
    }
  }

  private fun sourceUri(intent: Intent?): Uri? {
    if (intent == null) return null
    val action = intent.action
    if (action != Intent.ACTION_VIEW && action != Intent.ACTION_SEND) return null
    val uri = when (action) {
      Intent.ACTION_SEND -> {
        val streamed = runCatching {
          val list = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
          if (list != null) list.singleOrNull()
          else IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
            ?: intent.clipData?.takeIf { it.itemCount == 1 }?.getItemAt(0)?.uri
        }.getOrNull()
        streamed ?: intent.data
      }
      else -> intent.data
    } ?: return null
    return when (uri.scheme?.lowercase()) {
      "content" -> uri
      "file" -> uri.takeUnless {
        val path = it.path ?: return@takeUnless true
        path.startsWith("/data/") || path.startsWith("/proc/") || path.startsWith("/sys/")
      }
      else -> null
    }
  }

  private fun displayName(context: Context, uri: Uri): String {
    val fallback = Uri.decode(uri.lastPathSegment ?: "").substringAfterLast('/')
    val name = try {
      context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
        ?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
    } catch (_: Throwable) {
      null
    }
    return (name ?: fallback).takeIf { it.isNotBlank() }?.take(DISPLAY_NAME_LIMIT) ?: "source.json"
  }

  private fun isValidJsonObject(text: String): Boolean {
    return try {
      JsonReader(StringReader(text)).use { reader ->
        if (reader.peek() != JsonToken.BEGIN_OBJECT) return false
        reader.skipValue()
        reader.peek() == JsonToken.END_DOCUMENT
      }
    } catch (_: Throwable) {
      false
    }
  }

  private fun stageUtf8(context: Context, id: String, text: String): File? {
    return try {
      val dir = stageDir(context)
      if (!dir.exists() && !dir.mkdirs()) return null
      val part = File(dir, "$id.part")
      val target = File(dir, "$id.json")
      val utf8 = text.toByteArray(StandardCharsets.UTF_8)
      if (utf8.size > MAX_BYTES) return null
      FileOutputStream(part).use { fos ->
        fos.write(utf8)
        fos.flush()
      }
      if (target.exists()) target.delete()
      if (!part.renameTo(target)) {
        part.delete()
        return null
      }
      target
    } catch (_: Throwable) {
      null
    }
  }

  private fun readAndStage(context: Context, id: String, name: String, key: String, uri: Uri): Message {
    val bytes = try {
      val stream: InputStream = context.contentResolver.openInputStream(uri)
        ?: return Message(id, name, "read_failed", false, key, null)
      stream.use { input ->
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        while (true) {
          val count = input.read(buffer)
          if (count < 0) break
          if (out.size() + count > MAX_BYTES) return Message(id, name, "too_large", false, key, null)
          out.write(buffer, 0, count)
        }
        out.toByteArray()
      }
    } catch (_: Throwable) {
      return Message(id, name, "read_failed", false, key, null)
    }
    if (bytes.isEmpty()) return Message(id, name, "empty", false, key, null)
    val text = try {
      StandardCharsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT)
        .decode(ByteBuffer.wrap(bytes)).toString()
        .trimStart('\uFEFF').trim()
    } catch (_: CharacterCodingException) {
      return Message(id, name, "read_failed", false, key, null)
    }
    if (text.isEmpty()) return Message(id, name, "empty", false, key, null)
    val validShare = text.startsWith("hghubx-src://") || text.startsWith("hghubx-bundle://")
    if (!validShare && (!text.startsWith("{") || !isValidJsonObject(text))) {
      return Message(id, name, "invalid_json", false, key, null)
    }
    val staged = stageUtf8(context, id, text)
      ?: return Message(id, name, "read_failed", false, key, null)
    return Message(id, name, "", true, key, staged)
  }

  fun attach(webView: android.webkit.WebView) {
    val appContext = webView.context.applicationContext
    val shouldPrune = synchronized(lock) {
      if (startupPruned) false else {
        startupPruned = true
        true
      }
    }
    if (shouldPrune) {
      worker.execute { pruneStaleFilesLockedSnapshot(appContext) }
    }
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun peek(): String? = synchronized(lock) { queue.firstOrNull()?.serializedJson }

      @JavascriptInterface
      fun ack(id: String) {
        val removed = synchronized(lock) {
          if (queue.firstOrNull()?.id == id) queue.removeFirst() else null
        }
        val file = removed?.cacheFile
        if (file != null) {
          worker.execute { runCatching { file.delete() } }
        }
      }
    }, "__HG_SOURCE_IMPORT__")
  }
}
