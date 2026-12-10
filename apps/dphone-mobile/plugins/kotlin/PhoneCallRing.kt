// #1112 (ADR-039 item 6): copied into the Android project by plugins/phone-call-ring.js; edit it there, not in android/
package app.dcontact.dphone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.RingtoneManager
import android.os.Build
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService

/**
 * Telephony's Phone call push is a data message: this service rings for it with a call notification that wakes the
 * screen; tapping it opens D-Phone (after the user unlocks: the app never shows over the lock screen), so the app
 * comes online and its Phone line rings in time. Every other message and the token stay with expo-notifications.
 */
class PhoneCallMessagingService : ExpoFirebaseMessagingService() {
  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    val callId = remoteMessage.data["callId"]?.takeIf { PhoneCallRing.CALL_ID.matches(it) }
    when (remoteMessage.data["type"]) {
      PhoneCallRing.PUSH_TYPE -> callId?.let { PhoneCallRing.show(this, it) }
      PhoneCallRing.ENDED_PUSH_TYPE -> callId?.let { PhoneCallRing.stop(this, it) }
      else -> super.onMessageReceived(remoteMessage)
    }
  }
}

object PhoneCallRing {
  const val PUSH_TYPE = "phone_call"
  /** the call was answered on another device or is over */
  const val ENDED_PUSH_TYPE = "phone_call_end"
  const val CHANNEL = "phone-ring"
  val CALL_ID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
  /** one notification per call: the end of one call never silences another */
  private fun tag(callId: String) = "phone-call:$callId"
  private const val ID = 1112
  /** Telephony stops the ringing with ENDED_PUSH_TYPE; this is the fallback when that push is lost */
  private const val TIMEOUT_MS = 60_000L

  fun show(context: Context, callId: String) {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    if (!manager.areNotificationsEnabled()) {
      // the user turned notifications off: the call rings the user's other devices after Telephony's wait
      Log.w("DPhone", "phone call notification blocked")
      return
    }
    val ringtone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
    // created every time: Android keeps the user's sound and importance and only updates the name (language)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(
        CHANNEL,
        context.getString(R.string.dphone_push_channel_name),
        NotificationManager.IMPORTANCE_HIGH,
      )
      channel.setSound(
        ringtone,
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
          .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
          .build(),
      )
      channel.enableVibration(true)
      channel.vibrationPattern = longArrayOf(0, 800, 1200, 800)
      channel.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      manager.createNotificationChannel(channel)
    }
    val open = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val pending = PendingIntent.getActivity(
      context,
      ID,
      open,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val notification = NotificationCompat.Builder(context, CHANNEL)
      .setSmallIcon(context.applicationInfo.icon)
      .setContentTitle(context.getString(R.string.dphone_push_phone_call_title))
      .setContentText(context.getString(R.string.dphone_push_phone_call_body))
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setSound(ringtone, AudioManager.STREAM_RING)
      .setVibrate(longArrayOf(0, 800, 1200, 800))
      .setAutoCancel(true)
      .setTimeoutAfter(TIMEOUT_MS)
      // no full-screen intent: it would start the app behind the lock screen, which then counts as opened and
      // stops the ringing. The notification rings on the lock screen; tapping it (after unlocking) opens the app
      .setContentIntent(pending)
      .build()
    // ring until the app opens (which clears the shade) or the timeout
    notification.flags = notification.flags or Notification.FLAG_INSISTENT
    try {
      manager.notify(tag(callId), ID, notification)
      wakeScreen(context)
    } catch (error: SecurityException) {
      // the app may not post notifications any more: the call rings the user's other devices after the wait
      Log.w("DPhone", "phone call notification not shown")
    }
  }

  /** lights the screen so the ringing call shows on the lock screen; released by itself */
  private fun wakeScreen(context: Context) {
    val power = context.getSystemService(PowerManager::class.java) ?: return
    if (power.isInteractive) return
    @Suppress("DEPRECATION")
    power
      .newWakeLock(
        PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP,
        "DPhone:phone-call",
      )
      .acquire(10_000L)
  }

  fun stop(context: Context, callId: String) {
    context.getSystemService(NotificationManager::class.java)?.cancel(tag(callId), ID)
  }
}
