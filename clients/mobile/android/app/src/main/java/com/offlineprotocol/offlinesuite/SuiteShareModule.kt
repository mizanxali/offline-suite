package com.offlineprotocol.offlinesuite

import android.content.ClipData
import android.content.Intent
import androidx.core.content.FileProvider
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File

// Android's share sheet for a file in the app's files or cache folder.
// React Native's Share only sends text on Android, where iOS also takes a file
// URL. The content URI comes from @react-native-documents/viewer's
// FileProvider (authority "<applicationId>.fileprovider"), which already
// exposes those two folders, so the suite declares no provider of its own.
class SuiteShareModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context) {
  override fun getName() = "SuiteShare"

  @ReactMethod
  fun shareFile(path: String, mime: String?, title: String?, promise: Promise) {
    try {
      val file = File(path.removePrefix("file://"))
      if (!file.isFile) {
        promise.reject("ENOENT", "No file at $path")
        return
      }
      val uri = FileProvider.getUriForFile(context, context.packageName + ".fileprovider", file)
      val type = mime?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
      val send =
          Intent(Intent.ACTION_SEND).apply {
            setType(type)
            putExtra(Intent.EXTRA_STREAM, uri)
            if (!title.isNullOrBlank()) putExtra(Intent.EXTRA_TITLE, title)
            clipData = ClipData.newRawUri(title ?: file.name, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          }
      val chooser =
          Intent.createChooser(send, title).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (context.currentActivity == null) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
      (context.currentActivity ?: context).startActivity(chooser)
      promise.resolve(null)
    } catch (e: Exception) {
      promise.reject("share_failed", e.message, e)
    }
  }
}
