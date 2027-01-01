package com.slax.paige

import android.app.AlertDialog
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.OpenableColumns
import android.provider.Settings
import android.system.Os
import android.view.ActionMode
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.Menu
import android.view.MenuInflater
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.PopupMenu
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.content.FileProvider
import androidx.core.content.IntentCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.util.UUID
import kotlin.concurrent.thread

/** The oldest WebView that can run the interface. See `build.target` in vite.config.ts. */
private const val OLDEST_WEBVIEW = 105

/** The core refuses larger books. One more byte is enough for its size check. */
private const val LIMIT = 200L * 1024 * 1024 + 1

/** The core needs at most 10 seconds for the last changes and 3 for the end of the connections. */
private const val CLOSE_TIME = 15_000L

class MainActivity : TauriActivity() {
  // This activity asks the interface first.
  override val handleBackNavigation = false

  private var webView: WebView? = null
  @Volatile private var reading = false
  /** The last touch was on text that has its own menu in the page. */
  @Volatile private var ownMenu = false

  private external fun startTls(context: Context)

  /** The core pauses the sync while the app is not on the screen. */
  private external fun setForeground(foreground: Boolean)

  /** While the screen is off, the core only sends the last changes. */
  private external fun setScreenOff(off: Boolean)

  /** Returns when the network is closed, or when the app is on the screen again. */
  private external fun waitForBackground()

  override fun onCreate(savedInstanceState: Bundle?) {
    val name = Settings.Global.getString(contentResolver, "device_name")
    Os.setenv("PAIGE_DEVICE_NAME", name ?: Build.MODEL, true)
    // The core checks TLS certificates with the certificates of the system.
    System.loadLibrary("paige_app")
    startTls(applicationContext)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    registerReceiver(screen, IntentFilter(Intent.ACTION_SCREEN_OFF).apply { addAction(Intent.ACTION_SCREEN_ON) })

    // The page does not lie under the system bars, the camera or the keyboard.
    // Old WebViews do not report these areas to the page.
    ViewCompat.setOnApplyWindowInsetsListener(findViewById(android.R.id.content)) { view, insets ->
      val area = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
      )
      view.setPadding(area.left, area.top, area.right, area.bottom)
      WindowInsetsCompat.CONSUMED
    }
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() = goBack()
    })
    warnAboutOldWebView()

    // A restored activity and an activity from the list of recent apps get their old intent again.
    val old = savedInstanceState != null || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
    if (!old) receive(intent)
  }

  override fun onStart() {
    super.onStart()
    setForeground(true)
  }

  override fun onStop() {
    setForeground(false)
    if (!getSystemService(PowerManager::class.java).isInteractive) closeNetwork()
    super.onStop()
  }

  override fun onDestroy() {
    unregisterReceiver(screen)
    super.onDestroy()
  }

  /**
   * The app can also be in the background when the screen goes off, for example during a download. After a short look at
   * a dark screen, Android calls neither `onStop` nor `onStart`, so the return of the light needs this too.
   */
  private val screen = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      // The screen can be on again before this arrives.
      if (getSystemService(PowerManager::class.java).isInteractive) setScreenOff(false) else closeNetwork()
    }
  }

  /** If the device sleeps before the network is closed, the packets of a computer wake it again and again. */
  private fun closeNetwork() {
    setScreenOff(true)
    val power = getSystemService(PowerManager::class.java)
    val lock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "paige:close-network")
    lock.acquire(CLOSE_TIME)
    thread {
      waitForBackground()
      // After the limit, the system released it already.
      runCatching { lock.release() }
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    webView.addJavascriptInterface(Bridge(), "PaigeActivity")
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    receive(intent)
  }

  private val refreshBoox = Runnable { BooxScreen.refresh() }

  /** src/shell.js, src/log/share.ts, src/ui/theme.ts and src/reader/index.tsx call this object. */
  inner class Bridge {
    @JavascriptInterface
    fun shareText(name: String, text: String) = share(name, text)

    @JavascriptInterface
    fun touch(ownMenu: Boolean) {
      this@MainActivity.ownMenu = ownMenu
    }

    @JavascriptInterface
    fun refreshScreen() {
      // The new page must be on the screen first. Fast page turns need only one refresh.
      webView?.run {
        removeCallbacks(refreshBoox)
        postDelayed(refreshBoox, 250)
      }
    }

    /** src/ui/theme.ts uses this to save energy. */
    @JavascriptInterface
    fun isEink() = BooxScreen.isBoox

    /** The same vibrations as the selection of the system. The settings of the user apply. */
    @JavascriptInterface
    fun feel(press: Boolean) {
      val kind = when {
        press -> HapticFeedbackConstants.LONG_PRESS
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1 -> HapticFeedbackConstants.TEXT_HANDLE_MOVE
        else -> return
      }
      webView?.run { post { performHapticFeedback(kind) } }
    }

    /** The back gesture does not start next to these heights, in CSS pixels. A negative height is no place. */
    @JavascriptInterface
    fun keepEdges(first: Float, second: Float) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
      webView?.run {
        val density = resources.displayMetrics.density
        // The system accepts at most 200 dp for each side.
        val areas = listOf(first, second).filter { it >= 0 }.map {
          Rect(0, ((it - 50) * density).toInt(), width, ((it + 50) * density).toInt())
        }
        post { systemGestureExclusionRects = areas }
      }
    }

    /** `paper` is the background colour of the page, for example `#f6f8f4`. */
    @JavascriptInterface
    fun update(reading: Boolean, paper: String) {
      this@MainActivity.reading = reading
      val color = runCatching { Color.parseColor(paper) }.getOrNull() ?: return
      runOnUiThread {
        findViewById<View>(android.R.id.content).setBackgroundColor(color)
        val light = Color.luminance(color) > 0.5
        WindowCompat.getInsetsController(window, window.decorView).run {
          isAppearanceLightStatusBars = light
          isAppearanceLightNavigationBars = light
        }
      }
    }
  }

  /** Opens the share sheet with a text file. The other app can read only this file. */
  private fun share(name: String, text: String) {
    val directory = File(cacheDir, "shared")
    // The last file is not necessary any more.
    directory.deleteRecursively()
    directory.mkdirs()
    val file = File(directory, File(name).name)
    file.writeText(text)
    val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
    val send = Intent(Intent.ACTION_SEND)
      .setType("text/plain")
      .putExtra(Intent.EXTRA_STREAM, uri)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    // The share sheet needs this to show the name of the file and to pass the permission on.
    send.clipData = ClipData.newRawUri(name, uri)
    startActivity(Intent.createChooser(send, null))
  }

  private fun send(script: String, reply: ((String) -> Unit)? = null) {
    webView?.evaluateJavascript(script, reply)
  }

  /** The volume keys turn pages, but only while the reader is open. */
  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val direction = when (event.keyCode) {
      KeyEvent.KEYCODE_VOLUME_UP -> "up"
      KeyEvent.KEYCODE_VOLUME_DOWN -> "down"
      else -> null
    }
    if (direction == null || !reading) return super.dispatchKeyEvent(event)
    if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
      send("window.dispatchEvent(new CustomEvent('paige:volume', { detail: '$direction' }))")
    }
    return true
  }

  /** The reader has its own menu for selected text, so the menu of the system does not open there. */
  override fun onWindowStartingActionMode(callback: ActionMode.Callback, type: Int): ActionMode? =
    if (ownMenu && type == ActionMode.TYPE_FLOATING) HiddenMenu(callback)
    else super.onWindowStartingActionMode(callback, type)

  /** Without an action mode, the WebView removes the selection. This one is active but shows nothing. */
  private inner class HiddenMenu(private val callback: ActionMode.Callback) : ActionMode() {
    private val menu = PopupMenu(this@MainActivity, window.decorView).menu

    init {
      type = TYPE_FLOATING
    }

    override fun finish() = callback.onDestroyActionMode(this)
    override fun getMenu(): Menu = menu
    override fun getMenuInflater() = MenuInflater(this@MainActivity)
    override fun invalidate() = Unit
    override fun getTitle(): CharSequence? = null
    override fun setTitle(title: CharSequence?) = Unit
    override fun setTitle(id: Int) = Unit
    override fun getSubtitle(): CharSequence? = null
    override fun setSubtitle(subtitle: CharSequence?) = Unit
    override fun setSubtitle(id: Int) = Unit
    override fun getCustomView(): View? = null
    override fun setCustomView(view: View?) = Unit
  }

  /** The interface cancels the event when it closes something. If not, the app goes to the background. */
  private fun goBack() {
    if (webView == null) return finish()
    send("window.dispatchEvent(new Event('paige:back', { cancelable: true }))") { goesOn ->
      if (goesOn != "false") moveTaskToBack(true)
    }
  }

  private fun warnAboutOldWebView() {
    val major = version.substringBefore('.').toIntOrNull() ?: return
    if (major >= OLDEST_WEBVIEW) return
    AlertDialog.Builder(this).setMessage(R.string.old_webview).setPositiveButton(android.R.string.ok, null).show()
  }

  private fun receive(intent: Intent) {
    val uris = when (intent.action) {
      Intent.ACTION_VIEW -> listOfNotNull(intent.data)
      Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
      Intent.ACTION_SEND_MULTIPLE ->
        IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
      else -> return
    }
    val foreign = uris.filter { it.scheme == "content" && !isOwn(it) }
    if (foreign.isEmpty()) return
    // The permission to read the file ends with this activity, so the app copies it now.
    thread {
      val failed = foreign.count { uri -> runCatching { copy(uri) }.isFailure }
      runOnUiThread {
        if (failed > 0) Toast.makeText(this, R.string.unreadable, Toast.LENGTH_LONG).show()
        send("window.dispatchEvent(new Event('paige:opened'))")
      }
    }
  }

  /**
   * Another app must not make this app read its own private files.
   * The number of a user can come before the authority: `0@com.example`.
   */
  private fun isOwn(uri: Uri): Boolean {
    val authority = uri.authority?.substringAfterLast('@') ?: return true
    return packageManager.resolveContentProvider(authority, 0)?.packageName == packageName
  }

  /** The file system permits 255 bytes. This keeps the end, which has the file type. */
  private fun shorten(name: String): String {
    var short = name.takeLast(255)
    while (short.toByteArray().size > 255) short = short.drop(1)
    return short
  }

  /** Copies a file to `opened/<ID>/<name>` in the cache. src-tauri/src/files.rs reads it there. */
  private fun copy(uri: Uri) {
    val name = contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
      if (it.moveToFirst()) it.getString(0) else null
    } ?: uri.lastPathSegment
    val id = UUID.randomUUID().toString()
    val work = File(cacheDir, "opening/$id")
    try {
      check(work.mkdirs())
      // `File.name` removes directories from the name.
      val target = File(work, shorten(File(name ?: "").name.ifEmpty { "book.epub" }))
      val input = checkNotNull(contentResolver.openInputStream(uri))
      input.use { source -> target.outputStream().use { copyLimited(source, it) } }
      val opened = File(cacheDir, "opened")
      opened.mkdirs()
      // Only complete files get into the directory that the shell reads.
      check(work.renameTo(File(opened, id)))
    } finally {
      work.deleteRecursively()
    }
  }

  private fun copyLimited(source: java.io.InputStream, target: java.io.OutputStream) {
    val buffer = ByteArray(64 * 1024)
    var left = LIMIT
    while (left > 0) {
      val count = source.read(buffer, 0, minOf(left, buffer.size.toLong()).toInt())
      if (count < 0) return
      target.write(buffer, 0, count)
      left -= count
    }
  }
}
