import { Redirect } from "expo-router";
import { useCallback, useState } from "react";
import {
  Alert,
  Button,
  Pressable,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  type ApprovalRule,
  type ApprovalSettings,
  api,
  BEHAVIOUR_LABELS,
  type HostCommandPolicy,
  type RuleBehaviour,
} from "../../src/api";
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

const BEHAVIOURS = Object.keys(BEHAVIOUR_LABELS) as RuleBehaviour[];
const HOST_LABELS: Record<HostCommandPolicy, string> = {
  ask: "Ask before running commands",
  allow: "Allow commands on my computer",
  never: "Never run commands",
};
const HOSTS = Object.keys(HOST_LABELS) as HostCommandPolicy[];
const describe = (rule: ApprovalRule) =>
  [
    rule.botId === "*" ? "Every Bot" : rule.botId,
    rule.toolRef === "*" ? "Any tool" : rule.toolRef,
    rule.effect === "*" ? null : rule.effect,
    rule.scope === "*" ? null : rule.scope,
  ]
    .filter(Boolean)
    .join(" · ");

/** Whether your Bots ask before they change things, and rules that apply to all of them. */
export default function ApprovalsSettingsScreen() {
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [toolRef, setToolRef] = useState("");
  const [behaviour, setBehaviour] = useState<RuleBehaviour>("ask");
  const load = useCallback(() => api<ApprovalSettings>("/api/approvals"), []);
  const settings = useLoad(load, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const data = settings.data;
  const preferences = data?.preferences;
  const team = data?.team;
  const rulesOff = team?.customRulesEnabled === false;
  const enforced = team?.enforceAutoReview ?? false;
  const everyBot = (data?.rules ?? []).filter((rule) => rule.botId === "*");
  const teamRules = data?.teamRules ?? [];
  const hostCommands = data?.hostCommands ?? preferences?.hostCommands;
  const hostCap = team?.hostCommandsCap;

  const setPreference = (body: Record<string, unknown>) =>
    action.run("preferences", async () => {
      await api("/api/approvals/preferences", { method: "PATCH", body });
      await settings.refresh();
    });
  const changeRule = (rule: ApprovalRule, next: RuleBehaviour) =>
    action.run(rule.id, async () => {
      await api(`/api/approvals/rules/${encodeURIComponent(rule.id)}`, {
        method: "PATCH",
        body: { behaviour: next },
      });
      await settings.refresh();
    });
  const removeRule = (rule: ApprovalRule) =>
    action.run(rule.id, async () => {
      await api(`/api/approvals/rules/${encodeURIComponent(rule.id)}`, {
        method: "DELETE",
      });
      await settings.refresh();
    });

  return (
    <Screen
      refreshing={settings.pending}
      onRefresh={() => void settings.refresh()}
    >
      <Text style={heading}>Approvals</Text>
      <Text style={muted}>
        Whether your Bots ask before they change things, and rules that apply to
        all of them.
      </Text>
      <Problem message={action.error || settings.error} />
      {preferences ? (
        <View style={card}>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <Text style={{ flex: 1 }}>Ask before acting on my behalf</Text>
            <Switch
              accessibilityLabel="Ask before acting on my behalf"
              value={preferences.enabled}
              disabled={Boolean(action.busy)}
              onValueChange={(enabled) => void setPreference({ enabled })}
            />
          </View>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <Text style={{ flex: 1 }}>
              {enforced ? "Required by your team. " : ""}
              Auto-review low-risk actions
            </Text>
            <Switch
              accessibilityLabel="Auto-review low-risk actions"
              value={enforced || preferences.autoReview}
              disabled={Boolean(action.busy) || enforced}
              onValueChange={(autoReview) => void setPreference({ autoReview })}
            />
          </View>
          {hostCommands ? (
            <View style={{ gap: 6 }}>
              <Text style={muted}>
                Commands on your computer
                {hostCap
                  ? ` (your team limits this to "${HOST_LABELS[hostCap]}")`
                  : ""}
              </Text>
              {HOSTS.map((option) => (
                <Pressable
                  key={option}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: hostCommands === option }}
                  disabled={Boolean(action.busy)}
                  onPress={() => {
                    if (option !== hostCommands)
                      void setPreference({ hostCommands: option });
                  }}
                  style={{
                    borderWidth: hostCommands === option ? 2 : 1,
                    borderColor:
                      hostCommands === option ? colors.link : colors.border,
                    borderRadius: 8,
                    padding: 10,
                  }}
                >
                  <Text>{HOST_LABELS[option]}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {rulesOff ? (
            <Text style={muted}>
              Your team has switched personal rules off, so they are kept but do
              not apply.
            </Text>
          ) : null}
        </View>
      ) : null}
      {teamRules.length > 0 && (
        <Section title="Team rules">
          <Text style={muted}>
            Set by your team and locked. Team settings are an administrator's.
          </Text>
          {teamRules.map((rule) => (
            <View key={rule.id} style={card}>
              <Text style={{ fontWeight: "600" }}>{describe(rule)}</Text>
              <Text style={muted}>
                {BEHAVIOUR_LABELS[rule.behaviour]} · set by your team
              </Text>
            </View>
          ))}
        </Section>
      )}
      <Section title="Rules for every Bot">
        {everyBot.length === 0 && <Text style={muted}>No rules yet.</Text>}
        {everyBot.map((rule) => (
          <View key={rule.id} style={card}>
            <Text style={{ fontWeight: "600" }}>{describe(rule)}</Text>
            {BEHAVIOURS.map((option) => (
              <Pressable
                key={option}
                accessibilityRole="radio"
                accessibilityState={{
                  checked: rule.behaviour === option,
                  disabled: rulesOff || Boolean(action.busy),
                }}
                disabled={rulesOff || Boolean(action.busy)}
                onPress={() => {
                  if (option !== rule.behaviour) void changeRule(rule, option);
                }}
                style={{
                  borderWidth: rule.behaviour === option ? 2 : 1,
                  borderColor:
                    rule.behaviour === option ? colors.link : colors.border,
                  borderRadius: 8,
                  padding: 10,
                }}
              >
                <Text>{BEHAVIOUR_LABELS[option]}</Text>
              </Pressable>
            ))}
            <Button
              title="Remove rule"
              color={colors.error}
              disabled={Boolean(action.busy)}
              onPress={() =>
                Alert.alert("Remove this rule?", describe(rule), [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Remove",
                    style: "destructive",
                    onPress: () => void removeRule(rule),
                  },
                ])
              }
            />
          </View>
        ))}
      </Section>
      {preferences && !rulesOff && (
        <Section title="Add a rule for every Bot">
          <View style={card}>
            <TextInput
              accessibilityLabel="Tool or app"
              placeholder="Tool or app, such as gmail/send_email or *"
              autoCapitalize="none"
              autoCorrect={false}
              value={toolRef}
              onChangeText={setToolRef}
              maxLength={300}
              style={input}
            />
            {BEHAVIOURS.map((option) => (
              <Pressable
                key={option}
                accessibilityRole="radio"
                accessibilityState={{ checked: behaviour === option }}
                onPress={() => setBehaviour(option)}
                style={{
                  borderWidth: behaviour === option ? 2 : 1,
                  borderColor:
                    behaviour === option ? colors.link : colors.border,
                  borderRadius: 8,
                  padding: 10,
                }}
              >
                <Text>{BEHAVIOUR_LABELS[option]}</Text>
              </Pressable>
            ))}
            <Button
              title="Add rule"
              disabled={Boolean(action.busy) || !toolRef.trim()}
              onPress={() => {
                void action.run("add", async () => {
                  await api("/api/approvals/rules", {
                    method: "POST",
                    body: { botId: "*", toolRef: toolRef.trim(), behaviour },
                  });
                  setToolRef("");
                  await settings.refresh();
                });
              }}
            />
          </View>
        </Section>
      )}
    </Screen>
  );
}
