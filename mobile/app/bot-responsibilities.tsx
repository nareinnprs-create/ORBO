import { Redirect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { Button, Pressable, Text, TextInput, View } from "react-native";
import { api, type Bot, type Conversation } from "../src/api";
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

export type Responsibility = {
  id: string;
  agentId: string;
  channelId: string;
  title: string;
  instruction: string;
  successCriteria: string;
  status: "active" | "paused" | "completed";
  progress: string;
  lastResult: string | null;
  subscriptions: { source: string; eventType: string }[];
  updatedAt: string;
};
export type ResponsibilityRun = {
  id: string;
  status: string;
  replyText: string | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
};

const SOURCES = [
  { value: "none", label: "Run when asked" },
  { value: "github", label: "GitHub" },
  { value: "slack", label: "Slack" },
  { value: "connector", label: "Connected app" },
  { value: "schedule", label: "Schedule" },
] as const;
type Source = (typeof SOURCES)[number]["value"];

/** Lasting goals this Bot works on for you, what started each run, and what it found. */
export default function BotResponsibilitiesScreen() {
  const { botId = "" } = useLocalSearchParams<{ botId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [channelId, setChannelId] = useState("");
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  const [successCriteria, setSuccessCriteria] = useState("");
  const [source, setSource] = useState<Source>("none");
  const [eventType, setEventType] = useState("");
  const load = useCallback(
    () => api<{ responsibilities: Responsibility[] }>("/api/responsibilities"),
    [],
  );
  const goals = useLoad(load, Boolean(session));
  const loadBot = useCallback(
    () => api<{ agent: Bot }>(`/api/agents/${encodeURIComponent(botId)}`),
    [botId],
  );
  const bot = useLoad(loadBot, Boolean(session && botId));
  const loadChannels = useCallback(
    () => api<{ conversations: Conversation[] }>("/api/delivery/conversations"),
    [],
  );
  const channels = useLoad(loadChannels, Boolean(session));
  const open = goals.data?.responsibilities.find((goal) => goal.id === openId);
  const loadRuns = useCallback(
    () =>
      open
        ? api<{ runs: ResponsibilityRun[] }>(
            `/api/responsibilities/${encodeURIComponent(open.id)}/runs`,
          )
        : Promise.resolve({ runs: [] }),
    [open],
  );
  const runs = useLoad(loadRuns, Boolean(session && open));
  if (!session && !isPending) return <Redirect href="/" />;
  const mine =
    goals.data?.responsibilities.filter((goal) => goal.agentId === botId) ?? [];
  const offered =
    channels.data?.conversations.filter(
      (channel) => channel.active && channel.agentIds.includes(botId),
    ) ?? [];

  async function create() {
    if (
      !channelId ||
      !title.trim() ||
      !instruction.trim() ||
      !successCriteria.trim()
    )
      return;
    await action.run("create", async () => {
      await api("/api/responsibilities", {
        method: "POST",
        body: {
          agentId: botId,
          channelId,
          title: title.trim(),
          instruction: instruction.trim(),
          successCriteria: successCriteria.trim(),
          subscriptions:
            source === "none" ? [] : [{ source, eventType: eventType.trim() }],
        },
      });
      setTitle("");
      setInstruction("");
      setSuccessCriteria("");
      setSource("none");
      setEventType("");
      setCreating(false);
      await goals.refresh();
    });
  }
  async function transition(
    id: string,
    kind: "pause" | "resume" | "complete" | "run",
  ) {
    await action.run(`${id}:${kind}`, async () => {
      await api(`/api/responsibilities/${encodeURIComponent(id)}/${kind}`, {
        method: "POST",
      });
      await goals.refresh();
      if (kind !== "run") await runs.refresh();
    });
  }

  return (
    <Screen
      refreshing={goals.pending || bot.pending}
      onRefresh={() => {
        void goals.refresh();
        void bot.refresh();
        void channels.refresh();
      }}
    >
      <Text style={heading}>Responsibilities</Text>
      <Text style={muted}>
        {bot.data?.agent.name ?? "This Bot"} · Lasting goals this Bot works on
        for you, what started each run, and what it found.
      </Text>
      <Problem
        message={action.error || goals.error || bot.error || runs.error}
      />
      <Button
        title={creating ? "Close" : "New responsibility"}
        onPress={() => setCreating((value) => !value)}
      />
      {creating && (
        <View style={card}>
          <Text style={{ fontWeight: "600" }}>New responsibility</Text>
          <Text style={muted}>
            A lasting goal, worked on in the conversation you pick.
          </Text>
          {offered.length === 0 && (
            <Text style={muted}>
              Start a conversation with this Bot first, then add a
              responsibility.
            </Text>
          )}
          {offered.map((channel) => (
            <Pressable
              key={channel.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: channelId === channel.id }}
              onPress={() => setChannelId(channel.id)}
              style={{
                borderWidth: channelId === channel.id ? 2 : 1,
                borderColor:
                  channelId === channel.id ? colors.link : colors.border,
                borderRadius: 8,
                padding: 10,
              }}
            >
              <Text>{channel.summary || channel.name}</Text>
            </Pressable>
          ))}
          <TextInput
            accessibilityLabel="Title"
            placeholder="Title"
            value={title}
            onChangeText={setTitle}
            style={input}
          />
          <TextInput
            accessibilityLabel="Instruction"
            placeholder="What the Bot should do"
            multiline
            value={instruction}
            onChangeText={setInstruction}
            style={input}
          />
          <TextInput
            accessibilityLabel="Success criteria"
            placeholder="What success looks like"
            multiline
            value={successCriteria}
            onChangeText={setSuccessCriteria}
            style={input}
          />
          <Text style={muted}>Starts when</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {SOURCES.map((option) => (
              <Pressable
                key={option.value}
                accessibilityRole="radio"
                accessibilityState={{ checked: source === option.value }}
                onPress={() => setSource(option.value)}
                style={{
                  borderWidth: source === option.value ? 2 : 1,
                  borderColor:
                    source === option.value ? colors.link : colors.border,
                  borderRadius: 8,
                  padding: 8,
                }}
              >
                <Text>{option.label}</Text>
              </Pressable>
            ))}
          </View>
          {source !== "none" && (
            <TextInput
              accessibilityLabel="Event type"
              placeholder="Event type, such as push or *"
              autoCapitalize="none"
              value={eventType}
              onChangeText={setEventType}
              style={input}
            />
          )}
          <Button
            title={
              action.busy === "create" ? "Creating…" : "Create responsibility"
            }
            disabled={
              Boolean(action.busy) ||
              !channelId ||
              !title.trim() ||
              !instruction.trim() ||
              !successCriteria.trim()
            }
            onPress={() => {
              void create();
            }}
          />
        </View>
      )}
      <Section title="Goals">
        {goals.data && mine.length === 0 && (
          <Text style={muted}>No responsibilities for this Bot yet.</Text>
        )}
        {mine.map((goal) => (
          <View key={goal.id} style={card}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={goal.title}
              onPress={() => setOpenId(openId === goal.id ? null : goal.id)}
            >
              <Text style={{ fontWeight: "600" }}>{goal.title}</Text>
              <Text style={muted}>
                {goal.status}
                {goal.subscriptions.length
                  ? ` · ${goal.subscriptions.map((item) => `${item.source}:${item.eventType}`).join(", ")}`
                  : " · run when asked"}
              </Text>
              {goal.progress ? <Text>{goal.progress}</Text> : null}
            </Pressable>
            {openId === goal.id && (
              <View style={{ gap: 8 }}>
                <Text style={muted}>Instruction</Text>
                <Text>{goal.instruction}</Text>
                <Text style={muted}>Success criteria</Text>
                <Text>{goal.successCriteria}</Text>
                {goal.lastResult ? (
                  <>
                    <Text style={muted}>Last result</Text>
                    <Text>{goal.lastResult}</Text>
                  </>
                ) : null}
                <View
                  style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}
                >
                  {goal.status === "active" ? (
                    <>
                      <Button
                        title="Run now"
                        disabled={Boolean(action.busy)}
                        onPress={() => void transition(goal.id, "run")}
                      />
                      <Button
                        title="Pause"
                        disabled={Boolean(action.busy)}
                        onPress={() => void transition(goal.id, "pause")}
                      />
                      <Button
                        title="Complete"
                        disabled={Boolean(action.busy)}
                        onPress={() => void transition(goal.id, "complete")}
                      />
                    </>
                  ) : null}
                  {goal.status === "paused" ? (
                    <Button
                      title="Resume"
                      disabled={Boolean(action.busy)}
                      onPress={() => void transition(goal.id, "resume")}
                    />
                  ) : null}
                </View>
                {runs.data?.runs.length === 0 && (
                  <Text style={muted}>No runs yet.</Text>
                )}
                {runs.data?.runs.map((run) => (
                  <View key={run.id} style={{ gap: 2 }}>
                    <Text style={{ fontWeight: "600" }}>{run.status}</Text>
                    {run.replyText ? <Text>{run.replyText}</Text> : null}
                    {run.error ? (
                      <Text style={{ color: colors.error }}>{run.error}</Text>
                    ) : null}
                  </View>
                ))}
              </View>
            )}
          </View>
        ))}
      </Section>
    </Screen>
  );
}
