import { Redirect, router } from "expo-router";
import { useCallback } from "react";
import { Button, Pressable, Text, View } from "react-native";
import {
  api,
  type Bot,
  type BotAttention,
  type Conversation,
  type ProactiveSetting,
} from "../src/api";
import { authClient } from "../src/auth";
import { attentionSummary, needsInput } from "../src/bot-tabs";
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

/**
 * The multi-Bot manager view: what is running, what needs you, and what each Bot is up to.
 * Drawn from endpoints the app already reads; a nudge starts a Bot's background research now.
 */
export default function ManagerScreen() {
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const loadBots = useCallback(() => api<{ agents: Bot[] }>("/api/agents"), []);
  const bots = useLoad(loadBots, Boolean(session));
  const loadAttention = useCallback(
    () => api<{ bots: BotAttention[] }>("/api/bots/attention"),
    [],
  );
  const attention = useLoad(loadAttention, Boolean(session));
  const loadProactive = useCallback(
    () => api<{ settings: ProactiveSetting[] }>("/api/proactive/settings"),
    [],
  );
  const proactive = useLoad(loadProactive, Boolean(session));
  const loadChannels = useCallback(
    () => api<{ conversations: Conversation[] }>("/api/delivery/conversations"),
    [],
  );
  const channels = useLoad(loadChannels, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const attentionById = new Map(
    (attention.data?.bots ?? []).map((bot) => [bot.agentId, bot]),
  );
  const settingByAgent = new Map(
    (proactive.data?.settings ?? []).map((setting) => [
      setting.agentId,
      setting,
    ]),
  );
  const channelByAgent = new Map<string, Conversation>();
  for (const channel of channels.data?.conversations ?? []) {
    for (const agentId of channel.agentIds)
      if (!channelByAgent.has(agentId)) channelByAgent.set(agentId, channel);
  }
  const busy = (channels.data?.conversations ?? []).filter(
    (channel) => channel.busy && channel.active,
  );
  const waiting = (attention.data?.bots ?? []).filter(
    (bot) => needsInput(bot) > 0,
  );

  async function nudge(id: string) {
    await action.run(id, async () => {
      await api(`/api/proactive/settings/${encodeURIComponent(id)}/run`, {
        method: "POST",
      });
      await proactive.refresh();
    });
  }

  return (
    <Screen
      refreshing={
        bots.pending ||
        attention.pending ||
        proactive.pending ||
        channels.pending
      }
      onRefresh={() => {
        void bots.refresh();
        void attention.refresh();
        void proactive.refresh();
        void channels.refresh();
      }}
    >
      <Text style={heading}>Dashboard</Text>
      <Text style={muted}>Everything your Bots are doing, in one view.</Text>
      <Problem
        message={
          action.error ||
          bots.error ||
          attention.error ||
          proactive.error ||
          channels.error
        }
      />
      <Section title="Working now">
        <Text style={muted}>
          A turn is running in these conversations right now.
        </Text>
        {busy.length === 0 && (
          <Text style={muted}>Nothing is running right now.</Text>
        )}
        {busy.map((channel) => (
          <Pressable
            key={channel.id}
            accessibilityRole="link"
            onPress={() =>
              router.push({
                pathname:
                  channel.agentIds.length > 1 ? "/group" : "/conversation",
                params: { channelId: channel.id },
              })
            }
            style={card}
          >
            <Text style={{ fontWeight: "600", color: colors.link }}>
              {channel.name}
            </Text>
            <Text style={muted}>
              {channel.summary ?? channel.lastMessage ?? ""}
            </Text>
          </Pressable>
        ))}
      </Section>
      <Section title="Needs you">
        <Text style={muted}>
          Questions, approvals and hand-offs only you can move forward.
        </Text>
        {waiting.length === 0 && (
          <Text style={muted}>Nothing is waiting on you.</Text>
        )}
        {waiting.map((bot) => (
          <Pressable
            key={bot.agentId}
            accessibilityRole="link"
            onPress={() =>
              router.push({ pathname: "/bot", params: { botId: bot.agentId } })
            }
            style={card}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text style={{ fontWeight: "600", color: colors.link }}>
                {bot.name}
              </Text>
              <Text style={{ color: colors.link, fontWeight: "600" }}>
                {needsInput(bot)}
              </Text>
            </View>
            <Text style={muted}>{attentionSummary(bot)}</Text>
          </Pressable>
        ))}
      </Section>
      <Section title="Your Bots">
        <Text style={muted}>
          What each Bot is set to do on its own, and a way to ask it to start
          now.
        </Text>
        {bots.data?.agents.length === 0 && (
          <Text style={muted}>You have no Bots yet.</Text>
        )}
        {bots.data?.agents.map((bot) => {
          const state = attentionById.get(bot.id);
          const setting = settingByAgent.get(bot.id);
          const channel = channelByAgent.get(bot.id);
          const parts = [
            state?.paused ? "Paused" : null,
            state && needsInput(state) > 0 ? attentionSummary(state) : null,
            setting?.enabled
              ? `Background research ${setting.lastStatus}`
              : null,
          ].filter(Boolean);
          return (
            <View key={bot.id} style={card}>
              <Text style={{ fontWeight: "600" }}>{bot.name}</Text>
              <Text style={muted}>{parts.join(" · ") || bot.title || ""}</Text>
              <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                {setting?.enabled ? (
                  <Button
                    title={action.busy === setting.id ? "Nudging…" : "Nudge"}
                    disabled={Boolean(action.busy)}
                    onPress={() => void nudge(setting.id)}
                  />
                ) : null}
                <Button
                  title="Open"
                  onPress={() =>
                    channel
                      ? router.push({
                          pathname:
                            channel.agentIds.length > 1
                              ? "/group"
                              : "/conversation",
                          params: { channelId: channel.id },
                        })
                      : router.push({
                          pathname: "/bot",
                          params: { botId: bot.id },
                        })
                  }
                />
              </View>
            </View>
          );
        })}
      </Section>
      <Section title="Usage">
        <Text style={muted}>
          No usage data yet. Spend reporting is not wired up on this deployment,
          so there is nothing to meter.
        </Text>
      </Section>
    </Screen>
  );
}
