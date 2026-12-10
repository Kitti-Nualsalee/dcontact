/**
 * #1112 (ADR-039 item 6): the push that wakes D-Phone for a Phone call while it is in the background.
 *
 * Telephony sends an FCM notification on the `phone-call` channel before it rings the user's devices; tapping it
 * opens the app, which comes online and registers its Phone line in time for the call. The token goes to the Hub
 * through `DeviceClient.setPushToken`. A build without `google-services.json` has no push: the token is null.
 */
import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { i18n } from './i18n';

export const PHONE_CALL_CHANNEL = 'phone-call';

function pushBuilt(): boolean {
  return Platform.OS === 'android' && Constants.expoConfig?.extra?.push === true;
}

/** the device's FCM token, or null when this build has no push or the user turned notifications off */
export async function pushToken(): Promise<string | null> {
  if (!pushBuilt()) return null;
  try {
    // a heads-up notification with sound, shown on the lock screen
    await Notifications.setNotificationChannelAsync(PHONE_CALL_CHANNEL, {
      name: i18n.t('push.channelName'),
      importance: Notifications.AndroidImportance.MAX,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      vibrationPattern: [0, 800, 1200, 800],
      sound: 'default',
    });
    const current = await Notifications.getPermissionsAsync();
    const permission = current.granted ? current : await Notifications.requestPermissionsAsync();
    if (!permission.granted) return null;
    const token = await Notifications.getDevicePushTokenAsync();
    return typeof token.data === 'string' && token.data ? token.data : null;
  } catch (error) {
    // no Google Play services (some emulators) or FCM unreachable: the app still rings while it is open
    console.warn('push token unavailable', error instanceof Error ? error.message : String(error));
    return null;
  }
}

/** FCM may rotate the token; the listener hands the new one to the Hub */
export function onPushTokenChange(listener: (token: string) => void): () => void {
  if (!pushBuilt()) return () => undefined;
  const subscription = Notifications.addPushTokenListener((token) => {
    if (typeof token.data === 'string' && token.data) listener(token.data);
  });
  return () => subscription.remove();
}

/** the call the notification was about is over or answered: take it off the shade */
export async function clearPhoneCallNotifications(): Promise<void> {
  if (!pushBuilt()) return;
  await Notifications.dismissAllNotificationsAsync().catch(() => undefined);
}
