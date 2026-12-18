import { Redirect } from "expo-router";
import { useCallback, useState } from "react";
import { Button, Switch, Text, View } from "react-native";
import {
  api,
  type Reachability,
  type UpdateKind,
  type UpdateRouting,
  type UpdateTransport,
} from "../../src/api";
import { authClient } from "../../src/auth";
import { registerPush } from "../../src/notifications";
import {
  card,
  heading,
  muted,
  Problem,
  Screen,
  Section,
  useAction,
} from "../../src/ui";
import { useLoad } from "../../src/use-load";

const KIND_LABEL: Record<UpdateKind, { title: string; description: string }> = {
  progress: {
    title: "Progress",
    description: "Replies and results from work you were not watching.",
  },
  decision: {
    title: "Decisions",
    description: "Approvals a Bot needs before it acts.",
  },
  question: {
    title: "Questions",
    description: "Things a Bot asked you and is waiting on.",
  },
};
const TRANSPORTS: { id: UpdateTransport; label: string }[] = [
  { id: "push", label: "Push" },
  { id: "slack", label: "Slack" },
  { id: "teams", label: "Microsoft Teams" },
  { id: "sms", label: "SMS" },
];

/** Where your Bots' updates reach you, which phones receive push, and recent deliveries. */
export default function NotificationsSettingsScreen() {
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [pushError, setPushError] = useState("");
  const loadReach = useCallback(() => api<Reachability>("/api/delivery"), []);
  const reach = useLoad(loadReach, Boolean(session));
  const loadRouting = useCallback(
    () => api<{ routing: UpdateRouting }>("/api/bots/routing"),
    [],
  );
  const routing = useLoad(loadRouting, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const configured = (transport: UpdateTransport) =>
    reach.data ? reach.data.available[transport] : true;

  async function save(kind: UpdateKind, transports: UpdateTransport[] | "all") {
    await action.run(kind, async () => {
      await api(`/api/bots/routing/${kind}`, {
        method: "PUT",
        body: { transports },
      });
      await routing.refresh();
    });
  }
  async function removeDevice(id: string) {
    await action.run(id, async () => {
      await api(`/api/delivery/devices/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      await reach.refresh();
    });
  }
  async function enablePush() {
    setPushError("");
    await action.run("push", async () => {
      try {
        await registerPush();
      } catch (failure) {
        setPushError(
          failure instanceof Error
            ? failure.message
            : "Could not enable notifications.",
        );
      }
      await reach.refresh();
    });
  }

  return (
    <Screen
      refreshing={reach.pending || routing.pending}
      onRefresh={() => {
        void reach.refresh();
        void routing.refresh();
      }}
    >
      <Text style={heading}>Notifications</Text>
      <Text style={muted}>
        Where updates from all your Bots reach you when you are not looking. How
        much each Bot sends is on its own page.
      </Text>
      <Problem
        message={action.error || pushError || reach.error || routing.error}
      />
      <Section title="Where updates go">
        <Text style={muted}>
          Where each kind of update goes when you are not looking.
        </Text>
        {(Object.keys(KIND_LABEL) as UpdateKind[]).map((kind) => {
          const current = routing.data?.routing[kind];
          const allowed = (transport: UpdateTransport) =>
            current === "all" ||
            (Array.isArray(current) && current.includes(transport));
          return (
            <View key={kind} style={card}>
              <Text style={{ fontWeight: "600" }}>
                {KIND_LABEL[kind].title}
              </Text>
              <Text style={muted}>{KIND_LABEL[kind].description}</Text>
              {TRANSPORTS.map((transport) => {
                const on = configured(transport.id) && allowed(transport.id);
                return (
                  <View
                    key={transport.id}
                    style={{
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <Text style={{ flex: 1 }}>
                      {transport.label}
                      {configured(transport.id) ? "" : " · Not set up"}
                    </Text>
                    <Switch
                      accessibilityLabel={`${KIND_LABEL[kind].title} by ${transport.label}`}
                      value={on}
                      disabled={
                        Boolean(action.busy) || !configured(transport.id)
                      }
                      onValueChange={(checked) => {
                        const next = TRANSPORTS.map((t) => t.id).filter((id) =>
                          id === transport.id ? checked : allowed(id),
                        );
                        void save(
                          kind,
                          next.length === TRANSPORTS.length ? "all" : next,
                        );
                      }}
                    />
                  </View>
                );
              })}
            </View>
          );
        })}
      </Section>
      <Section title="Your devices">
        <Text style={muted}>
          Sign in to the ORBO app on your phone and turn on notifications to add
          it here.
        </Text>
        <Button
          title={
            action.busy === "push"
              ? "Enabling…"
              : "Enable notifications on this phone"
          }
          disabled={Boolean(action.busy)}
          onPress={() => void enablePush()}
        />
        {reach.data?.devices.length === 0 && (
          <Text style={muted}>No devices yet.</Text>
        )}
        {reach.data?.devices.map((device) => (
          <View
            key={device.id}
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
              {device.platform === "ios" ? "iOS" : "Android"}
            </Text>
            <Button
              title="Remove"
              disabled={Boolean(action.busy)}
              onPress={() => void removeDevice(device.id)}
            />
          </View>
        ))}
      </Section>
      <Section title="Recent deliveries">
        {reach.data?.deliveries.length === 0 && (
          <Text style={muted}>No deliveries yet.</Text>
        )}
        {reach.data?.deliveries.map((delivery) => (
          <View key={delivery.id} style={card}>
            <Text style={{ fontWeight: "600" }}>
              {delivery.transport} · {delivery.kind}
            </Text>
            <Text style={muted}>
              {delivery.state} · {new Date(delivery.createdAt).toLocaleString()}
            </Text>
            {delivery.error ? (
              <Text style={{ color: "#b42318" }}>{delivery.error}</Text>
            ) : null}
          </View>
        ))}
      </Section>
    </Screen>
  );
}
