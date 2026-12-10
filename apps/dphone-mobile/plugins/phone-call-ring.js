/**
 * #1112 (ADR-039 item 6): rings for Telephony's Phone call push like a phone call on Android.
 *
 * The push is a data message (apps/telephony/src/fcm-push.ts). `plugins/kotlin/PhoneCallRing.kt` subclasses the
 * expo-notifications messaging service (whose intent filter has priority -1, so this one wins) and, for a Phone call,
 * posts a call notification on its own ringtone channel and lights the screen: it rings on the lock screen, and the
 * app opens once the user taps it and unlocks. No full-screen intent: it would start the whole app (customers,
 * calls) behind or over the lock screen; a call screen of its own over the lock screen is a later round.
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
// the version expo-notifications builds against: the service subclass needs the RemoteMessage type at compile time
const FIREBASE_MESSAGING = "implementation 'com.google.firebase:firebase-messaging:25.0.1'";

function withService(config) {
  return withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults;
    // the ringing call lights the screen for a few seconds (PhoneCallRing.wakeScreen)
    AndroidConfig.Permissions.ensurePermissions(manifest, ['android.permission.WAKE_LOCK']);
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
