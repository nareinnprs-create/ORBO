import { Redirect, router } from "expo-router";
import { useCallback } from "react";
import { Button, Pressable, Text, View } from "react-native";
import { api, type TeamBotsData } from "../src/api";
import { authClient } from "../src/auth";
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
 * Team Bots: Bots other people published to the team, plus your own Bots not published yet.
 * Publishing and assigning happen on each Bot's Sharing screen.
 */
export default function TeamBotsScreen() {
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const load = useCallback(() => api<TeamBotsData>("/api/team-bots"), []);
  const team = useLoad(load, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;

  async function unpublish(botId: string) {
    await action.run(botId, async () => {
      await api(`/api/team-bots/${encodeURIComponent(botId)}/publication`, {
        method: "DELETE",
      });
      await team.refresh();
    });
  }

  return (
    <Screen refreshing={team.pending} onRefresh={() => void team.refresh()}>
      <Text style={heading}>Team Bots</Text>
      <Text style={muted}>
        Bots published to your team. Each chat with one is private to you.
      </Text>
      <Problem message={action.error || team.error} />
      <Section title="teamBots.published">
        {team.data && team.data.teamBots.length === 0 && (
          <Text style={muted}>No Team Bots yet.</Text>
        )}
        {team.data?.teamBots.map((bot) => (
          <View key={bot.id} style={card}>
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={`Open ${bot.name}`}
              onPress={() =>
                router.push({ pathname: "/bot", params: { botId: bot.id } })
              }
            >
              <Text style={{ fontWeight: "600", color: colors.link }}>
                {bot.name}
              </Text>
              {bot.title ? <Text style={muted}>{bot.title}</Text> : null}
            </Pressable>
            <Text style={muted}>
              {bot.audience === "team"
                ? "Published to the whole team"
                : "Published to specific people or groups"}
              {bot.visibleToTeam
                ? ""
                : " · hidden from teammates until it has a real name and description"}
            </Text>
            {bot.mine ? (
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Button
                  title="Start a chat"
                  onPress={() =>
                    router.push({ pathname: "/new", params: { agent: bot.id } })
                  }
                />
                <Button
                  title="Sharing"
                  onPress={() =>
                    router.push({
                      pathname: "/bot-sharing",
                      params: { botId: bot.id },
                    })
                  }
                />
                <Button
                  title="Unpublish"
                  disabled={Boolean(action.busy)}
                  onPress={() => void unpublish(bot.id)}
                />
              </View>
            ) : (
              <Button
                title="Start a chat"
                onPress={() =>
                  router.push({ pathname: "/new", params: { agent: bot.id } })
                }
              />
            )}
          </View>
        ))}
      </Section>
      <Section title="teamBots.notPublished">
        {team.data && team.data.publishable.length === 0 && (
          <Text style={muted}>All of your Bots are published.</Text>
        )}
        {team.data?.publishable.map((bot) => (
          <View
            key={bot.id}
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
              <Text style={{ fontWeight: "600" }}>{bot.name}</Text>
              {bot.title ? <Text style={muted}>{bot.title}</Text> : null}
            </View>
            <Button
              title="Publish"
              onPress={() =>
                router.push({
                  pathname: "/bot-sharing",
                  params: { botId: bot.id },
                })
              }
            />
          </View>
        ))}
      </Section>
    </Screen>
  );
}
