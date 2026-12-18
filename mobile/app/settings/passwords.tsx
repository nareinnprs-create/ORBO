import { Redirect } from "expo-router";
import { useCallback } from "react";
import { Alert, Button, Text, View } from "react-native";
import { api, type SavedLogin } from "../../src/api";
import { authClient } from "../../src/auth";
import {
  card,
  colors,
  heading,
  muted,
  Problem,
  Screen,
  useAction,
} from "../../src/ui";
import { useLoad } from "../../src/use-load";

/** Logins saved when signing a Bot in to a website. A password is write-only and never shown. */
export default function PasswordsSettingsScreen() {
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const load = useCallback(
    () =>
      api<{ passwordManager: boolean; logins: SavedLogin[] }>("/api/passwords"),
    [],
  );
  const logins = useLoad(load, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;

  async function remove(id: string) {
    await action.run(id, async () => {
      await api(`/api/passwords/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      await logins.refresh();
    });
  }

  return (
    <Screen refreshing={logins.pending} onRefresh={() => void logins.refresh()}>
      <Text style={heading}>Passwords</Text>
      <Text style={muted}>
        Logins you saved when signing a Bot in to a website. A Bot never sees
        them, and each use needs your confirmation.
      </Text>
      <Problem message={action.error || logins.error} />
      {logins.data && !logins.data.passwordManager ? (
        <Text style={muted}>
          Saved passwords are turned off for this workspace. Existing logins are
          kept but not offered.
        </Text>
      ) : logins.data && logins.data.logins.length === 0 ? (
        <Text style={muted}>
          No saved logins. Choose Save to Passwords when you sign a Bot in to a
          website.
        </Text>
      ) : (
        logins.data?.logins.map((login) => (
          <View key={login.id} style={card}>
            <Text style={{ fontWeight: "600" }}>{login.origin}</Text>
            <Text style={muted}>
              {login.username}
              {login.lastUsedAt
                ? ` · last used ${new Date(login.lastUsedAt).toLocaleDateString()}`
                : " · never used"}
            </Text>
            <Button
              title="Delete"
              color={colors.error}
              disabled={Boolean(action.busy)}
              onPress={() =>
                Alert.alert(
                  "Delete this saved login?",
                  `${login.origin} · ${login.username}`,
                  [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: "Delete",
                      style: "destructive",
                      onPress: () => void remove(login.id),
                    },
                  ],
                )
              }
            />
          </View>
        ))
      )}
    </Screen>
  );
}
