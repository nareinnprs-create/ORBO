import * as Crypto from "expo-crypto";
import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Button,
  Pressable,
  RefreshControl,
  ScrollView,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { api, type Conversation, type TranscriptMessage } from "../src/api";
import {
  attachmentsSupported,
  createNativePicker,
  messageBody,
  readClipboard,
  uploadToChannel,
} from "../src/attachments";
import { authClient, serverUrl } from "../src/auth";
import {
  DictationSession,
  type DictationState,
  dictationSupported,
  transcribeRecording,
} from "../src/dictation";
import { card, colors, useAction } from "../src/ui";
import { useLoad } from "../src/use-load";
import { voiceSupported } from "../src/voice";
export default function ConversationScreen() {
  const {
    channelId,
    agentId: requestedAgentId,
    draft,
  } = useLocalSearchParams<{
    channelId: string;
    agentId?: string;
    draft?: string;
  }>();
  const action = useAction();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pinned, setPinned] = useState<boolean | undefined>(undefined);
  const { data: session, isPending } = authClient.useSession();
  const [agentId, setAgentId] = useState("");
  // A Bot profile's "Add routine" arrives with its sentence started for the person to finish.
  const [text, setText] = useState(draft ?? "");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  // G43 (F1/F8): attachments staged on this message and the composer's upload group.
  const [staged, setStaged] = useState<
    { id: string; name: string; url: string }[]
  >([]);
  const [uploadGroup] = useState(() => Crypto.randomUUID());
  const [uploading, setUploading] = useState(false);
  const canAttach = attachmentsSupported();
  /*
   * G34 (F3 dictation): the same record -> transcribe flow as the web composer. `dictation` is the
   * session's snapshot; `canDictate` is the deployment's transcription capability and the native
   * recorder module being present (absent on Expo Go), so the microphone button only appears where
   * tapping it can work.
   */
  const [dictation, setDictation] = useState<DictationState>({
    phase: "idle",
    seconds: 0,
    error: undefined,
    canRetry: false,
  });
  const [dictationSession] = useState(
    () =>
      new DictationSession({
        // The native recorder is resolved lazily; a build without expo-audio never gets here
        // because the button is hidden (`dictationSupported()` is false).
        record: async () => {
          // biome-ignore lint/suspicious/noExplicitAny: optional native module resolved at runtime
          const audio = (globalThis as any).require?.("expo-audio");
          if (!audio?.AudioModule) {
            throw new Error("Dictation is not available in this build.");
          }
          const { AudioModule } = audio;
          const permission =
            await AudioModule.requestRecordingPermissionsAsync();
          if (!permission?.granted) {
            const denied = new Error("Microphone access was denied.");
            denied.name = "NotAllowedError";
            throw denied;
          }
          await AudioModule.setAudioModeAsync({ allowsRecording: true });
          await AudioModule.startRecording();
          return {
            async finish() {
              const result = await AudioModule.stopRecording();
              return {
                uri: result.uri,
                mimeType: result.mimeType ?? "audio/mp4",
                sizeBytes: result.size ?? 0,
              };
            },
            cancel() {
              void AudioModule.stopRecording().catch(() => undefined);
            },
          };
        },
        transcribe: async (audio, signal) => {
          const cookie = await authClient.getCookie();
          return transcribeRecording({
            uri: audio.uri,
            mimeType: audio.mimeType,
            sizeBytes: audio.sizeBytes,
            serverUrl,
            cookie,
            signal,
          });
        },
        onTranscript: (transcript) => {
          setText((current) =>
            current ? `${current} ${transcript}` : transcript,
          );
          setDictation({
            phase: "idle",
            seconds: 0,
            error: undefined,
            canRetry: false,
          });
        },
      }),
  );
  const canDictate = dictationSupported();
  // G44 (F4): live voice calls need the native audio module (false in Expo Go).
  const canCall = voiceSupported();
  useEffect(() => {
    const unsubscribe = dictationSession.subscribe(() => {
      setDictation(dictationSession.getSnapshot());
    });
    return () => {
      unsubscribe();
      dictationSession.cancel();
    };
  }, [dictationSession]);
  const dictating =
    dictation.phase === "requesting" ||
    dictation.phase === "recording" ||
    dictation.phase === "transcribing";
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload for whoever is signed in now, not the previous person
  const loadChannels = useCallback(
    () =>
      api<{ channel: Conversation }>(
        `/api/channels/${encodeURIComponent(channelId ?? "")}`,
      ),
    [channelId, session?.user.id],
  );
  const channels = useLoad(loadChannels, Boolean(session));
  const conversation = channels.data?.channel;
  useEffect(() => {
    if (conversation && !agentId)
      setAgentId(
        requestedAgentId && conversation.agentIds.includes(requestedAgentId)
          ? requestedAgentId
          : (conversation.agentIds[0] ?? ""),
      );
  }, [conversation, agentId, requestedAgentId]);
  const loadHistory = useCallback(
    () =>
      api<{ history: TranscriptMessage[] | { messages: TranscriptMessage[] } }>(
        `/api/delivery/conversations/${encodeURIComponent(channelId ?? "")}/history?agentId=${encodeURIComponent(agentId)}`,
      ),
    [channelId, agentId],
  );
  const history = useLoad(loadHistory, Boolean(session && agentId));
  if (!session && !isPending) return <Redirect href="/" />;
  const messages = Array.isArray(history.data?.history)
    ? history.data.history
    : history.data?.history.messages;
  async function attach() {
    if (uploading || !channelId) return;
    setUploading(true);
    setError("");
    try {
      const picked = await createNativePicker();
      if (!picked) return;
      const uploaded = await uploadToChannel(channelId, uploadGroup, picked);
      setStaged((current) => [
        ...current,
        {
          id: uploaded.id,
          name: uploaded.name,
          url: `/api/attachments/${uploaded.id}`,
        },
      ]);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Could not attach that file.",
      );
    } finally {
      setUploading(false);
    }
  }
  async function paste() {
    try {
      const clip = await readClipboard();
      if (clip) setText((current) => (current ? `${current} ${clip}` : clip));
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Could not read the clipboard.",
      );
    }
  }
  async function send() {
    // G43 (F1): the typed text plus structured attachment references (staged ids), which the
    // delivery route resolves to AttachmentParts for the Bot's turn — no markdown-link shortcut.
    const body = messageBody(
      text,
      staged.map((file) => file.id),
    );
    if ((!body.text && !body.attachmentIds?.length) || !agentId || sending)
      return;
    setSending(true);
    setError("");
    const externalId = Crypto.randomUUID();
    try {
      await api(
        `/api/delivery/conversations/${encodeURIComponent(channelId)}/messages`,
        { method: "POST", body: { agentId, ...body, externalId } },
      );
      setText("");
      setStaged([]);
      await history.refresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Could not send your message.",
      );
    } finally {
      setSending(false);
    }
  }
  async function setChannelPinned(next: boolean) {
    await action.run("pin", async () => {
      await api(`/api/channels/${encodeURIComponent(channelId)}/pin`, {
        method: "PUT",
        body: { pinned: next },
      });
      setPinned(next);
    });
  }
  async function removeChannel() {
    await action.run("delete", async () => {
      await api(`/api/channels/${encodeURIComponent(channelId)}`, {
        method: "DELETE",
      });
      router.replace("/");
    });
  }
  const isGroup = (conversation?.agentIds.length ?? 0) > 1;

  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text style={{ fontSize: 22, fontWeight: "600", flex: 1 }}>
          {conversation?.name ?? "Conversation"}
        </Text>
        <Button
          title={settingsOpen ? "Close" : "Settings"}
          onPress={() => setSettingsOpen((open) => !open)}
        />
      </View>
      {settingsOpen && conversation && (
        <View style={card}>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <Text style={{ flex: 1 }}>Pin this conversation</Text>
            <Switch
              accessibilityLabel="Pin this conversation"
              value={pinned ?? conversation.pinned ?? false}
              disabled={Boolean(action.busy)}
              onValueChange={(next) => {
                void setChannelPinned(next);
              }}
            />
          </View>
          {isGroup ? (
            <Button
              title="Open group and people"
              onPress={() =>
                router.push({
                  pathname: "/group",
                  params: { channelId },
                })
              }
            />
          ) : null}
          {conversation.agentIds[0] ? (
            <Button
              title="Open this Bot"
              onPress={() =>
                router.push({
                  pathname: "/bot",
                  params: { botId: conversation.agentIds[0] },
                })
              }
            />
          ) : null}
          <Button
            title="Delete conversation"
            color="#b42318"
            disabled={Boolean(action.busy)}
            onPress={() =>
              Alert.alert(
                "Delete this conversation?",
                "It is hidden from your list; its history is kept.",
                [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Delete",
                    style: "destructive",
                    onPress: () => {
                      void removeChannel();
                    },
                  },
                ],
              )
            }
          />
        </View>
      )}
      {conversation?.agentIds.length === 1 && !settingsOpen ? (
        <Button
          title="Open this Bot"
          onPress={() =>
            router.push({
              pathname: "/bot",
              params: { botId: conversation.agentIds[0] },
            })
          }
        />
      ) : null}
      {(conversation?.agentIds.length ?? 0) > 1 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {conversation?.agentIds.map((id) => (
            <Button
              key={id}
              title={id === agentId ? `${id} ✓` : id}
              onPress={() => setAgentId(id)}
            />
          ))}
        </View>
      ) : null}
      {(error || action.error || channels.error || history.error) && (
        <Text accessibilityRole="alert" style={{ color: "#b42318" }}>
          {error || action.error || channels.error || history.error}
        </Text>
      )}
      <ScrollView
        style={{ flex: 1 }}
        refreshControl={
          <RefreshControl
            refreshing={history.pending}
            onRefresh={() => {
              void history.refresh();
            }}
          />
        }
        contentContainerStyle={{ gap: 12 }}
      >
        {messages?.map((message) => (
          <View
            key={message.id}
            style={{
              padding: 12,
              backgroundColor: message.role === "user" ? "#eff6ff" : "#f3f4f6",
              borderRadius: 8,
            }}
          >
            <Text style={{ fontWeight: "600" }}>
              {message.role === "user" ? "You" : agentId}
            </Text>
            <Text>
              {typeof message.content === "string"
                ? message.content
                : message.toolCalls?.length
                  ? "The Bot is using a tool."
                  : ""}
            </Text>
          </View>
        ))}
      </ScrollView>
      <TextInput
        accessibilityLabel="Message"
        multiline
        autoFocus={Boolean(draft)}
        value={text}
        onChangeText={setText}
        editable={conversation?.active && !sending}
        placeholder="Message this Bot"
        style={{
          borderWidth: 1,
          borderColor: "#9ca3af",
          borderRadius: 8,
          padding: 12,
          maxHeight: 140,
        }}
      />
      {staged.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {staged.map((file) => (
            <Pressable
              key={file.id}
              accessibilityRole="button"
              accessibilityLabel={`Remove attachment ${file.name}`}
              onPress={() =>
                setStaged((current) =>
                  current.filter((entry) => entry.id !== file.id),
                )
              }
              style={{
                borderWidth: 1,
                borderColor: colors.border,
                borderRadius: 16,
                paddingHorizontal: 10,
                paddingVertical: 4,
              }}
            >
              <Text style={{ fontSize: 12 }}>{file.name} ×</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        {canAttach ? (
          <Button
            title={uploading ? "Uploading." : "Attach"}
            disabled={!conversation?.active || sending || uploading}
            onPress={() => {
              void attach();
            }}
          />
        ) : null}
        <Button
          title="Paste"
          disabled={!conversation?.active || sending}
          onPress={() => {
            void paste();
          }}
        />
        {canCall ? (
          <Button
            title="Call"
            disabled={!conversation?.active || sending}
            onPress={() =>
              router.push({
                pathname: "/voice",
                params: { channelId },
              })
            }
          />
        ) : null}
      </View>
      {canDictate ? (
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          <Button
            title={
              dictation.phase === "recording"
                ? `Stop (${dictation.seconds}s)`
                : dictation.phase === "transcribing"
                  ? "Transcribing…"
                  : dictation.phase === "requesting"
                    ? "Starting…"
                    : dictation.phase === "error" && dictation.canRetry
                      ? "Retry transcription"
                      : "Dictate"
            }
            disabled={!conversation?.active || sending}
            onPress={() => {
              if (dictation.phase === "recording") {
                void dictationSession.finish("draft");
              } else if (dictation.phase === "error" && dictation.canRetry) {
                void dictationSession.retry();
              } else if (!dictating) {
                void dictationSession.start();
              }
            }}
          />
          {dictating ? (
            <Button
              title="Cancel"
              onPress={() => {
                dictationSession.cancel();
              }}
            />
          ) : null}
          {dictation.error ? (
            <Text
              accessibilityRole="alert"
              style={{ color: "#b42318", flex: 1 }}
            >
              {dictation.error}
            </Text>
          ) : null}
        </View>
      ) : null}
      <Button
        title={sending ? "Sending…" : "Send"}
        disabled={
          !conversation?.active ||
          !agentId ||
          (!text.trim() && staged.length === 0) ||
          sending
        }
        onPress={() => {
          void send();
        }}
      />
    </View>
  );
}
