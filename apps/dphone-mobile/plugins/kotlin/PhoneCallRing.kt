// #1112 (ADR-039 item 6): copied into the Android project by plugins/phone-call-ring.js; edit it there, not in android/
package app.dcontact.dphone

import android.app.Activity
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.RingtoneManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService
import java.lang.ref.WeakReference

/**
 * Telephony's Phone call push is a data message: this service rings for it with a call notification. On a locked or
 * dark screen its full-screen intent shows [IncomingCallActivity], a call screen of its own that holds no data of the
 * app; the app itself never shows over the lock screen. Opening the app (after unlocking) brings it online so its
 * Phone line rings in time. Every other message and the token stay with expo-notifications.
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
  const val EXTRA_CALL_ID = "app.dcontact.dphone.CALL_ID"
  val CALL_ID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
  /** one notification per call: the end of one call never silences another */
  private const val TAG_PREFIX = "phone-call:"
  private fun tag(callId: String) = "$TAG_PREFIX$callId"
  private const val ID = 1112
  /** Telephony stops the ringing with ENDED_PUSH_TYPE; this is the fallback when that push is lost */
  const val TIMEOUT_MS = 60_000L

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
    val requestCode = callId.hashCode()
    val immutable = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val openApp = PendingIntent.getActivity(context, requestCode, openAppIntent(context), immutable)
    val callScreen = PendingIntent.getActivity(
      context,
      requestCode,
      Intent(context, IncomingCallActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION),
      immutable,
    )
    val dismiss = PendingIntent.getBroadcast(
      context,
      requestCode,
      Intent(context, PhoneCallDismissReceiver::class.java).putExtra(EXTRA_CALL_ID, callId),
      immutable,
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
      .setContentIntent(openApp)
      // locked or dark screen: the call screen below; in use: a heads-up with the same two choices
      .setFullScreenIntent(callScreen, true)
      .addAction(0, context.getString(R.string.dphone_call_dismiss), dismiss)
      .addAction(0, context.getString(R.string.dphone_call_open), openApp)
      .build()
    // ring until the app opens (which clears the shade), the call ends, or the timeout
    notification.flags = notification.flags or Notification.FLAG_INSISTENT
    try {
      manager.notify(tag(callId), ID, notification)
      // a lit screen turns the full-screen intent into a heads-up: wake it only when that intent is refused
      if (Build.VERSION.SDK_INT >= 34 && !manager.canUseFullScreenIntent()) wakeScreen(context)
    } catch (error: SecurityException) {
      // the app may not post notifications any more: the call rings the user's other devices after the wait
      Log.w("DPhone", "phone call notification not shown")
    }
  }

  /** stops this phone ringing for the call; the call itself goes on ringing the user's other devices */
  fun stop(context: Context, callId: String) {
    context.getSystemService(NotificationManager::class.java)?.cancel(tag(callId), ID)
    IncomingCallActivity.refresh()
  }

  /** the calls still ringing on this phone: their notifications are the one record (timeout, end push, dismiss) */
  fun ringingCalls(context: Context): List<String> =
    context.getSystemService(NotificationManager::class.java)
      ?.activeNotifications
      ?.filter { it.id == ID && it.tag?.startsWith(TAG_PREFIX) == true }
      ?.map { it.tag.removePrefix(TAG_PREFIX) }
      .orEmpty()

  fun openAppIntent(context: Context): Intent =
    Intent(context, MainActivity::class.java)
      .setAction(Intent.ACTION_MAIN)
      .addCategory(Intent.CATEGORY_LAUNCHER)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

  /** lights the screen when the full-screen intent is not allowed (Android 14+ may refuse it to this app) */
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
}

/** "Not on this phone" from the heads-up: stops the ringing here, the call goes on elsewhere */
class PhoneCallDismissReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val callId = intent.getStringExtra(PhoneCallRing.EXTRA_CALL_ID) ?: return
    if (PhoneCallRing.CALL_ID.matches(callId)) PhoneCallRing.stop(context, callId)
  }
}

/**
 * The call screen over the lock screen. It holds nothing of the app (no caller, no customer): only the two choices.
 * "Answer in D-Phone" asks the user to unlock, then opens the app, which comes online and rings with the call;
 * "Not on this phone" stops the ringing here. It is not exported: only the notification can start it.
 */
class IncomingCallActivity : Activity() {
  private val handler = Handler(Looper.getMainLooper())
  private val check = object : Runnable {
    override fun run() {
      if (finishIfSilent()) return
      handler.postDelayed(this, CHECK_MS)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      setShowWhenLocked(true)
      setTurnScreenOn(true)
    } else {
      @Suppress("DEPRECATION")
      window.addFlags(
        WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
      )
    }
    current = WeakReference(this)
    setContentView(layout())
  }

  /**
   * The screen stays while any call rings here, and it reads that from the notifications every time it shows:
   * an end push that came before the screen, a timeout during deep sleep or a second call all settle on resume.
   */
  override fun onResume() {
    super.onResume()
    handler.removeCallbacks(check)
    check.run()
  }

  override fun onPause() {
    handler.removeCallbacks(check)
    super.onPause()
  }

  override fun onDestroy() {
    handler.removeCallbacksAndMessages(null)
    if (current?.get() === this) current = null
    super.onDestroy()
  }

  private fun finishIfSilent(): Boolean {
    if (PhoneCallRing.ringingCalls(this).isNotEmpty()) return false
    finish()
    return true
  }

  private fun answer() {
    val open = open@{
      // the call ended while the user unlocked: no app to open for it
      if (isFinishing || isDestroyed) return@open
      startActivity(PhoneCallRing.openAppIntent(this))
      finish()
    }
    val keyguard = getSystemService(KeyguardManager::class.java)
    if (keyguard == null || !keyguard.isKeyguardLocked || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      // before Android 8 the app opens behind the lock screen (it never shows over it) and the user unlocks to it
      open()
      return
    }
    keyguard.requestDismissKeyguard(
      this,
      object : KeyguardManager.KeyguardDismissCallback() {
        override fun onDismissSucceeded() = open()
      },
    )
  }

  /** "Not on this phone" stops every call ringing here: the screen stands for all of them */
  private fun dismiss() {
    PhoneCallRing.ringingCalls(this).forEach { PhoneCallRing.stop(this, it) }
    finish()
  }

  private fun dp(value: Int) =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

  /** the colors of the app's light theme (apps/dphone-mobile/src/palette.ts): bg, text, muted, accept, decline */
  private fun layout(): LinearLayout {
    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      setBackgroundColor(Color.parseColor("#f4f7fb"))
      setPadding(dp(24), dp(96), dp(24), dp(48))
    }
    root.addView(
      TextView(this).apply {
        text = getString(R.string.dphone_push_phone_call_title)
        setTextColor(Color.parseColor("#0f172a"))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 28f)
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
      },
    )
    root.addView(
      TextView(this).apply {
        text = getString(R.string.dphone_call_screen_body)
        setTextColor(Color.parseColor("#475569"))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
        gravity = Gravity.CENTER
        setPadding(0, dp(12), 0, 0)
      },
      LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT),
    )
    root.addView(
      LinearLayout(this),
      LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f),
    )
    root.addView(button(R.string.dphone_call_open, "#16a34a") { answer() }, buttonParams())
    root.addView(button(R.string.dphone_call_dismiss, "#dc2626") { dismiss() }, buttonParams())
    return root
  }

  private fun buttonParams() =
    LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
      topMargin = dp(12)
    }

  private fun button(label: Int, color: String, onPress: () -> Unit) =
    Button(this).apply {
      text = getString(label)
      isAllCaps = false
      // grows with the user's font size
      minHeight = dp(56)
      setPadding(dp(16), dp(12), dp(16), dp(12))
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
      background = GradientDrawable().apply {
        setColor(Color.parseColor(color))
        cornerRadius = dp(28).toFloat()
      }
      setOnClickListener { onPress() }
    }

  companion object {
    private const val CHECK_MS = 1_000L
    @Volatile private var current: WeakReference<IncomingCallActivity>? = null

    /** a call ended or was answered elsewhere: the screen goes once no call rings here */
    fun refresh() {
      val activity = current?.get() ?: return
      activity.runOnUiThread { if (!activity.isFinishing) activity.finishIfSilent() }
    }
  }
}
