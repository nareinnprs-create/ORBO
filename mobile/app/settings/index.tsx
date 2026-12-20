import { Redirect, router } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Button, Pressable, Text, TextInput, View } from "react-native";
import { api } from "../../src/api";
import { authClient } from "../../src/auth";
import { getLocale, LOCALES, setLocale, t } from "../../src/i18n";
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

const INSTRUCTIONS_LIMIT = 4000;
const EMPHASIS = [
  { value: "thread", label: "Thread title" },
  { value: "agent", label: "Agent name" },
] as const;
type Emphasis = (typeof EMPHASIS)[number]["value"];

/** Personal preferences: message list emphasis, standing instructions, and the other settings. */
export default function SettingsScreen() {
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [locale, setLocaleState] = useState(getLocale());
  const loadPrefs = useCallback(
    () =>
      api<{ preferences: { messageListEmphasis?: Emphasis } }>(
        "/api/settings/preferences",
      ),
    [],
  );
  const prefs = useLoad(loadPrefs, Boolean(session));
  const loadInstructions = useCallback(
    () => api<{ instructions: string }>("/api/settings/instructions"),
    [],
  );
  const stored = useLoad(loadInstructions, Boolean(session));
  useEffect(() => {
    if (stored.data !== undefined && draft === null)
      setDraft(stored.data.instructions);
  }, [stored.data, draft]);
  if (!session && !isPending) return <Redirect href="/" />;
  const emphasis = prefs.data?.preferences.messageListEmphasis ?? "thread";
  const text = draft ?? stored.data?.instructions ?? "";
  const over = text.trim().length > INSTRUCTIONS_LIMIT;
  const unchanged =
    stored.data !== undefined && text === stored.data.instructions;

  async function saveEmphasis(value: Emphasis) {
    await action.run("emphasis", async () => {
      await api("/api/settings/preferences", {
        method: "PATCH",
        body: { messageListEmphasis: value },
      });
      await prefs.refresh();
    });
  }
  async function saveInstructions() {
    setSaved(false);
    await action.run("instructions", async () => {
      const result = await api<{ instructions: string }>(
        "/api/settings/instructions",
        { method: "PUT", body: { instructions: text } },
      );
      setDraft(result.instructions);
      setSaved(true);
      await stored.refresh();
    });
  }

  return (
    <Screen
      refreshing={prefs.pending || stored.pending}
      onRefresh={() => {
        void prefs.refresh();
        void stored.refresh();
      }}
    >
      <Text style={heading}>Preferences</Text>
      <Text style={muted}>
        How ORBO looks and behaves for you. Message list preferences sync with
        your account.
      </Text>
      <Problem message={action.error || prefs.error || stored.error} />
      <Section title="General">
        <Text style={muted}>Message list emphasis</Text>
        <Text style={muted}>
          Choose which name appears larger in the sidebar.
        </Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          {EMPHASIS.map((option) => (
            <Pressable
              key={option.value}
              accessibilityRole="radio"
              accessibilityState={{ checked: emphasis === option.value }}
              disabled={!prefs.data || Boolean(action.busy)}
              onPress={() => {
                if (option.value !== emphasis) void saveEmphasis(option.value);
              }}
              style={{
                flex: 1,
                borderWidth: emphasis === option.value ? 2 : 1,
                borderColor:
                  emphasis === option.value ? colors.link : colors.border,
                borderRadius: 8,
                padding: 10,
              }}
            >
              <Text>{option.label}</Text>
            </Pressable>
          ))}
        </View>
      </Section>
      <Section title="Standing instructions">
        <Text style={muted}>
          Applies to every coworker in every channel. Your role text on a
          coworker says what it does; this says how you want things done, for
          example writing style or how to describe your company.
        </Text>
        <TextInput
          accessibilityLabel="Standing instructions"
          multiline
          placeholder="We are two people, not a team. Write in British English, and never call our product a platform."
          value={text}
          editable={!action.busy && stored.data !== undefined}
          onChangeText={(value) => {
            setDraft(value);
            setSaved(false);
          }}
          style={input}
        />
        <Text style={{ color: over ? colors.error : colors.muted }}>
          {text.trim().length} of {INSTRUCTIONS_LIMIT} characters
        </Text>
        {saved ? <Text style={muted}>Saved</Text> : null}
        <Button
          title={
            action.busy === "instructions" ? "Saving…" : "Save instructions"
          }
          disabled={
            Boolean(action.busy) ||
            over ||
            unchanged ||
            stored.data === undefined
          }
          onPress={() => {
            void saveInstructions();
          }}
        />
      </Section>
      {/* G43/G44: the language picker (English plus the second-locale stub). */}
      <Section title="settings.language">
        <Text style={muted}>{t("settings.language.description")}</Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          {LOCALES.map((entry) => {
            const active = locale === entry.code;
            return (
              <Pressable
                key={entry.code}
                accessibilityRole="radio"
                accessibilityState={{ checked: active }}
                onPress={() => {
                  setLocale(entry.code);
                  setLocaleState(getLocale());
                }}
                style={{
                  flex: 1,
                  borderWidth: active ? 2 : 1,
                  borderColor: active ? colors.link : colors.border,
                  borderRadius: 8,
                  padding: 10,
                }}
              >
                <Text>{entry.label}</Text>
              </Pressable>
            );
          })}
        </View>
      </Section>
      {/* G43 admin decision: administration is web-only by design; say so where a phone user looks. */}
      <Section title="settings.adminWebOnly.title">
        <Text style={muted}>{t("settings.adminWebOnly.body")}</Text>
      </Section>
      <Section title="settings.webOnly.title">
        <Text style={muted}>{t("settings.webOnly.body")}</Text>
      </Section>
      <Section title="settings.feedback.title">
        <Text style={muted}>{t("settings.feedback.body")}</Text>
      </Section>
      <Section title="More settings">
        {[
          { label: "Notifications", href: "/settings/notifications" },
          { label: "Approvals", href: "/settings/approvals" },
          { label: "Memory", href: "/settings/memory" },
          { label: "Connected accounts", href: "/settings/connected-accounts" },
          { label: "Passwords", href: "/settings/passwords" },
        ].map((item) => (
          <Pressable
            key={item.href}
            accessibilityRole="link"
            onPress={() => router.push(item.href as "/settings/memory")}
            style={card}
          >
            <Text style={{ color: colors.link, fontSize: 16 }}>
              {item.label}
            </Text>
          </Pressable>
        ))}
      </Section>
    </Screen>
  );
}
