import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Button,
  ScrollView,
  Text,
  View,
} from "react-native";
import { api, type Conversation, type TranscriptMessage } from "../src/api";
import { authClient, serverUrl } from "../src/auth";
import { card, colors } from "../src/ui";
import { useLoad } from "../src/use-load";
import {
  connectMobileVoice,
  VoiceSession,
  type VoiceState,
  voiceSupported,
} from "../src/voice";

/**
 * G44 (F4) - live voice call on mobile.
 *
 * The same realtime conversation the web's voice widget offers, against the deployment's existing
 * voice routes (`GET /api/voice/config`, `POST /api/voice/calls`). The session state machine and
 * the realtime WebSocket transport live in `src/voice.ts`; this screen is the UI around them.
 *
 * The microphone button only appears when a native audio module can be loaded
 * (`voiceSupported()`), so Expo Go shows a clear sentence instead of failing on tap. The call is
 * audio-only: there is no waveform or live-caption view in this build.
 */
export default function VoiceScreen() {
  const { channelId } = useLocalSearchParams<{ channelId?: string }>();
  const { data: session, isPending } = authClient.useSession();
  const [state, setState] = useState<VoiceState>({
    phase: "idle",
    muted: false,
    listening: false,
    speaking: false,
    working: false,
    seconds: 0,
    transcript: "",
    reply: "",
  });
  const [error, setError] = useState("");
  const supported = voiceSupported();
  const loadChannel = useCallback(
    () =>
      api<{ channel: Conversation }>(
        `/api/channels/${encodeURIComponent(channelId ?? "")}`,
      ),
    [channelId],
  );
  const channel = useLoad(loadChannel, Boolean(session && channelId));
  const loadHistory = useCallback(
    () =>
      api<{ history: TranscriptMessage[] | { messages: TranscriptMessage[] } }>(
        `/api/delivery/conversations/${encodeURIComponent(channelId ?? "")}/history?agentId=${encodeURIComponent(channel.data?.channel.agentIds[0] ?? "")}`,
      ),
    [channelId, channel.data?.channel.agentIds],
  );
  const history = useLoad(loadHistory, Boolean(session && channelId));
  const [voice] = useState(
    () =>
      new VoiceSession({
        channelId: channelId ?? "",
        connect: connectMobileVoice({
          serverUrl,
          cookie: null,
          // The live audio seam: `expo-audio` has no streaming PCM capture in this build, so a
          // real call needs a native audio module beyond Expo Go. `voiceSupported()` gates the
          // button, and this stub is only reached when that gate is open.
          audio: {
            async start() {
              throw new Error(
                "Live audio capture is not available in this build.",
              );
            },
            play() {},
            stopPlayback() {},
            mute() {},
            close() {},
          },
        }),
        askAgent: async (request, signal) => {
          const agentId = channel.data?.channel.agentIds[0];
          if (!agentId) throw new Error("This conversation has no Bot to ask.");
          await api(
            `/api/delivery/conversations/${encodeURIComponent(channelId ?? "")}/messages`,
            {
              method: "POST",
              body: { agentId, text: request },
              signal,
            },
          );
          return "I sent that to your Bot. Its answer will appear in the conversation.";
        },
        context: async () => {
          const messages = Array.isArray(history.data?.history)
            ? history.data.history
            : history.data?.history.messages;
          return (messages ?? [])
            .filter(
              (message) =>
                typeof message.content === "string" && message.content.trim(),
            )
            .slice(-20)
            .map((message) => `${message.role}: ${message.content}`)
            .join("\n");
        },
      }),
  );
  useEffect(() => {
    const unsubscribe = voice.subscribe(() => setState(voice.getSnapshot()));
    return () => {
      unsubscribe();
      voice.end();
    };
  }, [voice]);
  if (!session && !isPending) return <Redirect href="/" />;
  const active = state.phase === "connecting" || state.phase === "connected";
  const duration = `${Math.floor(state.seconds / 60)}:${String(state.seconds % 60).padStart(2, "0")}`;
  const status =
    state.phase === "error"
      ? "Call unavailable"
      : state.phase === "connecting"
        ? "Connecting…"
        : state.speaking
          ? "The Bot is speaking"
          : state.muted
            ? "Your microphone is muted"
            : state.listening
              ? "Listening to you"
              : "Ready when you are";
  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      <Text style={{ fontSize: 22, fontWeight: "600" }}>
        {channel.data?.channel.name ?? "Voice call"}
      </Text>
      {!supported ? (
        <Text style={{ color: colors.muted }}>
          {VOICE_UNSUPPORTED_COPY} Use the web app or a development build with
          audio support.
        </Text>
      ) : (
        <>
          <View style={card}>
            <Text accessibilityRole="header">{status}</Text>
            <Text style={{ fontVariant: ["tabular-nums"] }}>{duration}</Text>
            {state.phase === "connecting" ? <ActivityIndicator /> : null}
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 12 }}>
            {state.transcript ? (
              <View style={card}>
                <Text style={{ fontWeight: "600" }}>You said</Text>
                <Text>{state.transcript}</Text>
              </View>
            ) : null}
            {state.reply ? (
              <View style={card}>
                <Text style={{ fontWeight: "600" }}>The Bot said</Text>
                <Text>{state.reply}</Text>
              </View>
            ) : null}
            {state.phase === "error" && state.error ? (
              <Text accessibilityRole="alert" style={{ color: "#b42318" }}>
                {state.error}
              </Text>
            ) : null}
          </ScrollView>
          {error ? (
            <Text accessibilityRole="alert" style={{ color: "#b42318" }}>
              {error}
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {!active ? (
              <Button
                title={
                  state.phase === "error" ? "Try again" : "Start voice call"
                }
                disabled={!channel.data?.channel.active}
                onPress={() => {
                  setError("");
                  void voice.start();
                }}
              />
            ) : (
              <>
                <Button
                  title={state.muted ? "Unmute" : "Mute"}
                  disabled={state.phase === "connecting"}
                  onPress={() => voice.mute()}
                />
                <Button
                  title="End call"
                  color="#b42318"
                  onPress={() => voice.end()}
                />
              </>
            )}
            <Button
              title="Back to conversation"
              onPress={() => router.back()}
            />
          </View>
          {state.phase === "connected" && state.working ? (
            <Text style={{ color: colors.muted }}>
              The Bot is working on your request…
            </Text>
          ) : null}
        </>
      )}
    </View>
  );
}

/** Exposed for the screen's tests: the sentence shown when a build cannot place calls. */
export const VOICE_UNSUPPORTED_COPY =
  "Live voice calls need the native audio module, which is not available in this build.";
