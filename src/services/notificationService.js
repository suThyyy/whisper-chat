import Constants from 'expo-constants';
import { Platform } from 'react-native';

const isExpoGoAndroid =
  Platform.OS === 'android'
  && (
    Constants.executionEnvironment === 'storeClient'
      || Constants.appOwnership === 'expo'
  );

let notificationsEnabled = false;
let notificationsModulePromise;
let notificationHandlerConfigured = false;

const getNotificationsModule = async () => {
  if (isExpoGoAndroid) {
    return null;
  }

  if (!notificationsModulePromise) {
    notificationsModulePromise = import('expo-notifications').then((Notifications) => {
      if (!notificationHandlerConfigured) {
        Notifications.setNotificationHandler({
          handleNotification: async () => ({
            shouldPlaySound: true,
            shouldSetBadge: false,
            shouldShowBanner: true,
            shouldShowList: true,
          }),
        });
        notificationHandlerConfigured = true;
      }

      return Notifications;
    });
  }

  return notificationsModulePromise;
};

export const configureNotifications = async () => {
  try {
    if (isExpoGoAndroid) {
      notificationsEnabled = false;
      console.log(
        'Skipping expo-notifications setup in Expo Go for Android. Use a development build for push features.'
      );
      return false;
    }

    const Notifications = await getNotificationsModule();

    if (!Notifications) {
      notificationsEnabled = false;
      return false;
    }

    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('messages', {
        name: 'Messages',
        importance: Notifications.AndroidImportance.DEFAULT,
      });
    }

    const settings = await Notifications.getPermissionsAsync();

    if (settings.granted) {
      notificationsEnabled = true;
      return true;
    }

    const requestedSettings = await Notifications.requestPermissionsAsync();
    notificationsEnabled = requestedSettings.granted;
    return notificationsEnabled;
  } catch (error) {
    console.log('Notification setup failed', error);
    notificationsEnabled = false;
    return false;
  }
};

export const getExpoPushToken = async ({ notifications, constants = Constants } = {}) => {
  try {
    if (!notifications && isExpoGoAndroid) {
      return null;
    }

    const Notifications = notifications || (await getNotificationsModule());

    if (!Notifications || typeof Notifications.getExpoPushTokenAsync !== 'function') {
      return null;
    }

    if (typeof Notifications.getPermissionsAsync === 'function') {
      let settings = await Notifications.getPermissionsAsync();

      if (!settings?.granted && typeof Notifications.requestPermissionsAsync === 'function') {
        settings = await Notifications.requestPermissionsAsync();
      }

      if (!settings?.granted) {
        return null;
      }
    }

    const projectId =
      constants?.easConfig?.projectId || constants?.expoConfig?.extra?.eas?.projectId;
    const result = await Notifications.getExpoPushTokenAsync(
      projectId ? { projectId } : undefined
    );
    const token = result && typeof result.data === 'string' ? result.data.trim() : '';

    return token.length >= 10 ? token : null;
  } catch (error) {
    return null;
  }
};

export const registerDevicePushToken = async ({
  deviceId,
  request,
  getToken = getExpoPushToken,
} = {}) => {
  try {
    if (!deviceId || typeof request !== 'function') {
      return false;
    }

    const token = await getToken();

    if (typeof token !== 'string' || token.length < 10) {
      return false;
    }

    await request({
      body: { provider: 'expo', token },
      method: 'PUT',
      path: `/devices/${encodeURIComponent(String(deviceId))}/push-token`,
    });

    return true;
  } catch (error) {
    return false;
  }
};

export const unregisterDevicePushToken = async ({ deviceId, request } = {}) => {
  try {
    if (!deviceId || typeof request !== 'function') {
      return false;
    }

    await request({
      method: 'DELETE',
      path: `/devices/${encodeURIComponent(String(deviceId))}/push-token`,
    });

    return true;
  } catch (error) {
    return false;
  }
};

export const scheduleChatNotification = async ({ body, chatId, title }) => {
  if (!notificationsEnabled) {
    return;
  }

  const Notifications = await getNotificationsModule();

  if (!Notifications) {
    return;
  }

  await Notifications.scheduleNotificationAsync({
    content: {
      title,
      body,
      data: { chatId },
    },
    trigger: null,
  });
};
