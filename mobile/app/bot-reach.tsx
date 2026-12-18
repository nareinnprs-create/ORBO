import { Redirect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { Alert, Button, Pressable, Text, TextInput, View } from "react-native";
import {
  api,
  type ChatLink,
  type Conversation,
  type Reachability,
} from "../src/api";
import { authClient } from "../src/auth";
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

const TRANSPORT_LABEL = {
  slack: "Slack",
  teams: "Microsoft Teams",
  sms: "Text message",
} as const;
type Transport = keyof typeof TRANSPORT_LABEL;

/** Continue a conversation with this Bot in Slack, Microsoft Teams, or by text message. */
export default function BotReachScreen() {
  const { botId = "" } = useLocalSearchParams<{ botId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [channelId, setChannelId] = useState("");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [challengeId, setChallengeId] = useState("");
  const [link, setLink] = useState<ChatLink | null>(null);
  const loadReach = useCallback(() => api<Reachability>("/api/delivery"), []);
  const reach = useLoad(loadReach, Boolean(session));
  const loadChannels = useCallback(
    () => api<{ conversations: Conversation[] }>("/api/delivery/conversations"),
    [],
  );
  const channels = useLoad(loadChannels, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const offered =
    channels.data?.conversations.filter(
      (channel) => channel.active && channel.agentIds.includes(botId),
    ) ?? [];
  const destinations =
    reach.data?.bindings.filter(
      (binding) => binding.enabled && binding.agentId === botId,
    ) ?? [];

  async function disconnect(id: string) {
    await action.run(id, async () => {
      await api(`/api/delivery/bindings/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      await reach.refresh();
    });
  }
  async function startLink(platform: "slack" | "teams") {
    if (!channelId) return;
    await action.run(platform, async () => {
      const started = await api<ChatLink>("/api/delivery/orbo-tag/start", {
        method: "POST",
        body: { channelId, agentId: botId, platform },
      });
      setLink(started);
    });
  }
  async function sendCode() {
    if (!channelId || !phone.trim()) return;
    await action.run("sms", async () => {
      const result = await api<{ challengeId: string }>(
        "/api/delivery/sms/start",
        {
          method: "POST",
          body: { channelId, agentId: botId, phone: phone.trim() },
        },
      );
      setChallengeId(result.challengeId);
    });
  }
  async function confirmCode() {
    if (!challengeId || !code.trim()) return;
    await action.run("confirm", async () => {
      await api("/api/delivery/sms/confirm", {
        method: "POST",
        body: { challengeId, code: code.trim() },
      });
      setChallengeId("");
      setCode("");
      setPhone("");
      await reach.refresh();
    });
  }

  const transportOpen = (transport: Transport) =>
    Boolean(reach.data?.available[transport]) ||
    (transport === "sms" && Boolean(challengeId));

  return (
    <Screen
      refreshing={reach.pending || channels.pending}
      onRefresh={() => {
        void reach.refresh();
        void channels.refresh();
      }}
    >
      <Text style={heading}>Reaching you</Text>
      <Text style={muted}>
        Continue a conversation with this Bot in Slack, Microsoft Teams, or by
        text message.
      </Text>
      <Problem message={action.error || reach.error || channels.error} />
      <Section title="Connected destinations">
        {destinations.length === 0 && (
          <Text style={muted}>No destinations connected.</Text>
        )}
        {destinations.map((binding) => (
          <View
            key={binding.id}
            style={[
              card,
              {
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              },
            ]}
          >
            <View style={{ flex: 1 }}>
              <Text style={{ fontWeight: "600" }}>
                {binding.transport === "sms"
                  ? binding.address
                  : TRANSPORT_LABEL[binding.transport]}
              </Text>
              {binding.optedOutAt ? (
                <Text style={muted}>Replied STOP; text START to resume</Text>
              ) : null}
            </View>
            <Button
              title="Disconnect"
              disabled={Boolean(action.busy)}
              onPress={() =>
                Alert.alert("Disconnect this destination?", binding.address, [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Disconnect",
                    style: "destructive",
                    onPress: () => {
                      void disconnect(binding.id);
                    },
                  },
                ])
              }
            />
          </View>
        ))}
      </Section>
      <Section title="Connect a conversation">
        <Text style={muted}>
          In a channel other people can read, the Bot answers you in a direct
          message instead.
        </Text>
        {offered.length === 0 && (
          <Text style={muted}>
            No conversation with this Bot yet. Start one first, then link it
            here.
          </Text>
        )}
        {offered.map((channel) => (
          <Pressable
            key={channel.id}
            accessibilityRole="radio"
            accessibilityState={{ checked: channelId === channel.id }}
            onPress={() => setChannelId(channel.id)}
            style={[
              card,
              {
                borderColor:
                  channelId === channel.id ? colors.link : colors.border,
                borderWidth: channelId === channel.id ? 2 : 1,
              },
            ]}
          >
            <Text>{channel.summary || channel.name}</Text>
          </Pressable>
        ))}
        {(Object.keys(TRANSPORT_LABEL) as Transport[]).map((transport) => (
          <View key={transport} style={card}>
            <Text style={{ fontWeight: "600" }}>
              {transport === "sms"
                ? "Connect a phone"
                : `Link ${TRANSPORT_LABEL[transport]}`}
            </Text>
            {!transportOpen(transport) ? (
              <Text style={muted}>
                {transport === "sms"
                  ? "Text messages are not set up on this deployment."
                  : "An administrator needs to pair ORBO with OrboTag before Slack or Teams can be linked."}
              </Text>
            ) : transport === "sms" ? (
              <>
                <TextInput
                  accessibilityLabel="Phone number"
                  placeholder="+15551234567"
                  keyboardType="phone-pad"
                  autoCapitalize="none"
                  value={phone}
                  onChangeText={setPhone}
                  style={input}
                />
                <Button
                  title={
                    action.busy === "sms"
                      ? "Sending…"
                      : "Send verification code"
                  }
                  disabled={
                    Boolean(action.busy) ||
                    !channelId ||
                    !/^\+[1-9]\d{7,14}$/.test(phone.trim())
                  }
                  onPress={() => {
                    void sendCode();
                  }}
                />
                {challengeId ? (
                  <>
                    <Text style={muted}>
                      A verification code is on its way. Enter it to finish.
                    </Text>
                    <TextInput
                      accessibilityLabel="Verification code"
                      placeholder="Code"
                      keyboardType="number-pad"
                      value={code}
                      onChangeText={setCode}
                      style={input}
                    />
                    <Button
                      title="Confirm phone"
                      disabled={Boolean(action.busy) || !code.trim()}
                      onPress={() => {
                        void confirmCode();
                      }}
                    />
                  </>
                ) : null}
              </>
            ) : (
              <>
                <Button
                  title={
                    action.busy === transport
                      ? "Linking…"
                      : `Link ${TRANSPORT_LABEL[transport]}`
                  }
                  disabled={Boolean(action.busy) || !channelId}
                  onPress={() => {
                    void startLink(transport);
                  }}
                />
                {link?.platform === transport ? (
                  <Text style={{ fontWeight: "600" }}>
                    Send this message to the ORBO app in{" "}
                    {TRANSPORT_LABEL[transport]} within {link.expiresInMinutes}{" "}
                    minutes: {link.command}
                  </Text>
                ) : null}
              </>
            )}
          </View>
        ))}
      </Section>
    </Screen>
  );
}
