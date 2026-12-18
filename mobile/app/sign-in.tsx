import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { Button, Text, TextInput, View } from "react-native";
import { api, FINAL_SIGN_IN, type SignInRequest } from "../src/api";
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

/**
 * The private sign-in form for a Bot's request to be signed in to a website. The same device-
 * approval path the web route uses: type a login, confirm a saved one, take over the browser,
 * or decline. What is typed goes to the Bot's computer and is never part of a conversation.
 */
export default function SignInRequestScreen() {
  const { requestId = "" } = useLocalSearchParams<{ requestId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [save, setSave] = useState(false);
  const load = useCallback(
    () =>
      api<SignInRequest>(
        `/api/sign-in-requests/${encodeURIComponent(requestId)}`,
      ),
    [requestId],
  );
  const request = useLoad(load, Boolean(session && requestId));
  if (!session && !isPending) return <Redirect href="/" />;
  const data = request.data;
  const closed = data ? FINAL_SIGN_IN.includes(data.status) : false;

  async function act(name: string, work: () => Promise<unknown>) {
    await action.run(name, work);
    await request.refresh();
  }
  function submit() {
    if (!password) return;
    void act("submit", async () => {
      try {
        await api(
          `/api/sign-in-requests/${encodeURIComponent(requestId)}/submit`,
          {
            method: "POST",
            body: {
              ...(username ? { username } : {}),
              password,
              ...(code ? { code } : {}),
              save,
            },
          },
        );
      } finally {
        // Cleared whatever happened: a failed attempt is retyped, never kept.
        setPassword("");
        setCode("");
      }
    });
  }
  function signInWithSaved(loginId: string) {
    void act("saved", async () => {
      try {
        await api(
          `/api/sign-in-requests/${encodeURIComponent(requestId)}/use-saved`,
          {
            method: "POST",
            body: { loginId, ...(code ? { code } : {}) },
          },
        );
      } finally {
        setCode("");
      }
    });
  }
  function takeOver() {
    void act("takeover", () =>
      api(`/api/sign-in-requests/${encodeURIComponent(requestId)}/take-over`, {
        method: "POST",
      }),
    );
  }
  function finish() {
    void act("finish", () =>
      api(`/api/sign-in-requests/${encodeURIComponent(requestId)}/finish`, {
        method: "POST",
      }),
    );
  }
  function cancel() {
    void act("cancel", () =>
      api(`/api/sign-in-requests/${encodeURIComponent(requestId)}/cancel`, {
        method: "POST",
      }),
    );
  }

  return (
    <Screen
      refreshing={request.pending}
      onRefresh={() => void request.refresh()}
    >
      <Text style={heading}>
        {data ? `Sign in to ${data.origin}` : "Sign in"}
      </Text>
      <Text style={muted}>
        {data?.reason ??
          "Your Bot needs to be signed in to continue. What you enter here goes to its browser, not to the conversation."}
      </Text>
      <Problem message={action.error || request.error} />
      {data && closed ? (
        <Section title={data.status === "signed_in" ? "Signed in" : "Closed"}>
          <Text style={muted}>
            {data.outcome ?? "This sign-in request is no longer open."}
          </Text>
        </Section>
      ) : data?.status === "taken_over" ? (
        <Section title="Sign in by hand">
          <Text style={muted}>
            Take the Bot's browser, sign in, and hand it back. Then say you are
            done so the Bot carries on.
          </Text>
          <Button
            title="Open the Bot's browser"
            onPress={() =>
              router.push({
                pathname: "/computer",
                params: { botId: data.botId },
              })
            }
          />
          <Button
            title={action.busy === "finish" ? "Finishing…" : "I've signed in"}
            disabled={Boolean(action.busy)}
            onPress={finish}
          />
          <Button
            title="Cancel"
            disabled={Boolean(action.busy)}
            onPress={cancel}
          />
        </Section>
      ) : data ? (
        <>
          {data.outcome ? (
            <Text accessibilityRole="alert" style={{ color: colors.error }}>
              {data.outcome}
            </Text>
          ) : null}
          {data.savedLogins.length > 0 && (
            <Section title="Use a saved login">
              <Text style={muted}>
                Choosing one confirms it may be used for this sign-in to{" "}
                {data.origin}.
              </Text>
              {data.savedLogins.map((login) => (
                <View key={login.id} style={card}>
                  <Text style={{ fontWeight: "600" }}>{login.username}</Text>
                  <Text style={muted}>{data.origin}</Text>
                  <Button
                    title="Confirm and sign in"
                    disabled={Boolean(action.busy)}
                    onPress={() => signInWithSaved(login.id)}
                  />
                </View>
              ))}
            </Section>
          )}
          <Section title="Enter your login">
            <Text style={muted}>
              Typed straight into the Bot's browser. The Bot is only told
              whether it worked.
            </Text>
            <TextInput
              accessibilityLabel="Username or email"
              placeholder="Username or email"
              autoCapitalize="none"
              autoCorrect={false}
              value={username}
              onChangeText={setUsername}
              style={input}
            />
            <TextInput
              accessibilityLabel="Password"
              placeholder="Password"
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              value={password}
              onChangeText={setPassword}
              style={input}
            />
            <TextInput
              accessibilityLabel="Verification code, if the site asks for one"
              placeholder="Verification code, if the site asks for one"
              secureTextEntry
              keyboardType="number-pad"
              value={code}
              onChangeText={setCode}
              style={input}
            />
            {data.passwordManager ? (
              <Button
                title={save ? "✓ Save to Passwords" : "Save to Passwords"}
                onPress={() => setSave((value) => !value)}
              />
            ) : null}
            <Button
              title={action.busy === "submit" ? "Signing in…" : "Sign in"}
              disabled={Boolean(action.busy) || !password}
              onPress={submit}
            />
            <Button
              title="Take over to sign in"
              disabled={Boolean(action.busy)}
              onPress={takeOver}
            />
            <Button
              title="Decline"
              disabled={Boolean(action.busy)}
              onPress={cancel}
            />
          </Section>
        </>
      ) : null}
    </Screen>
  );
}
