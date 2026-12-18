import * as Crypto from "expo-crypto";
import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Alert, AppState, Button, Text, TextInput, View } from "react-native";
import { api, type GroupConversation } from "../src/api";
import { authClient } from "../src/auth";
import { groupBusy } from "../src/bot-tabs";
import {
  card,
  heading,
  input,
  muted,
  Problem,
  Screen,
  Section,
  useAction,
} from "../src/ui";
import { useLoad } from "../src/use-load";

/** One group conversation: the shared transcript, its people, and a message box. */
export default function GroupScreen() {
  const { channelId = "" } = useLocalSearchParams<{ channelId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [text, setText] = useState("");
  const [email, setEmail] = useState("");
  const load = useCallback(
    () =>
      api<GroupConversation>(`/api/groups/${encodeURIComponent(channelId)}`),
    [channelId],
  );
  const group = useLoad(load, Boolean(session && channelId));
  const busy = groupBusy(group.data?.messages);
  // While a Bot is answering or queued, follow the transcript faster than the 10s idle poll.
  const { refresh } = group;
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => {
      if (AppState.currentState === "active") void refresh();
    }, 1_500);
    return () => clearInterval(timer);
  }, [busy, refresh]);
  if (!session && !isPending) return <Redirect href="/" />;
  const nameOf = (id: string | null) =>
    id ? (group.data?.bots.find((bot) => bot.id === id)?.name ?? id) : "You";

  async function send() {
    const trimmed = text.trim();
    if (!trimmed || action.busy) return;
    await action.run("send", async () => {
      await api(`/api/groups/${encodeURIComponent(channelId)}`, {
        method: "POST",
        body: { id: Crypto.randomUUID(), text: trimmed, agentId: null },
      });
      setText("");
      await group.refresh();
    });
  }

  async function addPerson() {
    const address = email.trim();
    if (!address) return;
    await action.run("add", async () => {
      await api(`/api/groups/${encodeURIComponent(channelId)}/members`, {
        method: "POST",
        body: { email: address },
      });
      setEmail("");
      await group.refresh();
    });
  }

  async function leave(userId: string) {
    await action.run(userId, async () => {
      await api(
        `/api/groups/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
        { method: "DELETE" },
      );
      await group.refresh();
    });
  }

  return (
    <Screen refreshing={group.pending} onRefresh={() => void group.refresh()}>
      <Text style={heading}>
        {group.data?.bots.map((bot) => bot.name).join(", ") || "Group"}
      </Text>
      <Problem message={action.error || group.error} />
      <Section title="Messages">
        {group.data?.messages.length === 0 && (
          <Text style={muted}>No messages yet.</Text>
        )}
        {group.data?.messages.map((message) => (
          <View key={message.id} style={card}>
            <Text style={{ fontWeight: "600" }}>{nameOf(message.agentId)}</Text>
            <Text>{message.text}</Text>
            {message.status === "running" || message.status === "queued" ? (
              <Text style={muted}>
                {message.status === "queued" ? "Queued" : "Answering…"}
              </Text>
            ) : null}
            {message.reason ? (
              <Text style={muted}>{message.reason}</Text>
            ) : null}
          </View>
        ))}
      </Section>
      <TextInput
        accessibilityLabel="Message the group"
        multiline
        value={text}
        onChangeText={setText}
        placeholder="Message the group"
        style={input}
      />
      <Button
        title={action.busy === "send" ? "Sending…" : "Send"}
        disabled={Boolean(action.busy) || !text.trim()}
        onPress={() => {
          void send();
        }}
      />
      <Section title="People">
        {group.data?.people.map((person) => (
          <View key={person.userId} style={card}>
            <Text style={{ fontWeight: "600" }}>
              {person.name ?? person.email}
              {person.creator ? " (started this group)" : ""}
            </Text>
            <Text style={muted}>{person.email}</Text>
            <Button
              title={person.creator ? "Leave group" : "Remove"}
              disabled={Boolean(action.busy)}
              onPress={() =>
                Alert.alert(
                  person.creator ? "Leave this group?" : "Remove this person?",
                  person.email,
                  [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: person.creator ? "Leave" : "Remove",
                      style: "destructive",
                      onPress: () => {
                        void leave(person.userId);
                      },
                    },
                  ],
                )
              }
            />
          </View>
        ))}
        <View style={card}>
          <TextInput
            accessibilityLabel="Add a person by email"
            placeholder="Email address"
            keyboardType="email-address"
            autoCapitalize="none"
            value={email}
            onChangeText={setEmail}
            style={input}
          />
          <Button
            title="Add person"
            disabled={Boolean(action.busy) || !email.trim()}
            onPress={() => {
              void addPerson();
            }}
          />
        </View>
      </Section>
      <Button
        title="Back to conversations"
        onPress={() => router.replace("/")}
      />
    </Screen>
  );
}
