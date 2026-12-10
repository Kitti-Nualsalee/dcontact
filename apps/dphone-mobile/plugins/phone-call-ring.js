/**
 * #1112 (ADR-039 item 6): rings for Telephony's Phone call push like a phone call on Android.
 *
 * The push is a data message (apps/telephony/src/fcm-push.ts). `plugins/android/PhoneCallRing.kt` subclasses the
 * expo-notifications messaging service (whose intent filter has priority -1, so this one wins) and, for a Phone call,
 * posts a call notification on its own ringtone channel with a full-screen intent that opens D-Phone over the lock
 * screen. MainActivity shows over the lock screen only for that launch and drops it as soon as it stops.
 */
const fs = require('node:fs');
const path = require('node:path');
const {
  AndroidConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withMainActivity,
} = require('expo/config-plugins');

const PACKAGE = 'app.dcontact.dphone';
const SERVICE = '.PhoneCallMessagingService';
// the version expo-notifications builds against: the service subclass needs the RemoteMessage type at compile time
const FIREBASE_MESSAGING = "implementation 'com.google.firebase:firebase-messaging:25.0.1'";

function withService(config) {
  return withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults;
    AndroidConfig.Permissions.ensurePermissions(manifest, [
      'android.permission.USE_FULL_SCREEN_INTENT',
    ]);
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    application.service = (application.service ?? []).filter(
      (service) => service.$['android:name'] !== SERVICE,
    );
    application.service.push({
      $: { 'android:name': SERVICE, 'android:exported': 'false' },
      'intent-filter': [
        { action: [{ $: { 'android:name': 'com.google.firebase.MESSAGING_EVENT' } }] },
      ],
    });
    return modConfig;
  });
}

function withFirebaseMessaging(config) {
  return withAppBuildGradle(config, (modConfig) => {
    if (!modConfig.modResults.contents.includes(FIREBASE_MESSAGING))
      modConfig.modResults.contents = modConfig.modResults.contents.replace(
        /dependencies\s*\{/,
        (match) => `${match}\n    ${FIREBASE_MESSAGING}`,
      );
    return modConfig;
  });
}

const ACTIVITY_MARK = '// #1112 phone call over the lock screen';

function withLockScreenLaunch(config) {
  return withMainActivity(config, (modConfig) => {
    let contents = modConfig.modResults.contents;
    if (contents.includes(ACTIVITY_MARK)) return modConfig;
    contents = contents.replace(
      'import android.os.Bundle\n',
      'import android.content.Intent\nimport android.os.Bundle\nimport androidx.lifecycle.Lifecycle\nimport androidx.lifecycle.LifecycleEventObserver\n',
    );
    contents = contents.replace(
      /super\.onCreate\(null\)\n/,
      (match) =>
        `${match}    ${ACTIVITY_MARK}: only a launch from the call notification, and only until the app stops\n` +
        '    showForPhoneCall(intent)\n' +
        '    lifecycle.addObserver(LifecycleEventObserver { _, event ->\n' +
        '      if (event == Lifecycle.Event.ON_STOP) PhoneCallRing.overLockScreen(this, false)\n' +
        '    })\n',
    );
    contents = contents.replace(
      /\n}\s*$/,
      '\n\n' +
        '  override fun onNewIntent(intent: Intent) {\n' +
        '    super.onNewIntent(intent)\n' +
        '    showForPhoneCall(intent)\n' +
        '  }\n\n' +
        '  private fun showForPhoneCall(intent: Intent?) {\n' +
        '    if (intent?.getBooleanExtra(PhoneCallRing.EXTRA, false) != true) return\n' +
        '    intent.removeExtra(PhoneCallRing.EXTRA)\n' +
        '    PhoneCallRing.overLockScreen(this, true)\n' +
        '  }\n' +
        '}\n',
    );
    if (!contents.includes('showForPhoneCall(intent)\n    lifecycle'))
      throw new Error('phone-call-ring: MainActivity.kt changed shape; update the plugin');
    modConfig.modResults.contents = contents;
    return modConfig;
  });
}

function withSource(config) {
  return withDangerousMod(config, [
    'android',
    (modConfig) => {
      const target = path.join(
        modConfig.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'java',
        ...PACKAGE.split('.'),
      );
      fs.mkdirSync(target, { recursive: true });
      fs.copyFileSync(
        path.join(__dirname, 'android', 'PhoneCallRing.kt'),
        path.join(target, 'PhoneCallRing.kt'),
      );
      return modConfig;
    },
  ]);
}

module.exports = function withPhoneCallRing(config) {
  return withSource(withLockScreenLaunch(withFirebaseMessaging(withService(config))));
};
