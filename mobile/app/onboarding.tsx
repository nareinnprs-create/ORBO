import { Redirect, router } from "expo-router";
import { useCallback, useState } from "react";
import { Button, Pressable, Text, View } from "react-native";
import { api, type Bot, type CurrentUser } from "../src/api";
import { authClient, serverUrl } from "../src/auth";
import {
  needsOnboarding,
  onboardingRoster,
  starterPromptsForRole,
} from "../src/bot-tabs";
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

const POLICY_POINTS = [
  "Bots act under the rules this deployment sets: boundaries, approvals and skills. Anything a rule does not allow is refused, and the refusal is recorded.",
  "Every action a Bot takes is written to the deployment's audit trail with who started it, so administrators can see what happened and why.",
  "Credentials and account connections are encrypted at rest on the deployment. Conversations with Bots are private to you; a Bot you publish to the team keeps each person's chats private.",
] as const;

const STEP_COUNT = 4;

/** What `/health` says about the model runtime, read without a session. */
async function readRuntime() {
  const response = await fetch(`${serverUrl}/health`);
  const body = (await response.json().catch(() => null)) as {
    ok?: boolean;
    intelligence?: string;
  } | null;
  if (response.ok && body?.ok !== false) return { connected: true };
  return { connected: body?.intelligence === "ok" };
}

/**
 * First-run onboarding: welcome, the model runtime, the deployment's rules to acknowledge, and
 * the first Bot. Completion is one write (`POST /api/me/onboarding`), as on the web.
 */
export default function OnboardingScreen() {
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [step, setStep] = useState(0);
  const [accepted, setAccepted] = useState(false);
  const [chosenId, setChosenId] = useState<string | null>(null);
  // G41/G43: the role-seeded starter sentence picked on the last step, carried into `/new`.
  const [starter, setStarter] = useState<string | null>(null);
  const loadMe = useCallback(() => api<{ user: CurrentUser }>("/api/me"), []);
  const me = useLoad(loadMe, Boolean(session));
  const loadBots = useCallback(() => api<{ agents: Bot[] }>("/api/agents"), []);
  const bots = useLoad(loadBots, Boolean(session && step === 3));
  const health = useLoad(readRuntime, Boolean(session && step === 1));
  if (!session && !isPending) return <Redirect href="/" />;
  const user = me.data?.user;
  if (user && !needsOnboarding(user.onboarding)) return <Redirect href="/" />;
  const runtimeConnected = health.data?.connected;
  const roster = onboardingRoster(bots.data?.agents ?? []);
  const last = step === STEP_COUNT - 1;
  const blocked = step === 2 && !accepted;

  async function next() {
    if (!last) {
      setStep((current) => current + 1);
      return;
    }
    const done = await action.run("complete", async () => {
      await api("/api/me/onboarding", {
        method: "POST",
        body: { completed: true },
      });
    });
    if (done)
      router.replace(
        chosenId
          ? {
              pathname: "/new",
              params: {
                agent: chosenId,
                ...(starter ? { draft: starter } : {}),
              },
            }
          : "/",
      );
  }

  return (
    <Screen>
      <Text style={heading}>Welcome to ORBO</Text>
      <Text style={{ color: "#0f766e" }}>Your Personal AI Companion.</Text>
      <Text style={muted}>Think. Remember. Plan. Act.</Text>
      <Problem message={action.error || me.error} />
      {step === 0 && (
        <Text>
          Hand off tasks to your team of agents. A Bot can answer questions,
          remember what you tell it, and work on routines and goals you set.
        </Text>
      )}
      {step === 1 && (
        <Section title="No keys to enter">
          <Text style={muted}>
            ORBO is self-hosted. Bots answer through a model runtime connected
            once, on the deployment itself — nobody enters API keys here.
          </Text>
          {health.pending ? (
            <Text style={muted}>Checking the model runtime…</Text>
          ) : health.error ? (
            <Text style={muted}>
              The model runtime couldn't be checked. You can continue.
            </Text>
          ) : runtimeConnected ? (
            <Text style={{ color: colors.success }}>
              This deployment's model runtime is connected — you're set.
            </Text>
          ) : (
            <Text style={muted}>
              The model runtime isn't answering yet.{" "}
              {user?.role === "admin"
                ? "As an administrator, connect Intelligence in the deployment's environment — /health will say when it answers."
                : "If Bots can't answer, your administrator is the one who connects it."}
            </Text>
          )}
        </Section>
      )}
      {step === 2 && (
        <Section title="Before you start">
          <Text style={muted}>How ORBO handles your work here.</Text>
          {POLICY_POINTS.map((point) => (
            <View key={point} style={card}>
              <Text>{point}</Text>
            </View>
          ))}
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: accepted }}
            accessibilityLabel="I understand how Bots act on this deployment and that my actions are audited."
            onPress={() => setAccepted((value) => !value)}
            style={[
              card,
              {
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                borderColor: accepted ? colors.link : colors.border,
              },
            ]}
          >
            <Text style={{ color: accepted ? colors.link : colors.muted }}>
              {accepted ? "✓" : "○"}
            </Text>
            <Text style={{ flex: 1 }}>
              I understand how Bots act on this deployment and that my actions
              are audited.
            </Text>
          </Pressable>
        </Section>
      )}
      {step === 3 && (
        <Section title="Choose your first Bot">
          <Text style={muted}>
            Your first conversation with it opens your first channel. You can
            create your own Bots any time from the Bots page.
          </Text>
          <Problem message={bots.error} />
          {roster.map((bot) => {
            const chosen = chosenId === bot.id;
            return (
              <Pressable
                key={bot.id}
                accessibilityRole="button"
                accessibilityState={{ selected: chosen }}
                accessibilityLabel={bot.name}
                onPress={() => setChosenId(chosen ? null : bot.id)}
                style={[
                  card,
                  {
                    borderColor: chosen ? colors.link : colors.border,
                    borderWidth: chosen ? 2 : 1,
                  },
                ]}
              >
                <Text style={{ fontWeight: "600" }}>{bot.name}</Text>
                {bot.title ? <Text style={muted}>{bot.title}</Text> : null}
              </Pressable>
            );
          })}
          {bots.data && roster.length < 2 && (
            <Text style={muted}>
              This deployment publishes {roster.length}{" "}
              {roster.length === 1 ? "Bot" : "Bots"} so far — ask your
              administrator to publish more, or create your own from the Bots
              page once you're in.
            </Text>
          )}
          {/* G41: role-seeded starter sentences, carried into the first conversation. */}
          {starterPromptsForRole(user?.role).length > 0 ? (
            <View style={{ gap: 8 }}>
              <Text style={muted}>Or start with one of these</Text>
              {starterPromptsForRole(user?.role).map((prompt) => {
                const picked = starter === prompt;
                return (
                  <Pressable
                    key={prompt}
                    accessibilityRole="button"
                    accessibilityState={{ selected: picked }}
                    accessibilityLabel={prompt}
                    onPress={() => setStarter(picked ? null : prompt)}
                    style={[
                      card,
                      {
                        borderColor: picked ? colors.link : colors.border,
                        borderWidth: picked ? 2 : 1,
                      },
                    ]}
                  >
                    <Text>{prompt}</Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </Section>
      )}
      <Button
        title={
          action.busy === "complete"
            ? "Saving…"
            : last
              ? "Get started"
              : "Continue"
        }
        disabled={Boolean(action.busy) || blocked}
        onPress={() => {
          void next();
        }}
      />
      {step !== 0 && (
        <Button
          title="Back"
          disabled={Boolean(action.busy)}
          onPress={() => setStep((current) => Math.max(0, current - 1))}
        />
      )}
    </Screen>
  );
}
