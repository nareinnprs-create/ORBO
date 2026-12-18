import { Redirect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { Button, Pressable, Text, TextInput, View } from "react-native";
import { api, type Bot, type BotLifecycle } from "../src/api";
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

const NOTIFY = [
  { value: "all", label: "Everything" },
  { value: "needs_input", label: "Only when it needs me" },
  { value: "none", label: "Nothing" },
] as const;

/** Who this Bot is, who can find it, where it runs, and how much it tells you. */
export default function BotSetupScreen() {
  const { botId = "" } = useLocalSearchParams<{ botId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [draft, setDraft] = useState<{
    field: "name" | "title" | "roleDescription";
    value: string;
  } | null>(null);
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
  if (!session && !isPending) return <Redirect href="/" />;
  const agent = bot.data?.agent;
  const editable = Boolean(agent?.canManage);
  const builtIn = !agent?.endpoint || agent?.builtIn;
  const role = agent?.roleDescription ?? "";

  async function save(patch: Record<string, string>) {
    if (!agent) return;
    await action.run("save", async () => {
      await api(`/api/agents/${encodeURIComponent(botId)}`, {
        method: "PATCH",
        body: {
          name: patch.name ?? agent.name,
          title: patch.title ?? agent.title ?? "",
          roleDescription: patch.roleDescription ?? role,
          visibility: patch.visibility ?? agent.visibility ?? "private",
          ...(builtIn ? {} : { endpoint: agent.endpoint ?? "" }),
        },
      });
      setDraft(null);
      await bot.refresh();
    });
  }
  async function setNotify(notify: "all" | "needs_input" | "none") {
    await action.run("notify", async () => {
      await api(`/api/bots/${encodeURIComponent(botId)}/notifications`, {
        method: "PUT",
        body: { notify },
      });
      await lifecycle.refresh();
    });
  }

  const rows = [
    { field: "name" as const, label: "Name", value: agent?.name ?? "" },
    { field: "title" as const, label: "Title", value: agent?.title ?? "" },
    {
      field: "roleDescription" as const,
      label: "Role",
      value: role,
    },
  ];

  return (
    <Screen
      refreshing={bot.pending || lifecycle.pending}
      onRefresh={() => {
        void bot.refresh();
        void lifecycle.refresh();
      }}
    >
      <Text style={heading}>Setup</Text>
      <Text style={muted}>
        {agent?.name ?? "This Bot"} · Who this Bot is, who can find it, and
        where it runs.
      </Text>
      <Problem message={action.error || bot.error || lifecycle.error} />
      <Section title="Identity">
        {rows.map((row) => (
          <View key={row.field} style={card}>
            <Text style={muted}>{row.label}</Text>
            <Text>{row.value || "Not set"}</Text>
            {editable ? (
              <Button
                title={`Edit ${row.label.toLowerCase()}`}
                disabled={Boolean(action.busy)}
                onPress={() => setDraft({ field: row.field, value: row.value })}
              />
            ) : null}
          </View>
        ))}
        {draft ? (
          <View style={card}>
            <Text style={{ fontWeight: "600" }}>
              Edit {draft.field === "roleDescription" ? "role" : draft.field}
            </Text>
            <TextInput
              accessibilityLabel="New value"
              multiline={draft.field === "roleDescription"}
              value={draft.value}
              onChangeText={(value) => setDraft({ ...draft, value })}
              style={input}
            />
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                title={action.busy === "save" ? "Saving…" : "Save"}
                disabled={
                  Boolean(action.busy) ||
                  (draft.field === "name" && !draft.value.trim())
                }
                onPress={() => void save({ [draft.field]: draft.value.trim() })}
              />
              <Button title="Cancel" onPress={() => setDraft(null)} />
            </View>
          </View>
        ) : null}
        <View style={card}>
          <Text style={{ fontWeight: "600" }}>Visibility</Text>
          <Text style={muted}>
            {agent?.visibility === "private"
              ? "Only you can see it and start conversations with it."
              : "Everyone in the deployment can find and use it."}
          </Text>
          {editable ? (
            <View style={{ flexDirection: "row", gap: 8 }}>
              {(["private", "public"] as const).map((option) => (
                <Pressable
                  key={option}
                  accessibilityRole="radio"
                  accessibilityState={{
                    checked: (agent?.visibility ?? "private") === option,
                  }}
                  disabled={Boolean(action.busy)}
                  onPress={() => {
                    if (agent?.visibility !== option)
                      void save({ visibility: option });
                  }}
                  style={{
                    flex: 1,
                    borderWidth:
                      (agent?.visibility ?? "private") === option ? 2 : 1,
                    borderColor:
                      (agent?.visibility ?? "private") === option
                        ? colors.link
                        : colors.border,
                    borderRadius: 8,
                    padding: 10,
                  }}
                >
                  <Text>{option === "private" ? "Private" : "Public"}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
        {agent?.systemOwned ? (
          <Text style={muted}>
            System owned: ships with this deployment rather than belonging to a
            person.
          </Text>
        ) : null}
      </Section>
      <Section title="Connection">
        <View style={card}>
          <Text style={{ fontWeight: "600" }}>
            {builtIn ? "Built in" : "Endpoint"}
          </Text>
          <Text style={muted}>
            {builtIn
              ? "Runs on this deployment's own Bot. Nothing to connect and nothing to authenticate."
              : agent?.endpoint}
          </Text>
        </View>
      </Section>
      <Section title="Notifications">
        <Text style={muted}>
          How loudly this Bot reaches you. Badges always show.
        </Text>
        {NOTIFY.map((option) => (
          <Pressable
            key={option.value}
            accessibilityRole="radio"
            accessibilityState={{
              checked:
                (lifecycle.data?.lifecycle.notify ?? "all") === option.value,
            }}
            disabled={Boolean(action.busy)}
            onPress={() => {
              if (lifecycle.data?.lifecycle.notify !== option.value)
                void setNotify(option.value);
            }}
            style={{
              borderWidth:
                (lifecycle.data?.lifecycle.notify ?? "all") === option.value
                  ? 2
                  : 1,
              borderColor:
                (lifecycle.data?.lifecycle.notify ?? "all") === option.value
                  ? colors.link
                  : colors.border,
              borderRadius: 8,
              padding: 10,
            }}
          >
            <Text>{option.label}</Text>
          </Pressable>
        ))}
      </Section>
    </Screen>
  );
}
