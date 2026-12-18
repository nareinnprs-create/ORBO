import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useCallback } from "react";
import { Alert, Button, Pressable, Switch, Text, View } from "react-native";
import {
  api,
  type Bot,
  type BotLifecycle,
  type Conversation,
  type ResetPlan,
  type Routine,
} from "../src/api";
import { authClient } from "../src/auth";
import { resetLines } from "../src/bot-tabs";
import {
  ADD_ROUTINE_DRAFT,
  RUN_COLORS,
  RUN_LABELS,
  when,
} from "../src/routines";
import {
  card,
  colors,
  heading,
  muted,
  Problem,
  Screen,
  Section,
  useAction,
} from "../src/ui";
import { useLoad } from "../src/use-load";

/** The Bot profile: pause, its computer, its routines, and what customizes it. */
export default function BotScreen() {
  const { botId = "" } = useLocalSearchParams<{ botId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const loadBot = useCallback(
    () => api<{ agent: Bot }>(`/api/agents/${encodeURIComponent(botId)}`),
    [botId],
  );
  const bot = useLoad(loadBot, Boolean(session && botId));
  const loadLifecycle = useCallback(
    () =>
      api<{ lifecycle: BotLifecycle }>(
        `/api/bots/${encodeURIComponent(botId)}/lifecycle`,
      ),
    [botId],
  );
  const lifecycle = useLoad(loadLifecycle, Boolean(session && botId));
  const loadRoutines = useCallback(
    () => api<{ routines: Routine[] }>("/api/routines"),
    [],
  );
  const routines = useLoad(loadRoutines, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const mine = routines.data?.routines.filter(
    (routine) => routine.agentId === botId,
  );
  const paused = lifecycle.data?.lifecycle.paused;
  const name = bot.data?.agent.name ?? "This Bot";

  async function setPaused(next: boolean) {
    await action.run("pause", async () => {
      await api(
        `/api/bots/${encodeURIComponent(botId)}/${next ? "pause" : "resume"}`,
        { method: "POST" },
      );
      await lifecycle.refresh();
    });
  }
  async function setActive(routine: Routine, enabled: boolean) {
    await action.run(routine.id, async () => {
      await api(`/api/routines/${encodeURIComponent(routine.id)}/enabled`, {
        method: "PUT",
        body: { enabled },
      });
      await routines.refresh();
    });
  }
  async function askReset() {
    await action.run("plan", async () => {
      const { plan } = await api<{ plan: ResetPlan }>(
        `/api/bots/${encodeURIComponent(botId)}/reset`,
      );
      const lines = resetLines(plan);
      const kept =
        plan.sharedConversationsKept > 0
          ? `\n${plan.sharedConversationsKept} conversation${plan.sharedConversationsKept === 1 ? " is" : "s are"} shared with other people or Bots and will be kept.`
          : "";
      Alert.alert(
        `Reset ${name}?`,
        `This deletes what ${name} has with you, and only with you. Nobody else's conversations or data are touched. It cannot be undone.\n\n${
          lines.length
            ? `This will delete:\n${lines.map((line) => `• ${line}`).join("\n")}`
            : "There is nothing of yours to delete."
        }${kept}\n\nYour own memories, the ones you told a Bot directly, are kept.`,
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Delete and reset",
            style: "destructive",
            onPress: () => {
              void doReset();
            },
          },
        ],
      );
    });
  }
  async function doReset() {
    await action.run("reset", async () => {
      await api(`/api/bots/${encodeURIComponent(botId)}/reset`, {
        method: "POST",
        body: { confirm: true },
      });
      await Promise.all([
        lifecycle.refresh(),
        routines.refresh(),
        bot.refresh(),
      ]);
      Alert.alert("Done", `${name} starts fresh with you.`);
    });
  }
  async function addRoutine() {
    await action.run("add", async () => {
      const page = await api<{ conversations: Conversation[] }>(
        "/api/delivery/conversations",
      );
      const conversation = page.conversations.find(
        (item) => item.active && item.agentIds.includes(botId),
      );
      if (!conversation)
        throw new Error(
          `Start a conversation with ${name} first, then add a routine from it.`,
        );
      router.push({
        pathname: "/conversation",
        params: {
          channelId: conversation.id,
          agentId: botId,
          draft: ADD_ROUTINE_DRAFT,
        },
      });
    });
  }

  return (
    <Screen
      refreshing={bot.pending || lifecycle.pending || routines.pending}
      onRefresh={() => {
        void bot.refresh();
        void lifecycle.refresh();
        void routines.refresh();
      }}
    >
      <Text style={heading}>{name}</Text>
      {bot.data?.agent.title ? (
        <Text style={muted}>{bot.data.agent.title}</Text>
      ) : null}
      <Problem
        message={action.error || bot.error || lifecycle.error || routines.error}
      />
      <View style={card}>
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={{ fontWeight: "600" }}>
              {paused === undefined
                ? "Checking…"
                : paused
                  ? "Paused"
                  : "Active"}
            </Text>
            <Text style={muted}>
              {paused
                ? "It does no work for you, including routines, until you resume it."
                : "Pausing stops its running work for you and skips routines."}
            </Text>
          </View>
          <Switch
            accessibilityLabel={`${name} is active`}
            value={paused === false}
            disabled={paused === undefined || Boolean(action.busy)}
            onValueChange={(active) => {
              void setPaused(!active);
            }}
          />
        </View>
      </View>
      <Button
        title="Open computer"
        onPress={() =>
          router.push({ pathname: "/computer", params: { botId } })
        }
      />
      <Section title="Routines">
        {mine?.map((routine) => (
          <Pressable
            key={routine.id}
            accessibilityRole="link"
            accessibilityLabel={`Routine: ${routine.instruction}`}
            onPress={() =>
              router.push({
                pathname: "/routine",
                params: { routineId: routine.id },
              })
            }
            style={card}
          >
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
              }}
            >
              <View style={{ flex: 1, gap: 4 }}>
                <Text numberOfLines={2} style={{ fontWeight: "600" }}>
                  {routine.instruction}
                </Text>
                <Text style={muted}>
                  {routine.schedule} · {routine.timezone}
                </Text>
                <Text style={muted}>
                  {routine.enabled
                    ? `Next run ${when(routine.nextRunAt)}`
                    : "Paused"}
                </Text>
                {routine.lastRun?.status ? (
                  <Text style={{ color: RUN_COLORS[routine.lastRun.status] }}>
                    Last run: {RUN_LABELS[routine.lastRun.status]}
                  </Text>
                ) : null}
              </View>
              <Switch
                accessibilityLabel="Active"
                value={routine.enabled}
                disabled={Boolean(action.busy)}
                onValueChange={(enabled) => {
                  void setActive(routine, enabled);
                }}
              />
            </View>
          </Pressable>
        ))}
        {mine?.length === 0 && <Text style={muted}>No routines yet.</Text>}
        <Button
          title="Add routine"
          disabled={Boolean(action.busy)}
          onPress={() => {
            void addRoutine();
          }}
        />
      </Section>
      <Section title="Customize">
        {[
          {
            label: "Setup",
            go: () =>
              router.push({ pathname: "/bot-setup", params: { botId } }),
          },
          {
            label: "Sharing",
            go: () =>
              router.push({ pathname: "/bot-sharing", params: { botId } }),
          },
          {
            label: "Responsibilities",
            go: () =>
              router.push({
                pathname: "/bot-responsibilities",
                params: { botId },
              }),
          },
          {
            label: "Reaching you",
            go: () =>
              router.push({ pathname: "/bot-reach", params: { botId } }),
          },
          {
            label: "Memory",
            go: () =>
              router.push({ pathname: "/bot-memory", params: { botId } }),
          },
          {
            label: "Approval rules",
            go: () =>
              router.push({ pathname: "/bot-approvals", params: { botId } }),
          },
          {
            label: "Plugins",
            go: () => router.push({ pathname: "/plugins", params: { botId } }),
          },
          {
            label: "Skills and access",
            go: () =>
              router.push({ pathname: "/bot-access", params: { botId } }),
          },
          {
            label: "Activity",
            go: () =>
              router.push({ pathname: "/bot-activity", params: { botId } }),
          },
          {
            label: "Reverse engineering",
            go: () => router.push({ pathname: "/bot-rea", params: { botId } }),
          },
          {
            label: "Custom rules",
            go: () => router.push({ pathname: "/rules", params: { botId } }),
          },
          {
            label: "All routines",
            go: () => router.push("/routines"),
          },
        ].map((item) => (
          <Pressable
            key={item.label}
            accessibilityRole="link"
            onPress={item.go}
            style={card}
          >
            <Text style={{ color: colors.link, fontSize: 16 }}>
              {item.label}
            </Text>
          </Pressable>
        ))}
      </Section>
      <Section title="Reset">
        <Text style={muted}>
          Deletes what this Bot has with you, and only with you. Nobody else's
          conversations or data are touched.
        </Text>
        <Button
          title={action.busy === "plan" ? "Checking…" : "Reset…"}
          color="#b42318"
          disabled={Boolean(action.busy)}
          onPress={() => {
            void askReset();
          }}
        />
      </Section>
    </Screen>
  );
}
