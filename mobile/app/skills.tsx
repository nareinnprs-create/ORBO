import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { Alert, Button, Pressable, Text, TextInput, View } from "react-native";
import { api, type PluginSkill } from "../src/api";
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
 * Agent skills: a named instruction invoked with `/` that a Bot follows. Yours are yours alone
 * and go on the Bots you own; workspace skills are read-only here.
 */
export default function SkillsScreen() {
  const { edit: editSlug } = useLocalSearchParams<{ edit?: string }>();
  const { data: session, isPending } = authClient.useSession();
  const action = useAction();
  const [editing, setEditing] = useState<string | null>(editSlug ?? null);
  const [form, setForm] = useState({
    slug: "",
    title: "",
    summary: "",
    instructions: "",
  });
  const [creating, setCreating] = useState(false);
  const loadSkills = useCallback(
    () => api<{ skills: PluginSkill[] }>("/api/plugins"),
    [],
  );
  const skills = useLoad(loadSkills, Boolean(session));
  if (!session && !isPending) return <Redirect href="/" />;
  const me = session?.user.id;
  const mine = (skills.data?.skills ?? []).filter(
    (skill) => skill.ownerUserId === me,
  );
  const deployment = (skills.data?.skills ?? []).filter(
    (skill) => skill.ownerUserId === null,
  );

  function openNew() {
    setEditing(null);
    setCreating(true);
    setForm({ slug: "", title: "", summary: "", instructions: "" });
  }
  function openEdit(skill: PluginSkill) {
    setCreating(false);
    setEditing(skill.slug);
    setForm({
      slug: skill.slug,
      title: skill.title,
      summary: skill.summary,
      instructions: skill.instructions,
    });
  }

  async function save() {
    await action.run("save", async () => {
      await api("/api/plugins/skills", {
        method: "POST",
        body: {
          slug: form.slug.trim().toLowerCase(),
          title: form.title.trim(),
          summary: form.summary.trim(),
          instructions: form.instructions.trim(),
        },
      });
      setCreating(false);
      setEditing(null);
      await skills.refresh();
    });
  }

  async function remove(skill: PluginSkill) {
    await action.run(skill.slug, async () => {
      await api(`/api/plugins/skills/${encodeURIComponent(skill.slug)}`, {
        method: "DELETE",
      });
      await skills.refresh();
    });
  }

  const formOpen = creating || editing !== null;

  return (
    <Screen refreshing={skills.pending} onRefresh={() => void skills.refresh()}>
      <Text style={heading}>Agent Skills</Text>
      <Text style={muted}>
        A skill is a named instruction you invoke with / and a Bot follows.
        Yours are yours alone, and go on the Bots you own.
      </Text>
      <Problem message={action.error || skills.error} />
      <Button title="New skill" onPress={openNew} />
      {formOpen && (
        <Section title={creating ? "New skill" : `Edit /${editing}`}>
          <View style={card}>
            <TextInput
              accessibilityLabel="Slug"
              placeholder="Slug, such as weekly-report"
              autoCapitalize="none"
              autoCorrect={false}
              value={form.slug}
              editable={!editing}
              onChangeText={(slug) => setForm({ ...form, slug })}
              style={input}
            />
            <TextInput
              accessibilityLabel="Title"
              placeholder="Title"
              value={form.title}
              onChangeText={(title) => setForm({ ...form, title })}
              style={input}
            />
            <TextInput
              accessibilityLabel="Summary"
              placeholder="Summary"
              value={form.summary}
              onChangeText={(summary) => setForm({ ...form, summary })}
              style={input}
            />
            <TextInput
              accessibilityLabel="Instructions"
              placeholder="What the Bot should do"
              multiline
              value={form.instructions}
              onChangeText={(instructions) =>
                setForm({ ...form, instructions })
              }
              style={input}
            />
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                title={action.busy ? "Saving…" : "Save skill"}
                disabled={
                  Boolean(action.busy) ||
                  !form.slug.trim() ||
                  !form.title.trim() ||
                  !form.instructions.trim()
                }
                onPress={() => {
                  void save();
                }}
              />
              <Button
                title="Cancel"
                onPress={() => {
                  setCreating(false);
                  setEditing(null);
                }}
              />
            </View>
          </View>
        </Section>
      )}
      <Section title="Your skills">
        {mine.length === 0 && (
          <Text style={muted}>You don't have any skills yet.</Text>
        )}
        {mine.map((skill) => (
          <View key={skill.id} style={card}>
            <Text style={{ fontWeight: "600" }}>{skill.title}</Text>
            <Text style={muted}>
              /{skill.slug}
              {skill.summary ? ` · ${skill.summary}` : ""}
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button title="Edit" onPress={() => openEdit(skill)} />
              <Button
                title="Delete"
                color={colors.error}
                onPress={() =>
                  Alert.alert(`Delete /${skill.slug}?`, skill.title, [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: "Delete",
                      style: "destructive",
                      onPress: () => {
                        void remove(skill);
                      },
                    },
                  ])
                }
              />
            </View>
          </View>
        ))}
      </Section>
      {deployment.length > 0 && (
        <Section title="Workspace skills">
          <Text style={muted}>
            Written for everyone by an administrator. Which Bots carry them is
            decided in Admin.
          </Text>
          {deployment.map((skill) => (
            <View key={skill.id} style={card}>
              <Text style={{ fontWeight: "600" }}>{skill.title}</Text>
              <Text style={muted}>
                /{skill.slug}
                {skill.summary ? ` · ${skill.summary}` : ""}
              </Text>
            </View>
          ))}
        </Section>
      )}
      <Pressable
        accessibilityRole="link"
        onPress={() => router.push("/bots")}
        style={card}
      >
        <Text style={{ color: colors.link }}>
          Grant a skill to a Bot from its Plugins screen
        </Text>
      </Pressable>
    </Screen>
  );
}
