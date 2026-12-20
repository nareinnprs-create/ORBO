import * as Notifications from "expo-notifications";
import { router, Stack } from "expo-router";
import { useEffect, useRef } from "react";
import { authClient } from "../src/auth";
import { notificationDestination } from "../src/links";

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});
export default function Layout() {
  const { data: session } = authClient.useSession();
  const pending = useRef<unknown>(null);
  const handled = useRef<string | null>(null);
  useEffect(() => {
    const open = (response: Notifications.NotificationResponse) => {
      const id = response.notification.request.identifier;
      if (handled.current === id) return;
      pending.current = response.notification.request.content.data;
      if (session) {
        const destination = notificationDestination(pending.current);
        if (destination) router.push(destination);
        handled.current = id;
        pending.current = null;
      }
    };
    const last = Notifications.getLastNotificationResponse();
    if (last) open(last);
    const subscription =
      Notifications.addNotificationResponseReceivedListener(open);
    return () => subscription.remove();
  }, [session]);
  return (
    <Stack screenOptions={{ headerBackTitle: "Back" }}>
      <Stack.Screen name="index" options={{ title: "ORBO" }} />
      <Stack.Screen name="conversation" options={{ title: "Conversation" }} />
      <Stack.Screen name="voice" options={{ title: "Voice call" }} />
      <Stack.Screen name="group" options={{ title: "Group" }} />
      <Stack.Screen name="new" options={{ title: "New conversation" }} />
      <Stack.Screen name="approvals" options={{ title: "Approval inbox" }} />
      <Stack.Screen name="bots" options={{ title: "Bots" }} />
      <Stack.Screen name="bot" options={{ title: "Bot" }} />
      <Stack.Screen name="bot-setup" options={{ title: "Setup" }} />
      <Stack.Screen name="bot-sharing" options={{ title: "Sharing" }} />
      <Stack.Screen
        name="bot-responsibilities"
        options={{ title: "Responsibilities" }}
      />
      <Stack.Screen name="bot-reach" options={{ title: "Reaching you" }} />
      <Stack.Screen name="bot-memory" options={{ title: "Bot memory" }} />
      <Stack.Screen
        name="bot-approvals"
        options={{ title: "Approval rules" }}
      />
      <Stack.Screen name="bot-rea" options={{ title: "Reverse engineering" }} />
      <Stack.Screen
        name="bot-access"
        options={{ title: "Skills and access" }}
      />
      <Stack.Screen name="bot-activity" options={{ title: "Activity" }} />
      <Stack.Screen name="computer" options={{ title: "Computer" }} />
      <Stack.Screen name="routine" options={{ title: "Routine" }} />
      <Stack.Screen name="routines" options={{ title: "Routines" }} />
      <Stack.Screen name="skills" options={{ title: "Skills" }} />
      <Stack.Screen name="team-bots" options={{ title: "Team Bots" }} />
      <Stack.Screen name="memory" options={{ title: "Memory" }} />
      <Stack.Screen name="rules" options={{ title: "Custom rules" }} />
      <Stack.Screen name="plugins" options={{ title: "Plugins" }} />
      <Stack.Screen name="manager" options={{ title: "Dashboard" }} />
      <Stack.Screen
        name="onboarding"
        options={{ title: "Welcome", headerBackVisible: false }}
      />
      <Stack.Screen name="sign-in" options={{ title: "Sign in" }} />
      <Stack.Screen name="settings/index" options={{ title: "Settings" }} />
      <Stack.Screen
        name="settings/approvals"
        options={{ title: "Approvals" }}
      />
      <Stack.Screen
        name="settings/notifications"
        options={{ title: "Notifications" }}
      />
      <Stack.Screen name="settings/memory" options={{ title: "Memory" }} />
      <Stack.Screen
        name="settings/passwords"
        options={{ title: "Passwords" }}
      />
      <Stack.Screen
        name="settings/connected-accounts"
        options={{ title: "Connected accounts" }}
      />
      <Stack.Screen
        name="settings/connected-account"
        options={{ title: "Account" }}
      />
    </Stack>
  );
}
