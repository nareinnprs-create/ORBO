import { Redirect, useLocalSearchParams } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useState } from "react";
import { Button, Text, View } from "react-native";
import { api, type PluginConnections, type PluginsPage } from "../../src/api";
import { authClient } from "../../src/auth";
import {
  card,
  colors,
  heading,
  muted,
  Problem,
  Screen,
  Section,
  useAction,
} from "../../src/ui";
import { useLoad } from "../../src/use-load";

/** One connected account: connect it through the vendor's consent link, or see what was granted. */
export default function ConnectedAccountScreen() {
  const { key = "" } = useLocalSearchParams<{ key: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [notice, setNotice] = useState("");
  const loadPlugins = useCallback(() => api<PluginsPage>("/api/plugins"), []);
  const plugins = useLoad(loadPlugins, Boolean(session));
  const loadConnections = useCallback(
    () => api<PluginConnections>("/api/plugins/connections"),
    [],
  );
  const connections = useLoad(loadConnections, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const entry = plugins.data?.catalogue.find((item) => item.key === key);
  const server = (plugins.data?.servers ?? []).find((row) => row.id === key);
  const enabled = server !== undefined;
  const connection = (connections.data?.connections ?? []).find(
    (row) => row.serverId === key && row.holder !== "deployment",
  );
  const brokered =
    server?.provenance === "composio" && server.accountMode !== "shared";

  async function connect() {
    setNotice("");
    await action.run("connect", async () => {
      const result = await api<{ authorizationUrl?: string | null }>(
        `/api/plugins/servers/${encodeURIComponent(key)}/connect?returnTo=settings`,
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

  return (
    <Screen
      refreshing={plugins.pending || connections.pending}
      onRefresh={() => {
        void plugins.refresh();
        void connections.refresh();
      }}
    >
      <Text style={heading}>{entry?.title ?? server?.title ?? key}</Text>
      <Problem message={action.error || plugins.error || connections.error} />
      {notice ? <Text style={muted}>{notice}</Text> : null}
      {brokered ? (
        <Section title="Your account">
          <View style={card}>
            <Text style={muted}>
              {connection
                ? "A Bot granted its tools reads this as you, and sees only what you can see."
                : "No Bot can read this as you. Connecting takes you to the vendor to consent."}
            </Text>
            {connection ? (
              <Text style={{ color: colors.success }}>Connected</Text>
            ) : (
              <Button
                title={action.busy === "connect" ? "Connecting…" : "Connect"}
                disabled={Boolean(action.busy)}
                onPress={() => void connect()}
              />
            )}
            {connection ? (
              <Text style={muted}>
                Disconnecting is not built yet. Revoke it in your{" "}
                {server?.vendor ?? "vendor"} account's third-party access
                settings.
              </Text>
            ) : null}
          </View>
        </Section>
      ) : entry?.auth !== "user-oauth" ? (
        <Text style={muted}>
          {entry
            ? "A Bot reaches this one with a credential the deployment holds, the same for everybody."
            : "This deployment has no connector by that name."}
        </Text>
      ) : (
        <>
          <Text style={muted}>{entry.summary}</Text>
          <Section title="Your account">
            <View style={card}>
              <Text style={muted}>
                {!enabled
                  ? "An administrator has not enabled this connector, so there is nothing to connect to yet."
                  : connection
                    ? "A Bot granted its tools reads this as you, and sees only what you can see."
                    : "No Bot can read this as you. Connecting takes you to the vendor to consent."}
              </Text>
              {connection ? (
                <Text style={{ color: colors.success }}>Connected</Text>
              ) : (
                <Button
                  title={action.busy === "connect" ? "Connecting…" : "Connect"}
                  disabled={!enabled || Boolean(action.busy)}
                  onPress={() => void connect()}
                />
              )}
            </View>
          </Section>
        </>
      )}
      {connection ? (
        <Section title="Access">
          <Text style={muted}>
            What you agreed to, as the vendor recorded it.
          </Text>
          <View style={card}>
            <Text style={{ fontWeight: "600" }}>Granted</Text>
            <Text>{connection.scope || "The vendor named no scope."}</Text>
          </View>
          <View style={card}>
            <Text style={{ fontWeight: "600" }}>Connected</Text>
            <Text style={muted}>
              {new Date(connection.connectedAt).toLocaleString()}
            </Text>
          </View>
        </Section>
      ) : null}
    </Screen>
  );
}
