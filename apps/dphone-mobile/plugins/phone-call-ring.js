/**
 * #1112 (ADR-039 item 6): rings for Telephony's Phone call push like a phone call on Android.
 *
 * The push is a data message (apps/telephony/src/fcm-push.ts). `plugins/kotlin/PhoneCallRing.kt` subclasses the
 * expo-notifications messaging service (whose intent filter has priority -1, so this one wins) and, for a Phone call,
 * posts a call notification on its own ringtone channel. On a locked or dark screen the full-screen intent shows
 * IncomingCallActivity, a call screen of its own with no data of the app; "Answer in D-Phone" unlocks and opens the
 * app. The app itself never shows over the lock screen: it holds customers and calls.
 */
const fs = require('node:fs');
const path = require('node:path');
const {
  AndroidConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
} = require('expo/config-plugins');

const PACKAGE = 'app.dcontact.dphone';
const SERVICE = '.PhoneCallMessagingService';
const CALL_SCREEN = '.IncomingCallActivity';
const DISMISS = '.PhoneCallDismissReceiver';
// the version expo-notifications builds against: the service subclass needs the RemoteMessage type at compile time
const FIREBASE_MESSAGING = "implementation 'com.google.firebase:firebase-messaging:25.0.1'";

function withService(config) {
  return withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults;
    // the call screen over the lock screen, and the screen lit when Android refuses the full-screen intent
    AndroidConfig.Permissions.ensurePermissions(manifest, [
      'android.permission.USE_FULL_SCREEN_INTENT',
      'android.permission.WAKE_LOCK',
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
    // not exported: only the call notification starts the call screen and the "not on this phone" receiver
    application.activity = (application.activity ?? []).filter(
      (activity) => activity.$['android:name'] !== CALL_SCREEN,
    );
    application.activity.push({
      $: {
        'android:name': CALL_SCREEN,
        'android:exported': 'false',
        'android:excludeFromRecents': 'true',
        // its own task: showing it never brings the app (with its data) to the front
        'android:taskAffinity': '',
        'android:launchMode': 'singleTask',
        'android:screenOrientation': 'portrait',
        'android:theme': '@android:style/Theme.Material.Light.NoActionBar',
      },
    });
    application.receiver = (application.receiver ?? []).filter(
      (receiver) => receiver.$['android:name'] !== DISMISS,
    );
    application.receiver.push({ $: { 'android:name': DISMISS, 'android:exported': 'false' } });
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
        path.join(__dirname, 'kotlin', 'PhoneCallRing.kt'),
        path.join(target, 'PhoneCallRing.kt'),
      );
      return modConfig;
    },
  ]);
}

module.exports = function withPhoneCallRing(config) {
  return withSource(withFirebaseMessaging(withService(config)));
};
