package com.slax.paige

import android.annotation.SuppressLint
import android.os.Build
import android.os.IBinder
import android.os.Parcel
import android.util.Log

/**
 * The full refresh of a BOOX screen. It removes the ghost of the page before.
 *
 * debt: BOOX does not document this call. Android hides the methods of the BOOX SDK from apps for new Android versions,
 * so this sends the same request to the display service. It is known from the firmware versions 4.2 and 4.3.
 * If a new firmware changes it, the screen only keeps the ghost. Then use a public method of BOOX, if one works.
 */
object BooxScreen {
  /** `repaintEverything(mode)` of the BOOX firmware. */
  private const val REPAINT = 0xff0023

  /** `UI_GC_MODE` of the BOOX firmware: all greys, the full screen. */
  private const val FULL = 0x62

  private val isBoox = listOf(Build.MANUFACTURER, Build.BRAND).any { it.equals("onyx", ignoreCase = true) }

  fun refresh() {
    if (!isBoox) return
    runCatching { check(send()) { "the display service refused the request" } }
      .onFailure { Log.w("Paige", "no full refresh of the screen", it) }
  }

  @SuppressLint("PrivateApi")
  private fun send(): Boolean {
    val services = Class.forName("android.os.ServiceManager")
    val display = services.getMethod("getService", String::class.java).invoke(null, "SurfaceFlinger") as IBinder
    val data = Parcel.obtain()
    val reply = Parcel.obtain()
    try {
      data.writeInterfaceToken("android.ui.ISurfaceComposer")
      data.writeInt(FULL)
      return display.transact(REPAINT, data, reply, 0)
    } finally {
      reply.recycle()
      data.recycle()
    }
  }
}
