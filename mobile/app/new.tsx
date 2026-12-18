import * as Crypto from "expo-crypto";
import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { Button, Pressable, Text, TextInput, View } from "react-native";
import { api, type Bot, type Conversation } from "../src/api";
import { authClient } from "../src/auth";
import { toggleMember } from "../src/bot-tabs";
import {
  card,
  colors,
  heading,
  input,
  muted,
  Problem,
  Screen,
  Section,
  useAction,
} from "../src/ui";
import { useLoad } from "../src/use-load";

/**
 * New conversation: pick one Bot for an ordinary channel, two or more for a group that answers in
 * the order picked. The first message starts the channel; a group is made here and the message is
 * sent to it once it exists.
 */
export default function NewConversationScreen() {
  const { agent: requestedAgent } = useLocalSearchParams<{ agent?: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [members, setMembers] = useState<string[]>(
    requestedAgent ? [requestedAgent] : [],
  );
  const [text, setText] = useState("");
  const loadBots = useCallback(() => api<{ agents: Bot[] }>("/api/agents"), []);
  const bots = useLoad(loadBots, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const group = members.length > 1;
  const names = new Map(
    (bots.data?.agents ?? []).map((bot) => [bot.id, bot.name]),
  );

  async function start() {
    const trimmed = text.trim();
    if (!trimmed || members.length === 0) return;
    await action.run("start", async () => {
      if (group) {
        const created = await api<{ channel: Conversation }>("/api/groups", {
          method: "POST",
          body: { agentIds: members },
        });
        try {
          await api(`/api/groups/${encodeURIComponent(created.channel.id)}`, {
            method: "POST",
            body: { id: Crypto.randomUUID(), text: trimmed, agentId: null },
          });
        } catch (failure) {
          // A group exists to hold its first message; discard an empty one.
          await api(`/api/channels/${encodeURIComponent(created.channel.id)}`, {
            method: "DELETE",
          }).catch(() => undefined);
          throw failure;
        }
        router.replace({
          pathname: "/group",
          params: { channelId: created.channel.id },
        });
        return;
      }
      const created = await api<{ channel: Conversation }>("/api/channels", {
        method: "POST",
        body: { agentIds: members },
      });
      router.replace({
        pathname: "/conversation",
        params: { channelId: created.channel.id, draft: trimmed },
      });
    });
  }

  return (
    <Screen refreshing={bots.pending} onRefresh={() => void bots.refresh()}>
      <Text style={heading}>New conversation</Text>
      <Text style={muted}>
        Pick one Bot for a channel, or two or more for a group. A group answers
        in the order picked.
      </Text>
      <Problem message={action.error || bots.error} />
      <Section title="Bots">
        {bots.data?.agents.length === 0 && (
          <Text style={muted}>No Bots you can reach yet.</Text>
        )}
        {bots.data?.agents.map((bot) => {
          const picked = members.includes(bot.id);
          return (
            <Pressable
              key={bot.id}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: picked }}
              accessibilityLabel={bot.name}
              onPress={() =>
                setMembers((current) => toggleMember(current, bot.id))
              }
              style={[
                card,
                {
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  borderColor: picked ? colors.link : colors.border,
                  borderWidth: picked ? 2 : 1,
                },
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ fontWeight: "600" }}>{bot.name}</Text>
                {bot.title ? <Text style={muted}>{bot.title}</Text> : null}
              </View>
              <Text style={{ color: picked ? colors.link : colors.muted }}>
                {picked ? "Picked" : "Pick"}
              </Text>
            </Pressable>
          );
        })}
      </Section>
      <Section title={group ? "Group" : "Channel"}>
        {members.length > 0 && (
          <Text style={muted}>
            With: {members.map((id) => names.get(id) ?? id).join(", ")}
          </Text>
        )}
        <TextInput
          accessibilityLabel="First message"
          multiline
          placeholder={group ? "Message the group" : "Message the Bot"}
          value={text}
          onChangeText={setText}
          editable={!action.busy}
          style={input}
        />
        <Button
          title={
            action.busy
              ? "Starting…"
              : group
                ? "Start group"
                : "Start conversation"
          }
          disabled={
            Boolean(action.busy) || members.length === 0 || !text.trim()
          }
          onPress={() => {
            void start();
          }}
        />
      </Section>
    </Screen>
  );
}
