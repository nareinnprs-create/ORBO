import { Redirect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { Button, Pressable, Text, TextInput, View } from "react-native";
import { api, type Bot, type CurrentUser, type TeamBotsData } from "../src/api";
import { authClient } from "../src/auth";
import { audienceSummary } from "../src/bot-tabs";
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

const splitList = (value: string) =>
  value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

/** Who else can use this Bot: publish to the team or named people and groups, or unpublish. */
export default function BotSharingScreen() {
  const { botId = "" } = useLocalSearchParams<{ botId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [audience, setAudience] = useState<"team" | "people">("team");
  const [emails, setEmails] = useState("");
  const [groups, setGroups] = useState("");
  const [assignGroup, setAssignGroup] = useState("");
  const loadBot = useCallback(
    () => api<{ agent: Bot }>(`/api/agents/${encodeURIComponent(botId)}`),
    [botId],
  );
  const bot = useLoad(loadBot, Boolean(session && botId));
  const loadTeam = useCallback(() => api<TeamBotsData>("/api/team-bots"), []);
  const team = useLoad(loadTeam, Boolean(session));
  const loadMe = useCallback(() => api<{ user: CurrentUser }>("/api/me"), []);
  const me = useLoad(loadMe, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const published = team.data?.teamBots.find((row) => row.id === botId);
  const publishable = team.data?.publishable.some((row) => row.id === botId);
  const admin = me.data?.user.role === "admin";

  async function publish() {
    await action.run("publish", async () => {
      await api(`/api/team-bots/${encodeURIComponent(botId)}/publication`, {
        method: "PUT",
        body: {
          audience,
          emails: audience === "people" ? splitList(emails) : [],
          groups: audience === "people" ? splitList(groups) : [],
        },
      });
      await team.refresh();
    });
  }
  async function unpublish() {
    await action.run("unpublish", async () => {
      await api(`/api/team-bots/${encodeURIComponent(botId)}/publication`, {
        method: "DELETE",
      });
      await team.refresh();
    });
  }
  async function assign() {
    const group = assignGroup.trim();
    if (!group) return;
    await action.run("assign", async () => {
      await api(`/api/team-bots/${encodeURIComponent(botId)}/assignments`, {
        method: "POST",
        body: { group },
      });
      setAssignGroup("");
      await team.refresh();
    });
  }
  async function unassign(group: string) {
    await action.run(group, async () => {
      await api(
        `/api/team-bots/${encodeURIComponent(botId)}/assignments/${encodeURIComponent(group)}`,
        { method: "DELETE" },
      );
      await team.refresh();
    });
  }

  return (
    <Screen
      refreshing={bot.pending || team.pending}
      onRefresh={() => {
        void bot.refresh();
        void team.refresh();
      }}
    >
      <Text style={heading}>Sharing</Text>
      <Text style={muted}>
        {bot.data?.agent.name ?? "This Bot"} · Who else can use this Bot. Each
        chat with it is private to the person having it.
      </Text>
      <Problem message={action.error || bot.error || team.error} />
      <Section title="Published">
        {published ? (
          <View style={card}>
            <Text style={{ fontWeight: "600" }}>
              {published.audience === "team"
                ? "To the whole team"
                : `To ${[...(published.people ?? []), ...(published.groups ?? []).map((group) => `group ${group}`)].join(", ")}`}
            </Text>
            <Text style={muted}>
              {published.visibleToTeam
                ? "Each chat with it is private to the person having it."
                : "Hidden from teammates until it has a real name and a description."}
            </Text>
            {bot.data?.agent.mine ? (
              <Button
                title="Unpublish"
                disabled={Boolean(action.busy)}
                onPress={() => {
                  void unpublish();
                }}
              />
            ) : null}
          </View>
        ) : (
          <Text style={muted}>
            {bot.data?.agent.visibility === "public"
              ? "Not published to the team. It is public, so everyone in the deployment can already use it."
              : bot.data?.agent.mine
                ? "Not published. Only you can use it."
                : "Not published."}
          </Text>
        )}
      </Section>
      {bot.data?.agent.mine && (published || publishable) ? (
        <Section title={published ? "Who it is published to" : "Publish"}>
          <Text style={muted}>
            Publishing does not change its visibility, and it can be undone.{" "}
            {audienceSummary(published)}
          </Text>
          <View style={card}>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {(["team", "people"] as const).map((option) => (
                <Pressable
                  key={option}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: audience === option }}
                  onPress={() => setAudience(option)}
                  style={{
                    flex: 1,
                    borderWidth: audience === option ? 2 : 1,
                    borderColor:
                      audience === option ? colors.link : colors.border,
                    borderRadius: 8,
                    padding: 10,
                  }}
                >
                  <Text>
                    {option === "team"
                      ? "The whole team"
                      : "Specific people or groups"}
                  </Text>
                </Pressable>
              ))}
            </View>
            {audience === "people" ? (
              <>
                <TextInput
                  accessibilityLabel="People, by email"
                  placeholder="People, by email (comma separated)"
                  autoCapitalize="none"
                  value={emails}
                  onChangeText={setEmails}
                  style={input}
                />
                <TextInput
                  accessibilityLabel="Groups"
                  placeholder="Groups (comma separated)"
                  autoCapitalize="none"
                  value={groups}
                  onChangeText={setGroups}
                  style={input}
                />
              </>
            ) : null}
            <Button
              title={
                action.busy === "publish"
                  ? "Saving…"
                  : published
                    ? "Update"
                    : "Publish to team"
              }
              disabled={Boolean(action.busy)}
              onPress={() => {
                void publish();
              }}
            />
          </View>
        </Section>
      ) : null}
      {admin && published ? (
        <Section title="Assign to groups">
          <Text style={muted}>
            An assigned Bot is pinned at the top of every member's Bots list.
            Use * for the whole team.
          </Text>
          {(published.assignments ?? []).map((name) => (
            <View
              key={name}
              style={[
                card,
                {
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                },
              ]}
            >
              <Text style={{ fontWeight: "600" }}>
                {name === "*" ? "Whole team" : name}
              </Text>
              <Button
                title="Remove"
                disabled={Boolean(action.busy)}
                onPress={() => {
                  void unassign(name);
                }}
              />
            </View>
          ))}
          <View style={card}>
            <TextInput
              accessibilityLabel="Group, or *"
              placeholder="Group, or * for the whole team"
              autoCapitalize="none"
              value={assignGroup}
              onChangeText={setAssignGroup}
              style={input}
            />
            <Button
              title="Assign"
              disabled={Boolean(action.busy) || !assignGroup.trim()}
              onPress={() => {
                void assign();
              }}
            />
          </View>
        </Section>
      ) : null}
    </Screen>
  );
}
