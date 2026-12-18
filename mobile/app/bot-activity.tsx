import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useCallback } from "react";
import { Button, Pressable, Text } from "react-native";
import { type ActivityItem, api, type BotActivity } from "../src/api";
import { authClient } from "../src/auth";
import { activityMeta } from "../src/bot-tabs";
import {
  card,
  heading,
  muted,
  Problem,
  Screen,
  Section,
  useAction,
} from "../src/ui";
import { useLoad } from "../src/use-load";

/** In progress, Scheduled and Completed for one Bot, with Stop and Cancel where the server allows. */
export default function BotActivityScreen() {
  const { botId = "" } = useLocalSearchParams<{ botId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const load = useCallback(
    () =>
      api<{ activity: BotActivity }>(
        `/api/bots/${encodeURIComponent(botId)}/activity`,
      ),
    [botId],
  );
  const activity = useLoad(load, Boolean(session && botId));
  if (!session && !isPending) return <Redirect href="/" />;

  async function stopHandoff(item: ActivityItem) {
    await action.run(item.id, async () => {
      await api(
        `/api/bots/${encodeURIComponent(botId)}/activity/handoffs/stop`,
        { method: "POST", body: { id: item.id } },
      );
      await activity.refresh();
    });
  }
  async function cancelFollowUp(item: ActivityItem) {
    await action.run(item.id, async () => {
      await api(`/api/bots/${encodeURIComponent(botId)}/follow-ups/cancel`, {
        method: "POST",
        body: { id: item.id },
      });
      await activity.refresh();
    });
  }
  function open(item: ActivityItem) {
    if (item.channelId) {
      router.push({
        pathname: "/conversation",
        params: { channelId: item.channelId },
      });
      return;
    }
    if (item.kind === "responsibility") {
      router.push({ pathname: "/bot-responsibilities", params: { botId } });
    } else if (item.kind === "routine") {
      router.push("/routines");
    }
  }

  const sections: [string, ActivityItem[] | undefined, string][] = [
    [
      "In progress",
      activity.data?.activity.inProgress,
      "Nothing is running or waiting on you.",
    ],
    ["Scheduled", activity.data?.activity.scheduled, "Nothing is scheduled."],
    [
      "Completed",
      activity.data?.activity.completed,
      "Nothing has finished yet.",
    ],
  ];

  return (
    <Screen
      refreshing={activity.pending}
      onRefresh={() => void activity.refresh()}
    >
      <Text style={heading}>Activity</Text>
      <Problem message={action.error || activity.error} />
      {sections.map(([title, items, empty]) => (
        <Section key={title} title={title}>
          {items && items.length === 0 ? (
            <Text style={muted}>{empty}</Text>
          ) : null}
          {(items ?? []).map((item) => (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityLabel={item.title}
              onPress={() => open(item)}
              style={card}
            >
              <Text style={{ fontWeight: "600" }}>{item.title}</Text>
              <Text style={muted}>{activityMeta(item)}</Text>
              {item.stoppable ? (
                <Button
                  title={action.busy === item.id ? "Stopping…" : "Stop"}
                  disabled={Boolean(action.busy)}
                  onPress={() => void stopHandoff(item)}
                />
              ) : item.cancellable ? (
                <Button
                  title={action.busy === item.id ? "Cancelling…" : "Cancel"}
                  disabled={Boolean(action.busy)}
                  onPress={() => void cancelFollowUp(item)}
                />
              ) : null}
            </Pressable>
          ))}
        </Section>
      ))}
    </Screen>
  );
}
