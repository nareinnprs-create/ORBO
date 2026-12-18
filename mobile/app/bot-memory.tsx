import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { Button, Pressable, Switch, Text, TextInput, View } from "react-native";
import {
  api,
  type Bot,
  type MemorySource,
  type MemorySourceTool,
  type ProactiveSetting,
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

const INTERVALS = [60, 240, 720, 1440] as const;

/** Which connected apps feed this Bot facts, and the background research it does for you. */
export default function BotMemoryScreen() {
  const { botId = "" } = useLocalSearchParams<{ botId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [adding, setAdding] = useState(false);
  const [toolRef, setToolRef] = useState("");
  const [title, setTitle] = useState("");
  const [args, setArgs] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState("");
  const [researchOpen, setResearchOpen] = useState(false);
  const [channelId, setChannelId] = useState("");
  const [focus, setFocus] = useState("");
  const [intervalMinutes, setIntervalMinutes] = useState<number>(240);
  const loadBot = useCallback(
    () => api<{ agent: Bot }>(`/api/agents/${encodeURIComponent(botId)}`),
    [botId],
  );
  const bot = useLoad(loadBot, Boolean(session && botId));
  const loadSources = useCallback(
    () => api<{ sources: MemorySource[] }>("/api/memory/sources"),
    [],
  );
  const sources = useLoad(loadSources, Boolean(session));
  const loadTools = useCallback(
    () =>
      api<{ tools: MemorySourceTool[] }>(
        `/api/memory/sources/available/${encodeURIComponent(botId)}`,
      ),
    [botId],
  );
  const tools = useLoad(loadTools, Boolean(session && botId));
  const loadProactive = useCallback(
    () => api<{ settings: ProactiveSetting[] }>("/api/proactive/settings"),
    [],
  );
  const proactive = useLoad(loadProactive, Boolean(session));
  const loadChannels = useCallback(
    () =>
      api<{
        conversations: {
          id: string;
          name: string;
          active: boolean;
          agentIds: string[];
        }[];
      }>("/api/delivery/conversations"),
    [],
  );
  const channels = useLoad(loadChannels, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const mine =
    sources.data?.sources.filter((source) => source.agentId === botId) ?? [];
  const research =
    proactive.data?.settings.filter((setting) => setting.agentId === botId) ??
    [];
  const chosen = tools.data?.tools.find((tool) => tool.ref === toolRef);
  const properties = chosen?.inputSchema.properties;
  const settings =
    properties && typeof properties === "object" && !Array.isArray(properties)
      ? Object.entries(properties).flatMap(([name, value]) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? [
                {
                  name,
                  schema: value as {
                    type?: string;
                    title?: string;
                    description?: string;
                    enum?: unknown[];
                  },
                },
              ]
            : [],
        )
      : [];
  const required = Array.isArray(chosen?.inputSchema.required)
    ? chosen.inputSchema.required
    : [];
  const offeredChannels =
    channels.data?.conversations.filter(
      (channel) => channel.active && channel.agentIds.includes(botId),
    ) ?? [];

  async function sourceAction(
    sourceId: string,
    kind: "sync" | "remove" | "enable" | "disable",
  ) {
    await action.run(`${sourceId}:${kind}`, async () => {
      await api(
        `/api/memory/sources/${encodeURIComponent(sourceId)}${kind === "sync" ? "/sync" : ""}`,
        {
          method:
            kind === "sync" ? "POST" : kind === "remove" ? "DELETE" : "PATCH",
          ...(kind === "enable" || kind === "disable"
            ? { body: { enabled: kind === "enable" } }
            : {}),
        },
      );
      await sources.refresh();
    });
  }
  async function addSource() {
    setFormError("");
    try {
      const values: Record<string, unknown> = {};
      for (const setting of settings) {
        const value = args[setting.name];
        if (!value) continue;
        if (
          setting.schema.type === "number" ||
          setting.schema.type === "integer"
        ) {
          const number = Number(value);
          if (!Number.isFinite(number))
            throw new Error(`Enter a number for ${setting.name}.`);
          values[setting.name] = number;
        } else if (setting.schema.type === "boolean")
          values[setting.name] = value === "true";
        else if (setting.schema.type === "array")
          values[setting.name] = value
            .split("\n")
            .map((entry) => entry.trim())
            .filter(Boolean);
        else if (setting.schema.type === "object")
          throw new Error("Choose an action with simple search settings.");
        else values[setting.name] = value;
      }
      await action.run("add-source", async () => {
        await api("/api/memory/sources", {
          method: "POST",
          body: {
            agentId: botId,
            toolRef,
            title: title.trim() || chosen?.title || toolRef,
            args: values,
          },
        });
        setAdding(false);
        setToolRef("");
        setTitle("");
        setArgs({});
        await sources.refresh();
      });
    } catch (failure) {
      setFormError(
        failure instanceof Error
          ? failure.message
          : "Check the source settings.",
      );
    }
  }
  async function researchAction(
    id: string,
    kind: "run" | "toggle" | "remove",
    enabled?: boolean,
  ) {
    await action.run(`${id}:${kind}`, async () => {
      if (kind === "run")
        await api(`/api/proactive/settings/${encodeURIComponent(id)}/run`, {
          method: "POST",
        });
      else if (kind === "toggle")
        await api(`/api/proactive/settings/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: { enabled },
        });
      else
        await api(`/api/proactive/settings/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
      await proactive.refresh();
    });
  }
  async function createResearch() {
    if (!channelId) return;
    await action.run("research", async () => {
      await api("/api/proactive/settings", {
        method: "POST",
        body: {
          agentId: botId,
          channelId,
          focus: focus.trim(),
          intervalMinutes,
        },
      });
      setResearchOpen(false);
      setChannelId("");
      setFocus("");
      await proactive.refresh();
    });
  }

  return (
    <Screen
      refreshing={sources.pending || proactive.pending || bot.pending}
      onRefresh={() => {
        void sources.refresh();
        void proactive.refresh();
        void bot.refresh();
        void tools.refresh();
        void channels.refresh();
      }}
    >
      <Text style={heading}>Memory</Text>
      <Text style={muted}>
        {bot.data?.agent.name ?? "This Bot"} · Which connected apps feed this
        Bot facts, and the background research it does for you.
      </Text>
      <Problem
        message={
          action.error ||
          formError ||
          sources.error ||
          proactive.error ||
          tools.error ||
          bot.error
        }
      />
      <Pressable
        accessibilityRole="link"
        onPress={() => router.push("/settings/memory")}
        style={card}
      >
        <Text style={{ color: colors.link }}>
          What your Bots remember about you is in Settings → Memory
        </Text>
      </Pressable>
      <Section title="Connected app sources">
        <Text style={muted}>
          Opt in to a read from an app this Bot can already access. Enabled
          sources refresh every 15 minutes, and their facts are available to
          this Bot only.
        </Text>
        <Button
          title={adding ? "Close" : "Add source"}
          onPress={() => {
            setFormError("");
            setAdding((value) => !value);
          }}
        />
        {adding && (
          <View style={card}>
            <Text style={muted}>Connected app action</Text>
            {(tools.data?.tools ?? []).map((tool) => (
              <Pressable
                key={tool.ref}
                accessibilityRole="radio"
                accessibilityState={{ checked: toolRef === tool.ref }}
                onPress={() => {
                  setToolRef(tool.ref);
                  setArgs({});
                }}
                style={{
                  borderWidth: toolRef === tool.ref ? 2 : 1,
                  borderColor:
                    toolRef === tool.ref ? colors.link : colors.border,
                  borderRadius: 8,
                  padding: 10,
                }}
              >
                <Text>{tool.title}</Text>
              </Pressable>
            ))}
            {chosen?.description ? (
              <Text style={muted}>{chosen.description}</Text>
            ) : null}
            <TextInput
              accessibilityLabel="Source name"
              placeholder="Source name, such as My project documents"
              maxLength={160}
              value={title}
              onChangeText={setTitle}
              style={input}
            />
            {settings.map(({ name, schema }) => (
              <View key={name} style={{ gap: 4 }}>
                <Text style={muted}>
                  {schema.title || name.replaceAll("_", " ")}
                  {required.includes(name) ? " *" : ""}
                </Text>
                {schema.type === "boolean" || schema.enum ? (
                  <View
                    style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}
                  >
                    {(schema.enum ?? ["true", "false"]).map((value) => {
                      const text = String(value);
                      return (
                        <Pressable
                          key={text}
                          accessibilityRole="radio"
                          accessibilityState={{
                            checked: args[name] === text,
                          }}
                          onPress={() => setArgs({ ...args, [name]: text })}
                          style={{
                            borderWidth: args[name] === text ? 2 : 1,
                            borderColor:
                              args[name] === text ? colors.link : colors.border,
                            borderRadius: 8,
                            padding: 8,
                          }}
                        >
                          <Text>{text}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : (
                  <TextInput
                    accessibilityLabel={schema.title || name}
                    placeholder={schema.title || name}
                    keyboardType={
                      schema.type === "number" || schema.type === "integer"
                        ? "numeric"
                        : "default"
                    }
                    value={args[name] ?? ""}
                    onChangeText={(value) =>
                      setArgs({ ...args, [name]: value })
                    }
                    style={input}
                  />
                )}
                {schema.description ? (
                  <Text style={muted}>{schema.description}</Text>
                ) : null}
              </View>
            ))}
            <Button
              title={
                action.busy === "add-source"
                  ? "Reading source…"
                  : "Add and sync source"
              }
              disabled={Boolean(action.busy) || !toolRef}
              onPress={() => {
                void addSource();
              }}
            />
          </View>
        )}
        {sources.data && mine.length === 0 && (
          <Text style={muted}>No connected app sources yet.</Text>
        )}
        {mine.map((source) => (
          <View key={source.id} style={card}>
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
              }}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ fontWeight: "600" }}>{source.title}</Text>
                <Text style={muted}>
                  {source.enabled
                    ? source.syncStatus === "succeeded"
                      ? "Up to date"
                      : source.syncStatus
                    : "Disabled"}
                  {source.lastSyncAt
                    ? ` · Last read ${new Date(source.lastSyncAt).toLocaleString()}`
                    : ""}
                </Text>
              </View>
              <Switch
                accessibilityLabel={`Read ${source.title}`}
                value={source.enabled}
                disabled={Boolean(action.busy)}
                onValueChange={(enabled) =>
                  void sourceAction(source.id, enabled ? "enable" : "disable")
                }
              />
            </View>
            {source.syncError ? (
              <Text style={{ color: colors.error }}>{source.syncError}</Text>
            ) : null}
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                title="Sync now"
                disabled={!source.enabled || Boolean(action.busy)}
                onPress={() => void sourceAction(source.id, "sync")}
              />
              <Button
                title="Remove"
                disabled={Boolean(action.busy)}
                onPress={() => void sourceAction(source.id, "remove")}
              />
            </View>
          </View>
        ))}
      </Section>
      <Section title="Background research">
        <Text style={muted}>
          A Bot you opt in looks through the apps it can already read, forms
          memories for you to review and suggests next steps. It can only read.
        </Text>
        <Button
          title={researchOpen ? "Close" : "Turn on background research"}
          onPress={() => setResearchOpen((value) => !value)}
        />
        {researchOpen && (
          <View style={card}>
            <Text style={muted}>Deliver suggestions to</Text>
            {offeredChannels.length === 0 && (
              <Text style={muted}>
                Start a conversation with this Bot first, then turn research on.
              </Text>
            )}
            {offeredChannels.map((channel) => (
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
                <Text>{channel.name}</Text>
              </Pressable>
            ))}
            <TextInput
              accessibilityLabel="What to look for"
              placeholder="What should it look for? (optional)"
              multiline
              maxLength={1000}
              value={focus}
              onChangeText={setFocus}
              style={input}
            />
            <Text style={muted}>How often</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {INTERVALS.map((minutes) => (
                <Pressable
                  key={minutes}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: intervalMinutes === minutes }}
                  onPress={() => setIntervalMinutes(minutes)}
                  style={{
                    borderWidth: intervalMinutes === minutes ? 2 : 1,
                    borderColor:
                      intervalMinutes === minutes ? colors.link : colors.border,
                    borderRadius: 8,
                    padding: 8,
                  }}
                >
                  <Text>
                    {minutes === 60
                      ? "Every hour"
                      : minutes === 240
                        ? "Every 4 hours"
                        : minutes === 720
                          ? "Every 12 hours"
                          : "Daily"}
                  </Text>
                </Pressable>
              ))}
            </View>
            <Button
              title={action.busy === "research" ? "Turning on…" : "Turn on"}
              disabled={Boolean(action.busy) || !channelId}
              onPress={() => {
                void createResearch();
              }}
            />
          </View>
        )}
        {proactive.data && research.length === 0 && (
          <Text style={muted}>Background research is off.</Text>
        )}
        {research.map((setting) => (
          <View key={setting.id} style={card}>
            <Text style={{ fontWeight: "600" }}>
              {setting.enabled ? "On" : "Paused"} · every{" "}
              {setting.intervalMinutes >= 1440
                ? "day"
                : setting.intervalMinutes >= 60
                  ? `${setting.intervalMinutes / 60} hours`
                  : `${setting.intervalMinutes} minutes`}
            </Text>
            {setting.focus ? <Text>{setting.focus}</Text> : null}
            <Text style={muted}>
              Last run: {setting.lastStatus}
              {setting.lastError ? ` · ${setting.lastError}` : ""}
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                title="Run now"
                disabled={Boolean(action.busy)}
                onPress={() => void researchAction(setting.id, "run")}
              />
              <Button
                title={setting.enabled ? "Pause" : "Resume"}
                disabled={Boolean(action.busy)}
                onPress={() =>
                  void researchAction(setting.id, "toggle", !setting.enabled)
                }
              />
              <Button
                title="Turn off"
                color={colors.error}
                disabled={Boolean(action.busy)}
                onPress={() => void researchAction(setting.id, "remove")}
              />
            </View>
          </View>
        ))}
      </Section>
    </Screen>
  );
}
