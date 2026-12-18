import { Redirect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import {
  api,
  type Bot,
  type CurrentUser,
  type PluginServer,
  type PluginsPage,
} from "../src/api";
import { authClient } from "../src/auth";
import { reaFamilies } from "../src/bot-tabs";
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

const REA_SERVER = "rea";

/** REA evidence and diff previews the Bot's cards show; read from the deployment's catalogue. */
function reaPreview(kind: "bundle" | "diff") {
  return kind === "bundle"
    ? {
        title: "Telegram Android 10.14.2",
        caption: "Decompiled and inspected with REA",
        summary:
          "The app stores its session token in shared_prefs without encryption, and reports its build number from a hardcoded constant.",
        files: [
          {
            name: "classes.dex",
            size: "24.1 MB",
            note: "Main dex, 38k classes",
          },
          { name: "lib/arm64-v8a/libtm.so", size: "3.2 MB" },
        ],
      }
    : {
        title: "app.asar",
        from: "10.14.1",
        to: "10.14.2",
        summary: "Retry limit raised and a backoff added; nothing else moved.",
        diff: [
          "@@ -12,7 +12,9 @@",
          " const CLIENT = new Client({",
          "-  retries: 3,",
          "+  retries: 5,",
          "+  backoffMs: 250,",
          "   timeout: 10_000,",
          " });",
        ].join("\n"),
      };
}

const DIFF_STYLE = (line: string) =>
  line.startsWith("@@")
    ? { color: "#0369a1" }
    : line.startsWith("+")
      ? { color: colors.success }
      : line.startsWith("-")
        ? { color: colors.error }
        : { color: colors.muted };

/** The REA gallery previews: the evidence bundle and version diff a Bot can show. */
function ReaGallery({ name }: { name: string }) {
  if (name === "showEvidenceBundle") {
    const sample = reaPreview("bundle");
    return (
      <View style={card}>
        <Text style={{ fontWeight: "600" }}>{sample.title}</Text>
        <Text style={muted}>{sample.caption}</Text>
        <Text>{sample.summary}</Text>
        {(sample.files ?? []).map((file) => (
          <View
            key={file.name}
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text style={{ flex: 1 }}>{file.name}</Text>
            <Text style={muted}>{file.size}</Text>
          </View>
        ))}
      </View>
    );
  }
  if (name === "showVersionDiff") {
    const sample = reaPreview("diff");
    return (
      <View style={card}>
        <Text style={{ fontWeight: "600" }}>
          {sample.title} · {sample.from} → {sample.to}
        </Text>
        <Text>{sample.summary}</Text>
        {(sample.diff ?? "").split("\n").map((line) => (
          <Text
            key={`line-${line}`}
            style={[
              { fontFamily: "monospace", fontSize: 12 },
              DIFF_STYLE(line),
            ]}
          >
            {line || " "}
          </Text>
        ))}
      </View>
    );
  }
  return null;
}

/** Reverse-engineering tools for this Bot, grouped by family, plus what it may draw. */
export default function BotReaScreen() {
  const { botId = "" } = useLocalSearchParams<{ botId: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [preview, setPreview] = useState<string | null>(null);
  const loadBot = useCallback(
    () => api<{ agent: Bot }>(`/api/agents/${encodeURIComponent(botId)}`),
    [botId],
  );
  const bot = useLoad(loadBot, Boolean(session && botId));
  const loadMe = useCallback(() => api<{ user: CurrentUser }>("/api/me"), []);
  const me = useLoad(loadMe, Boolean(session));
  const loadPage = useCallback(() => api<PluginsPage>("/api/plugins"), []);
  const page = useLoad(loadPage, Boolean(session));
  const loadComponents = useCallback(
    () =>
      api<{ components: { name: string; description: string }[] }>(
        `/api/components/for-agent/${encodeURIComponent(botId)}`,
      ),
    [botId],
  );
  const components = useLoad(loadComponents, Boolean(session && botId));
  if (!session && !isPending) return <Redirect href="/" />;
  const admin = me.data?.user.role === "admin";
  const server: PluginServer | undefined = page.data?.servers.find(
    (row) => row.id === REA_SERVER,
  );
  const tools = server?.tools ?? [];
  const families = reaFamilies(tools);
  const held = new Set(
    (components.data?.components ?? []).map((component) => component.name),
  );

  async function setGrant(toolRef: string, granted: boolean) {
    await action.run(toolRef, async () => {
      if (granted)
        await api("/api/plugins/grants", {
          method: "POST",
          body: { kind: "mcp", ref: toolRef, agentId: botId },
        });
      else
        await api(
          `/api/plugins/grants?kind=mcp&ref=${encodeURIComponent(toolRef)}&agentId=${encodeURIComponent(botId)}`,
          { method: "DELETE" },
        );
      await page.refresh();
    });
  }

  return (
    <Screen
      refreshing={page.pending || bot.pending}
      onRefresh={() => {
        void page.refresh();
        void bot.refresh();
        void components.refresh();
      }}
    >
      <Text style={heading}>Reverse engineering</Text>
      <Text style={muted}>
        {bot.data?.agent.name ?? "This Bot"} · The reverse-engineering tools
        this Bot may be offered, and what they may touch.
      </Text>
      <Problem message={action.error || page.error || bot.error} />
      <Section title="Reverse-engineering tools">
        <Text style={muted}>
          Reads over binaries and installed apps: pseudocode, ASAR/JS analysis,
          version diffs and evidence bundles. Being granted a tool decides
          whether it is offered; every call still goes through this Bot's
          approval rules.
        </Text>
        {page.data && !server && (
          <Text style={muted}>
            The REA server has not been added to this deployment yet. An
            administrator adds it from the Plugins screens.
          </Text>
        )}
        {server && tools.length === 0 && (
          <Text style={muted}>
            The REA server is added but advertises no tools. Check that it is
            running, then refresh it from the Plugins screens.
          </Text>
        )}
        {server && tools.length > 0 && !admin && (
          <Text style={muted}>
            Grants are decided by an administrator, so this list is read-only.
          </Text>
        )}
        {families.map((group) => (
          <View key={group.family} style={{ gap: 8 }}>
            <Text style={{ fontWeight: "600" }}>
              {group.label}
              {group.readSafe ? " · read-safe" : ""}
            </Text>
            {group.tools.map((tool) => {
              const granted = tool.grantedTo.includes(botId);
              return (
                <View
                  key={tool.ref}
                  style={[
                    card,
                    {
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 12,
                    },
                  ]}
                >
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={{ fontWeight: "600" }}>
                      {tool.name.replaceAll("_", " ")}
                    </Text>
                    <Text style={muted}>{tool.description}</Text>
                    <Text style={{ color: colors.warning }}>{tool.effect}</Text>
                  </View>
                  {admin ? (
                    <Switch
                      accessibilityLabel={tool.name}
                      value={granted}
                      disabled={Boolean(action.busy)}
                      onValueChange={(value) => void setGrant(tool.ref, value)}
                    />
                  ) : (
                    <Text style={muted}>
                      {granted ? "Granted" : "Not granted"}
                    </Text>
                  )}
                </View>
              );
            })}
          </View>
        ))}
      </Section>
      <Section title="Evidence gallery">
        <Text style={muted}>
          What this Bot may draw in a conversation. Which cards a Bot holds is
          an administrator's decision.
        </Text>
        {["showEvidenceBundle", "showVersionDiff"].map((name) => (
          <View key={name} style={{ gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setPreview(preview === name ? null : name)}
              style={card}
            >
              <Text style={{ color: colors.link, fontWeight: "600" }}>
                {name === "showEvidenceBundle"
                  ? "Evidence bundle"
                  : "Version diff"}{" "}
                · {held.has(name) ? "granted" : "not granted"}
              </Text>
              <Text style={muted}>
                {preview === name ? "Hide preview" : "Show preview"}
              </Text>
            </Pressable>
            {preview === name ? <ReaGallery name={name} /> : null}
          </View>
        ))}
      </Section>
    </Screen>
  );
}
