// #1112 (ADR-039 item 6): copied into the Android project by plugins/phone-call-ring.js; edit it there, not in android/
package app.dcontact.dphone

import android.app.Activity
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
import android.util.Log
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService

/**
 * Telephony's Phone call push is a data message: this service rings for it with a call notification that opens
 * D-Phone full screen, over the lock screen, so the app comes online and its Phone line rings in time. Every other
 * message and the token stay with expo-notifications.
 */
class PhoneCallMessagingService : ExpoFirebaseMessagingService() {
  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    when (remoteMessage.data["type"]) {
      PhoneCallRing.PUSH_TYPE -> PhoneCallRing.show(this)
      PhoneCallRing.ENDED_PUSH_TYPE -> PhoneCallRing.stop(this)
      else -> super.onMessageReceived(remoteMessage)
    }
  }
}

object PhoneCallRing {
  const val PUSH_TYPE = "phone_call"
  /** the call was answered on another device or is over */
  const val ENDED_PUSH_TYPE = "phone_call_end"
  const val CHANNEL = "phone-ring"
  const val EXTRA = "app.dcontact.dphone.PHONE_CALL"
  private const val TAG = "phone-call"
  private const val ID = 1112
  /** Telephony stops the ringing with ENDED_PUSH_TYPE; this is the fallback when that push is lost */
  private const val TIMEOUT_MS = 60_000L

  fun show(context: Context) {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    val ringtone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager.getNotificationChannel(CHANNEL) == null) {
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
    val open = Intent(context, MainActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      .putExtra(EXTRA, true)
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
      .setContentIntent(pending)
      // Android launches this when the screen is off or locked, and shows a heads-up otherwise
      .setFullScreenIntent(pending, true)
      .build()
    // ring until the app opens (which clears the shade) or the timeout
    notification.flags = notification.flags or Notification.FLAG_INSISTENT
    try {
      manager.notify(TAG, ID, notification)
    } catch (error: SecurityException) {
      // notifications are off for the app: the call still rings the user's other devices
      Log.w("DPhone", "phone call notification not shown")
    }
  }

  fun stop(context: Context) {
    context.getSystemService(NotificationManager::class.java)?.cancel(TAG, ID)
  }

  /** the activity shows over the lock screen and turns the screen on only for a launch from the call notification */
  fun overLockScreen(activity: Activity, on: Boolean) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      activity.setShowWhenLocked(on)
      activity.setTurnScreenOn(on)
    } else {
      @Suppress("DEPRECATION")
      val flags = WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
      if (on) activity.window.addFlags(flags) else activity.window.clearFlags(flags)
    }
  }
}
