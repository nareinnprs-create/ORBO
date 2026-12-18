import { Redirect, router } from "expo-router";
import { useCallback } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import { api, type Routine, type RoutineSweep } from "../src/api";
import { authClient } from "../src/auth";
import { RUN_COLORS, RUN_LABELS, when } from "../src/routines";
import {
  card,
  colors,
  heading,
  muted,
  Problem,
  Screen,
  useAction,
} from "../src/ui";
import { useLoad } from "../src/use-load";

/** Every routine this person has, across Bots: what stands, and a switch to stop one. */
export default function RoutinesScreen() {
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const load = useCallback(
    () => api<{ routines: Routine[]; sweep?: RoutineSweep }>("/api/routines"),
    [],
  );
  const routines = useLoad(load, Boolean(session));
  const loadBots = useCallback(
    () => api<{ agents: { id: string; name: string }[] }>("/api/agents"),
    [],
  );
  const bots = useLoad(loadBots, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const botName = (id: string) =>
    bots.data?.agents.find((bot) => bot.id === id)?.name ?? id;
  const sweep = routines.data?.sweep;
  const nothingFiring =
    sweep !== undefined &&
    !sweep.working &&
    (routines.data?.routines ?? []).some((routine) => routine.enabled);

  async function setActive(routine: Routine, enabled: boolean) {
    await action.run(routine.id, async () => {
      await api(`/api/routines/${encodeURIComponent(routine.id)}/enabled`, {
        method: "PUT",
        body: { enabled },
      });
      await routines.refresh();
    });
  }

  return (
    <Screen
      refreshing={routines.pending || bots.pending}
      onRefresh={() => {
        void routines.refresh();
        void bots.refresh();
      }}
    >
      <Text style={heading}>Routines</Text>
      <Text style={muted}>
        What a Bot does on a schedule, without being asked each time. Made and
        changed by talking to a Bot — this page only shows what is standing, and
        lets you stop one.
      </Text>
      <Problem message={action.error || routines.error || bots.error} />
      {nothingFiring ? (
        <Text style={{ color: colors.warning }}>
          Nothing is running these.{" "}
          {sweep?.lastSweptAt
            ? `The routines worker last checked ${when(sweep.lastSweptAt)}. Until it is running again, none of these will fire.`
            : "No routines worker has ever checked in, so none of these will fire."}
        </Text>
      ) : null}
      {routines.data?.routines.length === 0 && (
        <Text style={muted}>
          No routines yet. Ask a Bot in a conversation to set one up.
        </Text>
      )}
      {routines.data?.routines.map((routine) => (
        <View key={routine.id} style={card}>
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={`Routine: ${routine.instruction}`}
            onPress={() =>
              router.push({
                pathname: "/routine",
                params: { routineId: routine.id },
              })
            }
            style={{ gap: 4 }}
          >
            <Text numberOfLines={2} style={{ fontWeight: "600" }}>
              {routine.instruction}
            </Text>
            <Text style={muted}>
              {botName(routine.agentId)} · {routine.schedule} ·{" "}
              {routine.timezone}
            </Text>
            <Text style={muted}>
              {routine.enabled
                ? `Next run ${when(routine.nextRunAt)}`
                : "Paused"}
            </Text>
            {routine.lastRun?.status ? (
              <Text style={{ color: RUN_COLORS[routine.lastRun.status] }}>
                Last run: {RUN_LABELS[routine.lastRun.status]}
              </Text>
            ) : null}
          </Pressable>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <Text style={muted}>{routine.enabled ? "Active" : "Stopped"}</Text>
            <Switch
              accessibilityLabel="Active"
              value={routine.enabled}
              disabled={Boolean(action.busy)}
              onValueChange={(enabled) => {
                void setActive(routine, enabled);
              }}
            />
          </View>
        </View>
      ))}
    </Screen>
  );
}
