import * as Notifications from "expo-notifications";
import { router } from "expo-router";
import { Stack } from "expo-router/stack";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { acknowledgeAlert } from "../lib/api";
import { ACK_ACTION } from "../lib/push";
import { SessionProvider, useSession } from "../lib/session";
import { useTheme } from "../lib/theme";

/**
 * Opens the right conversation when someone taps a push notification.
 * The "Acknowledge" button on an alert acks it first, then opens the channel.
 */
function useNotificationTaps() {
  const { token } = useSession();
  const last = Notifications.useLastNotificationResponse();
  useEffect(() => {
    if (!token || !last) return;
    const { actionIdentifier, notification } = last;
    if (actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER && actionIdentifier !== ACK_ACTION) return;
    const data = notification.request.content.data ?? {};
    const channelId = data.channelId;
    if (typeof channelId !== "string") return;
    Notifications.clearLastNotificationResponse();
    const open = () => router.push({ pathname: "/channel/[id]", params: { id: channelId } });
    if (actionIdentifier === ACK_ACTION && typeof data.messageId === "string") {
      Notifications.dismissNotificationAsync(notification.request.identifier).catch(() => {});
      acknowledgeAlert(token, channelId, data.messageId)
        .catch((err) => console.warn("Acknowledge failed", err))
        .finally(open);
    } else {
      open();
    }
  }, [last, token]);
}

function Navigator() {
  const t = useTheme();
  useNotificationTaps();
  return (
    <>
      <StatusBar style="light" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: t.brand },
          headerTintColor: "#fff",
          contentStyle: { backgroundColor: t.bg },
        }}
      >
        <Stack.Screen name="index" options={{ title: "TeamChat" }} />
        <Stack.Screen name="login" options={{ headerShown: false }} />
        <Stack.Screen name="channel/[id]" options={{ title: "" }} />
      </Stack>
    </>
  );
}

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <SessionProvider>
        <Navigator />
      </SessionProvider>
    </SafeAreaProvider>
  );
}
