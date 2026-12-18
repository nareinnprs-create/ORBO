import { Redirect, useLocalSearchParams } from "expo-router";
import { useCallback } from "react";
import { Switch, Text, View } from "react-native";
import {
  api,
  type Bot,
  type CurrentUser,
  type GrantedPlugins,
  type PluginsPage,
} from "../src/api";
import { authClient } from "../src/auth";
import { connectorName, connectorTools } from "../src/bot-tabs";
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

/** The skills and apps one Bot may use: your own skills switched on here, everything granted listed. */
export default function BotAccessScreen() {
  const { botId = "" } = useLocalSearchParams<{ botId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const loadBot = useCallback(
    () => api<{ agent: Bot }>(`/api/agents/${encodeURIComponent(botId)}`),
    [botId],
  );
  const bot = useLoad(loadBot, Boolean(session && botId));
  const loadGranted = useCallback(
    () => api<GrantedPlugins>(`/api/plugins/for/${encodeURIComponent(botId)}`),
    [botId],
  );
  const granted = useLoad(loadGranted, Boolean(session && botId));
  const loadMe = useCallback(() => api<{ user: CurrentUser }>("/api/me"), []);
  const me = useLoad(loadMe, Boolean(session));
  const loadPlugins = useCallback(() => api<PluginsPage>("/api/plugins"), []);
  const plugins = useLoad(loadPlugins, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;

  const mine = bot.data?.agent.mine === true;
  const mySkills = (plugins.data?.skills ?? []).filter(
    (skill) => skill.ownerUserId === me.data?.user.id,
  );
  const connectors = [
    ...connectorTools(granted.data ?? { tools: [], skills: [] }).entries(),
  ];
  const grantedSkills = granted.data?.skills ?? [];

  const setSkill = (slug: string, enabled: boolean) =>
    action.run(slug, async () => {
      if (enabled)
        await api("/api/plugins/grants", {
          method: "POST",
          body: { kind: "skill", ref: slug, agentId: botId },
        });
      else
        await api(
          `/api/plugins/grants?kind=skill&ref=${encodeURIComponent(slug)}&agentId=${encodeURIComponent(botId)}`,
          { method: "DELETE" },
        );
      await granted.refresh();
    });

  return (
    <Screen
      refreshing={
        bot.pending || granted.pending || plugins.pending || me.pending
      }
      onRefresh={() => {
        void bot.refresh();
        void granted.refresh();
        void plugins.refresh();
        void me.refresh();
      }}
    >
      <Text style={heading}>Skills and access</Text>
      <Text style={muted}>
        The skills, apps and other Bots this Bot may use.
      </Text>
      <Problem
        message={
          action.error ||
          bot.error ||
          granted.error ||
          plugins.error ||
          me.error
        }
      />
      {mine ? (
        <Section title="Your skills">
          <Text style={muted}>
            A skill this Bot carries is offered in its composer as /name.
          </Text>
          {mySkills.length === 0 ? (
            <Text style={muted}>
              You have not written a skill yet. Write one on the Skills page.
            </Text>
          ) : (
            mySkills.map((skill) => (
              <View
                key={skill.slug}
                style={[
                  card,
                  { flexDirection: "row", alignItems: "center", gap: 12 },
                ]}
              >
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={{ fontWeight: "600" }}>/{skill.slug}</Text>
                  <Text style={muted}>{skill.summary}</Text>
                </View>
                <Switch
                  accessibilityLabel={skill.slug}
                  value={skill.grantedTo?.includes(botId) ?? false}
                  disabled={Boolean(action.busy) || !granted.data}
                  onValueChange={(enabled) => {
                    void setSkill(skill.slug, enabled);
                  }}
                />
              </View>
            ))
          )}
        </Section>
      ) : null}
      <Section title="Granted">
        <Text style={muted}>
          What this Bot may reach when it works. Anything not listed is refused
          when called.
        </Text>
        {connectors.length === 0 && grantedSkills.length === 0 ? (
          <Text style={muted}>
            Nothing granted yet. An administrator grants apps from the Plugins
            screens; until then this Bot can converse, and nothing more.
          </Text>
        ) : null}
        {connectors.map(([key, labels]) => (
          <View key={key} style={card}>
            <Text style={{ fontWeight: "600" }}>{connectorName(key)}</Text>
            <Text style={muted}>
              {labels.slice(0, 4).join(", ")}
              {labels.length > 4 ? ` and ${labels.length - 4} more` : ""}
            </Text>
            <Text style={muted}>
              {labels.length} {labels.length === 1 ? "tool" : "tools"}
            </Text>
          </View>
        ))}
        {grantedSkills.map((skill) => (
          <View key={skill.slug} style={card}>
            <Text style={{ fontWeight: "600" }}>{skill.title}</Text>
            <Text style={muted}>{skill.summary}</Text>
            <Text style={muted}>Skill</Text>
          </View>
        ))}
      </Section>
    </Screen>
  );
}
