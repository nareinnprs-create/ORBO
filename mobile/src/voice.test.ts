import { expect, test } from "bun:test";
import {
  connectRealtimeSocket,
  type VoiceAudio,
  type VoiceConnection,
  type VoiceEvent,
  VoiceSession,
  validateVoiceEndpoint,
} from "./voice";

const SERVER = "https://orbo.test";
const CALL_RESPONSE = {
  transport: "websocket",
  url: "wss://api.x.ai/v1/realtime?model=grok-voice",
  clientSecret: "secret-1",
  session: { voice: "aria", turn_detection: { type: "server_vad" } },
};

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  emit(event: VoiceEvent) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  disconnect() {
    this.readyState = 3;
    this.onclose?.();
  }
}

function fakeAudio() {
  const audio = {
    frames: [] as string[],
    played: [] as string[],
    muted: false,
    closed: false,
    stopped: 0,
    onFrame: undefined as ((frame: string) => void) | undefined,
    async start(onFrame: (frame: string) => void) {
      audio.onFrame = onFrame;
    },
    play(frame: string) {
      audio.played.push(frame);
    },
    stopPlayback() {
      audio.stopped += 1;
    },
    mute(muted: boolean) {
      audio.muted = muted;
    },
    close() {
      audio.closed = true;
    },
  } satisfies VoiceAudio & Record<string, unknown>;
  return audio;
}

function fakeFetch(response: unknown, status = 200) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(response), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

test("the realtime endpoint must be xAI's realtime socket", () => {
  expect(validateVoiceEndpoint(CALL_RESPONSE.url).origin).toBe(
    "wss://api.x.ai",
  );
  expect(() => validateVoiceEndpoint("wss://evil.example/v1/realtime")).toThrow(
    "Unsupported voice service address.",
  );
  expect(() => validateVoiceEndpoint("wss://api.x.ai/v1/other")).toThrow(
    "Unsupported voice service address.",
  );
});

test("the realtime socket sends the session, forwards PCM frames and plays returned audio", async () => {
  FakeSocket.instances = [];
  const audio = fakeAudio();
  const { fetchImpl, calls } = fakeFetch(CALL_RESPONSE);
  const events: VoiceEvent[] = [];
  const errors: Error[] = [];
  const controller = new AbortController();
  const connected = connectRealtimeSocket({
    channelId: "chan-1",
    signal: controller.signal,
    audio,
    serverUrl: SERVER,
    cookie: "session=abc",
    fetchImpl,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    onEvent: (event) => events.push(event),
    onError: (error) => errors.push(error),
  });
  // The fetch is issued with the voice header and cookie.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls[0]?.url).toBe(`${SERVER}/api/voice/calls`);
  expect(calls[0]?.init?.headers).toMatchObject({
    "x-orbo-voice": "1",
    Cookie: "session=abc",
  });
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    channelId: "chan-1",
  });
  const socket = FakeSocket.instances[0];
  if (!socket) throw new Error("socket not created");
  expect(socket.url).toBe(CALL_RESPONSE.url);
  expect(socket.protocols).toEqual(["xai-client-secret.secret-1"]);
  socket.open();
  expect(JSON.parse(socket.sent[0] ?? "")).toMatchObject({
    type: "session.update",
    session: CALL_RESPONSE.session,
  });
  socket.emit({ type: "session.updated", session: {} });
  const connection = await connected;
  // A microphone frame is forwarded once the session is configured.
  audio.onFrame?.("AAAA");
  expect(JSON.parse(socket.sent.at(-1) ?? "")).toEqual({
    type: "input_audio_buffer.append",
    audio: "AAAA",
  });
  // Returned audio is played; transcripts are normalized and forwarded.
  socket.emit({
    type: "response.audio.delta",
    delta: "BBBB",
    item_id: "item-1",
  });
  expect(audio.played).toEqual(["BBBB"]);
  socket.emit({ type: "response.audio_transcript.delta", delta: "Hi " });
  expect(events.at(-1)).toMatchObject({
    type: "response.output_audio_transcript.delta",
    delta: "Hi ",
  });
  // Mute tells the audio layer and clears the input buffer.
  connection.mute(true);
  expect(audio.muted).toBe(true);
  expect(JSON.parse(socket.sent.at(-1) ?? "")).toEqual({
    type: "input_audio_buffer.clear",
  });
  connection.close();
  expect(audio.closed).toBe(true);
  expect(errors).toHaveLength(0);
});

test("speech start truncates the assistant and drops its late audio", async () => {
  FakeSocket.instances = [];
  const audio = fakeAudio();
  const { fetchImpl } = fakeFetch(CALL_RESPONSE);
  const events: VoiceEvent[] = [];
  const controller = new AbortController();
  const connected = connectRealtimeSocket({
    channelId: "chan-1",
    signal: controller.signal,
    audio,
    serverUrl: SERVER,
    cookie: null,
    fetchImpl,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    onEvent: (event) => events.push(event),
    onError: () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const socket = FakeSocket.instances[0];
  if (!socket) throw new Error("socket not created");
  socket.open();
  socket.emit({ type: "session.updated" });
  await connected;
  socket.emit({ type: "response.created", response: { id: "resp-1" } });
  socket.emit({
    type: "response.output_audio.delta",
    delta: "AAAA",
    item_id: "item-1",
  });
  socket.emit({ type: "input_audio_buffer.speech_started" });
  expect(audio.stopped).toBeGreaterThan(0);
  expect(events).toContainEqual({ type: "output_audio_buffer.cleared" });
  // Late audio from the interrupted response is dropped.
  socket.emit({
    type: "response.output_audio.delta",
    delta: "CCCC",
    item_id: "item-1",
    response_id: "resp-1",
  });
  expect(audio.played).toEqual(["AAAA"]);
});

test("a webrtc deployment is reported as unsupported on mobile, not silently broken", async () => {
  const audio = fakeAudio();
  const { fetchImpl } = fakeFetch({ transport: "webrtc" });
  await expect(
    connectRealtimeSocket({
      channelId: "chan-1",
      signal: new AbortController().signal,
      audio,
      serverUrl: SERVER,
      cookie: null,
      fetchImpl,
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      onEvent: () => {},
      onError: () => {},
    }),
  ).rejects.toThrow("WebRTC voice");
  expect(audio.closed).toBe(true);
});

test("the server's refusal sentence is surfaced", async () => {
  const audio = fakeAudio();
  const { fetchImpl } = fakeFetch(
    { error: "Live voice is not configured." },
    503,
  );
  await expect(
    connectRealtimeSocket({
      channelId: "chan-1",
      signal: new AbortController().signal,
      audio,
      serverUrl: SERVER,
      cookie: null,
      fetchImpl,
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      onEvent: () => {},
      onError: () => {},
    }),
  ).rejects.toThrow("Live voice is not configured.");
});

test("the session connects, seeds the prior context, and ends with the transcript archived", async () => {
  const sent: VoiceEvent[] = [];
  let onEvent: ((event: VoiceEvent) => void) | undefined;
  const ended: {
    channelId: string;
    transcript: { role: string; text: string }[];
  }[] = [];
  let closeCalled = 0;
  const session = new VoiceSession({
    channelId: "chan-1",
    connect: async (options) => {
      onEvent = options.onEvent;
      return {
        send: (event) => sent.push(event),
        mute: () => {},
        close: () => {
          closeCalled += 1;
        },
      };
    },
    askAgent: async (request) => `Answer to ${request}`,
    context: () => "Previous context",
    onEnd: (call) => ended.push(call),
  });
  const phases: string[] = [];
  session.subscribe(() => phases.push(session.getSnapshot().phase));
  await session.start();
  expect(phases.at(-2)).toBe("connecting");
  expect(phases.at(-1)).toBe("connected");
  // The previous chat context is seeded as a quoted, non-executable message.
  expect(sent[0]).toMatchObject({
    type: "conversation.item.create",
    item: { id: "orbo-voice-context", role: "user" },
  });
  onEvent?.({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "user-1",
    transcript: "Hello there",
  });
  onEvent?.({
    type: "response.output_audio_transcript.delta",
    item_id: "assistant-1",
    delta: "Hi!",
  });
  onEvent?.({
    type: "response.output_audio_transcript.done",
    item_id: "assistant-1",
    transcript: "Hi!",
  });
  session.end();
  expect(closeCalled).toBe(1);
  expect(ended).toHaveLength(1);
  expect(ended[0]?.channelId).toBe("chan-1");
  expect(ended[0]?.transcript).toEqual([
    { id: "user-1", role: "user", text: "Hello there" },
    { id: "assistant-1", role: "assistant", text: "Hi!" },
  ]);
  // A second end is a no-op.
  session.end();
  expect(ended).toHaveLength(1);
});

test("a connect deadline of 30 seconds fails with a readable sentence", async () => {
  const realSetTimeout = globalThis.setTimeout;
  let captured: (() => void) | undefined;
  // Intercept only the connect deadline (a 30 000 ms timeout) so the test does not wait.
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === 30_000) {
      captured = fn;
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, ms);
  }) as typeof setTimeout;
  try {
    const session = new VoiceSession({
      channelId: "chan-1",
      connect: () => new Promise<VoiceConnection>(() => {}),
      askAgent: async () => "",
      context: () => "",
    });
    void session.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.getSnapshot().phase).toBe("connecting");
    captured?.();
    expect(session.getSnapshot()).toMatchObject({
      phase: "error",
      error: expect.stringContaining("took too long to connect"),
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("session events drive listening, speaking, transcripts and ask_agent", async () => {
  const sent: VoiceEvent[] = [];
  let onEvent: ((event: VoiceEvent) => void) | undefined;
  let onError: ((error: Error) => void) | undefined;
  const asked: string[] = [];
  const session = new VoiceSession({
    channelId: "chan-1",
    connect: async (options) => {
      onEvent = options.onEvent;
      onError = options.onError;
      return {
        send: (event) => sent.push(event),
        mute: () => {},
        close: () => {},
      };
    },
    askAgent: async (request) => {
      asked.push(request);
      return "The answer";
    },
    context: () => "",
  });
  await session.start();
  expect(session.getSnapshot().phase).toBe("connected");
  onEvent?.({ type: "input_audio_buffer.speech_started" });
  expect(session.getSnapshot()).toMatchObject({
    listening: true,
    speaking: false,
  });
  onEvent?.({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "What is the weather?",
  });
  expect(session.getSnapshot().transcript).toBe("What is the weather?");
  onEvent?.({ type: "input_audio_buffer.speech_stopped" });
  expect(session.getSnapshot().listening).toBe(false);
  onEvent?.({ type: "response.created", response: { id: "resp-1" } });
  onEvent?.({ type: "output_audio_buffer.started" });
  expect(session.getSnapshot().speaking).toBe(true);
  onEvent?.({
    type: "response.output_audio_transcript.delta",
    delta: "It is ",
  });
  onEvent?.({
    type: "response.output_audio_transcript.delta",
    delta: "sunny.",
  });
  expect(session.getSnapshot().reply).toBe("It is sunny.");
  onEvent?.({ type: "output_audio_buffer.stopped" });
  expect(session.getSnapshot().speaking).toBe(false);
  // An ask_agent function call delegates to the injected agent and replies with its output.
  onEvent?.({
    type: "response.function_call_arguments.done",
    call_id: "call-1",
    name: "ask_agent",
    arguments: JSON.stringify({ request: "Check the forecast" }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(asked).toEqual(["Check the forecast"]);
  expect(session.getSnapshot().working).toBe(false);
  expect(
    sent.some(
      (event) =>
        event.type === "conversation.item.create" &&
        (event.item as { type?: string })?.type === "function_call_output",
    ),
  ).toBe(true);
  // A pending tool result waits for the active response to finish, then requests a reply.
  onEvent?.({ type: "response.done", response: { status: "completed" } });
  expect(sent.some((event) => event.type === "response.create")).toBe(true);
  // A provider error ends the call with a readable sentence.
  onEvent?.({ type: "error", error: { code: "internal" } });
  expect(session.getSnapshot()).toMatchObject({
    phase: "error",
    error: expect.stringContaining("voice service reported an error"),
  });
  onError?.(new Error("ignored after failure"));
  expect(session.getSnapshot().phase).toBe("error");
});

test("mute toggles the connection and a failed connect surfaces a readable error", async () => {
  let muted = false;
  const session = new VoiceSession({
    channelId: "chan-1",
    connect: async () => ({
      send: () => {},
      mute: (next) => {
        muted = next;
      },
      close: () => {},
    }),
    askAgent: async () => "",
    context: () => "",
  });
  await session.start();
  session.mute();
  expect(muted).toBe(true);
  expect(session.getSnapshot().muted).toBe(true);
  session.mute();
  expect(muted).toBe(false);

  const failing = new VoiceSession({
    channelId: "chan-1",
    connect: async () => {
      throw new Error("Live voice is not configured.");
    },
    askAgent: async () => "",
    context: () => "",
  });
  await failing.start();
  expect(failing.getSnapshot()).toMatchObject({
    phase: "error",
    error: "Live voice is not configured.",
  });
});
