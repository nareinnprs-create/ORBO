import { Redirect, router } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useState } from "react";
import { Alert, Button, Pressable, Text, TextInput, View } from "react-native";
import { api, type PluginConnections, type PluginsPage } from "../../src/api";
import { authClient } from "../../src/auth";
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
} from "../../src/ui";
import { useLoad } from "../../src/use-load";

/** The services a Bot reads as you: your own connected accounts, and your saved-consent answers. */
export default function ConnectedAccountsScreen() {
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState("");
  const loadPlugins = useCallback(() => api<PluginsPage>("/api/plugins"), []);
  const plugins = useLoad(loadPlugins, Boolean(session));
  const loadConnections = useCallback(
    () => api<PluginConnections>("/api/plugins/connections"),
    [],
  );
  const connections = useLoad(loadConnections, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const connected = new Set(
    (connections.data?.connections ?? [])
      .filter((row) => row.holder !== "deployment")
      .map((row) => row.serverId),
  );
  const added = new Set(
    (plugins.data?.servers ?? []).map((server) => server.id),
  );
  const yours = (plugins.data?.catalogue ?? []).filter(
    (entry) => entry.auth === "user-oauth" && added.has(entry.key),
  );
  const brokered = (plugins.data?.servers ?? []).filter(
    (server) =>
      server.provenance === "composio" &&
      server.authScheme !== "NO_AUTH" &&
      server.accountMode !== "shared",
  );
  const shared = (plugins.data?.servers ?? []).filter(
    (server) =>
      server.provenance === "composio" && server.accountMode === "shared",
  );
  const accounts = [
    ...yours.map((entry) => ({
      key: entry.key,
      title: entry.title,
      summary: entry.summary,
    })),
    ...brokered.map((server) => ({
      key: server.id,
      title: server.title,
      summary: server.summary || `Connect your ${server.title} account.`,
    })),
  ];
  const query = search.trim().toLocaleLowerCase();
  const matching = accounts.filter((account) =>
    `${account.title} ${account.summary}`.toLocaleLowerCase().includes(query),
  );
  const connectedCount = accounts.filter((account) =>
    connected.has(account.key),
  ).length;
  const failed = plugins.error || connections.error;

  async function connect(serverId: string) {
    setNotice("");
    await action.run(serverId, async () => {
      const result = await api<{ authorizationUrl?: string | null }>(
        `/api/plugins/servers/${encodeURIComponent(serverId)}/connect?returnTo=settings`,
        { method: "POST" },
      );
      if (!result.authorizationUrl) {
        setNotice(
          "This deployment answered without a consent link, so there was nowhere to send you and nothing was connected. Try again, and tell an administrator if it persists.",
        );
        return;
      }
      await WebBrowser.openBrowserAsync(result.authorizationUrl);
      setNotice("Finished consenting in the browser? Pull down to refresh.");
    });
  }
  async function clearConsents() {
    await action.run("consents", async () => {
      await api("/api/team-bots/consents", { method: "DELETE" });
      setNotice("Cleared. Each shared Bot will ask again.");
    });
  }

  return (
    <Screen
      refreshing={plugins.pending || connections.pending}
      onRefresh={() => {
        void plugins.refresh();
        void connections.refresh();
      }}
    >
      <Text style={heading}>Connected accounts</Text>
      <Text style={muted}>
        Connect your apps so your Bots can work with them.
      </Text>
      <Problem message={action.error || failed || undefined} />
      {notice ? <Text style={muted}>{notice}</Text> : null}
      {plugins.data && connections.data && !failed ? (
        <>
          {accounts.length === 0 ? (
            <Text style={muted}>
              Nothing to connect yet. These appear once an administrator enables
              a connector that reads as the person asking.
            </Text>
          ) : (
            <>
              <Text style={muted}>
                {connectedCount} connected · {accounts.length} available
              </Text>
              <TextInput
                accessibilityLabel="Search apps"
                placeholder="Search apps"
                value={search}
                onChangeText={setSearch}
                style={input}
              />
              {matching.length === 0 ? (
                <Text style={muted}>No apps match "{search.trim()}".</Text>
              ) : (
                (["connected", "not connected"] as const).map((group) => {
                  const rows = matching.filter((account) =>
                    group === "connected"
                      ? connected.has(account.key)
                      : !connected.has(account.key),
                  );
                  if (rows.length === 0) return null;
                  return (
                    <Section
                      key={group}
                      title={
                        group === "connected" ? "Connected" : "Not connected"
                      }
                    >
                      {rows.map((account) => (
                        <View
                          key={account.key}
                          style={[
                            card,
                            {
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 12,
                            },
                          ]}
                        >
                          <Pressable
                            accessibilityRole="link"
                            accessibilityLabel={`Open ${account.title}`}
                            onPress={() =>
                              router.push({
                                pathname: "/settings/connected-account",
                                params: { key: account.key },
                              })
                            }
                            style={{ flex: 1 }}
                          >
                            <Text style={{ fontWeight: "600" }}>
                              {account.title}
                            </Text>
                            <Text style={muted} numberOfLines={2}>
                              {account.summary}
                            </Text>
                          </Pressable>
                          {connected.has(account.key) ? (
                            <Text style={{ color: colors.success }}>
                              Connected
                            </Text>
                          ) : (
                            <Button
                              title="Connect"
                              disabled={Boolean(action.busy)}
                              onPress={() => void connect(account.key)}
                            />
                          )}
                        </View>
                      ))}
                    </Section>
                  );
                })
              )}
            </>
          )}
          {shared.length > 0 && (
            <Section title="Shared by your organisation">
              {shared.map((server) => (
                <View key={server.id} style={card}>
                  <Text style={{ fontWeight: "600" }}>{server.title}</Text>
                  <Text style={muted}>
                    Shared by your organisation. Bots act as the team account.
                  </Text>
                </View>
              ))}
            </Section>
          )}
        </>
      ) : null}
      <Section title="Bots shared with you">
        <Text style={muted}>
          A Bot someone shared with you uses their connected apps, and yours
          only where you allowed it on the card it showed you.
        </Text>
        <Button
          title="Forget my answers"
          disabled={Boolean(action.busy)}
          onPress={() =>
            Alert.alert(
              "Forget your answers?",
              "Each shared Bot will ask again before using your accounts.",
              [
                { text: "Cancel", style: "cancel" },
                {
                  text: "Clear",
                  style: "destructive",
                  onPress: () => void clearConsents(),
                },
              ],
            )
          }
        />
      </Section>
    </Screen>
  );
}
