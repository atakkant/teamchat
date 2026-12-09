import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { api } from "./api";

// Show notifications as banners even while the app is open (the chat screen hides
// pushes for the channel you're looking at, because the server skips online users).
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

/**
 * Asks for permission, gets this device's Expo push token and registers it with the Worker.
 * Returns the token, or null if push isn't available (simulator, permission denied, no EAS project).
 */
export async function registerForPush(authToken: string): Promise<string | null> {
  if (Platform.OS === "android") {
    await Notifications.setNotificationChannelAsync("messages", {
      name: "Messages",
      importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 200, 100, 200],
    });
    // Separate channel so people can give alerts their own sound/volume in Android settings,
    // and allow them through Do Not Disturb.
    await Notifications.setNotificationChannelAsync("alerts", {
      name: "Alerts (critical & warning)",
      description: "Server down, errors and other alerts from your systems",
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 500, 200, 500, 200, 500],
      lightColor: "#d1242f",
      enableVibrate: true,
      bypassDnd: true,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    });
  }
  // Adds an "Acknowledge" button to critical/warning alert notifications (the server sets categoryId "alert").
  await setupAlertCategory();
  if (!Device.isDevice) {
    console.log("Push notifications need a physical device.");
    return null;
  }

  let { status } = await Notifications.getPermissionsAsync();
  if (status !== "granted") ({ status } = await Notifications.requestPermissionsAsync());
  if (status !== "granted") return null;

  const projectId =
    (Constants.expoConfig?.extra?.eas?.projectId as string | undefined) ?? Constants.easConfig?.projectId;
  if (!projectId || projectId.startsWith("REPLACE")) {
    console.warn("Set expo.extra.eas.projectId in app.json (run `npx eas-cli init`) to enable push.");
    return null;
  }

  const { data: pushToken } = await Notifications.getExpoPushTokenAsync({ projectId });
  await api("/api/push/register", authToken, { json: { token: pushToken, platform: Platform.OS } });
  return pushToken;
}

export async function unregisterPush(authToken: string, pushToken: string): Promise<void> {
  await api("/api/push/register", authToken, { method: "DELETE", json: { token: pushToken } }).catch(() => {});
}

export const ACK_ACTION = "ack";

export async function setupAlertCategory(): Promise<void> {
  await Notifications.setNotificationCategoryAsync("alert", [
    { identifier: ACK_ACTION, buttonTitle: "Acknowledge", options: { opensAppToForeground: true } },
  ]).catch((err) => console.warn("Couldn't set notification category", err));
}
