/**
 * G34 - dictation on mobile, the F3 parity row: record -> transcribe, against the same
 * `POST /api/audio/transcriptions` route the web composer uses.
 *
 * WHAT MOBILE HAS AND THE WEB DOES NOT. React Native has no `MediaRecorder`, so the recording is
 * the platform's own: `expo-audio`'s `AudioModule`/`useAudioRecorder` on a development build. The
 * app carries no `expo-audio` dependency yet (a native module cannot run in Expo Go), so this
 * module is a seam:
 *
 *   - `dictationSupported()` is true only when the recorder module can be loaded at runtime;
 *     the screen hides the microphone button when it is false rather than failing on tap.
 *   - `transcribeRecording` (the network half) is plain `fetch` and works on every build; it
 *     sends the recording as `multipart/form-data` with the `x-orbo-dictation: 1` header and the
 *     session cookie, exactly as `app/src/lib/dictation/recording.ts` does.
 *   - `createNativeRecorder` lazy-requires `expo-audio`; absent the package it throws a clear
 *     sentence the screen shows instead of crashing the bundle.
 *
 * The pure session state machine (`DictationSession`-shaped) lives in `mobile/src/dictation.ts`
 * too, driven by tests without a native module: phases idle -> requesting -> recording ->
 * transcribing -> idle/error, with the same 120 s cap and 10 MiB ceiling as the web
 * (`shared/dictation.ts`).
 */
import {
  MAX_DICTATION_BYTES,
  MAX_DICTATION_SECONDS,
} from "../../shared/dictation";

export type DictationPhase =
  | "idle"
  | "requesting"
  | "recording"
  | "transcribing"
  | "error";

export type DictationState = {
  phase: DictationPhase;
  seconds: number;
  error?: string;
  canRetry: boolean;
};

export type DictationIntent = "draft" | "send";

export type NativeRecording = {
  finish(): Promise<{ uri: string; mimeType: string; sizeBytes: number }>;
  cancel(): void;
};

export type NativeRecorder = (
  onError: (error: Error) => void,
) => Promise<NativeRecording>;

const idle: DictationState = { phase: "idle", seconds: 0, canRetry: false };

/**
 * True when a native recorder module is present. `require` is evaluated lazily so Expo Go (no
 * native module) bundles and boots; the microphone button is simply absent there.
 */
export function dictationSupported(): boolean {
  try {
    // biome-ignore lint/suspicious/noExplicitAny: optional native module resolved at runtime
    const resolved = (globalThis as any).require?.("expo-audio");
    return Boolean(resolved?.AudioModule || resolved?.useAudioRecorder);
  } catch {
    return false;
  }
}

/** The multipart upload the dictation route accepts, mirroring the web client's body. */
export async function transcribeRecording(input: {
  uri: string;
  mimeType: string;
  sizeBytes: number;
  serverUrl: string;
  cookie: string | null;
  signal?: AbortSignal;
}): Promise<string> {
  if (!input.sizeBytes || input.sizeBytes > MAX_DICTATION_BYTES) {
    throw new Error(
      "The recording is empty or too large. Please record again.",
    );
  }
  const extension = input.mimeType.includes("mp4")
    ? "mp4"
    : input.mimeType.includes("wav")
      ? "wav"
      : "webm";
  const body = new FormData();
  // React Native's FormData takes `{ uri, name, type }` for a local file; the web's `File` is not
  // constructible from a URI. The cast keeps the web FormData type happy in one shared file.
  body.append("file", {
    uri: input.uri,
    name: `recording.${extension}`,
    type: input.mimeType,
  } as unknown as Blob);
  const response = await fetch(`${input.serverUrl}/api/audio/transcriptions`, {
    method: "POST",
    headers: {
      ...(input.cookie ? { Cookie: input.cookie } : {}),
      "x-orbo-dictation": "1",
    },
    body,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      result &&
        typeof result === "object" &&
        "error" in result &&
        typeof result.error === "string"
        ? result.error
        : "Transcription failed. Please retry.",
    );
  }
  if (
    !result ||
    typeof result !== "object" ||
    !("text" in result) ||
    typeof result.text !== "string" ||
    !result.text.trim()
  ) {
    throw new Error("No speech was detected. Try recording again.");
  }
  return result.text.trim();
}

export type DictationDeps = {
  record: NativeRecorder;
  transcribe: (
    audio: { uri: string; mimeType: string; sizeBytes: number },
    signal: AbortSignal,
  ) => Promise<string>;
  onTranscript: (text: string, intent: DictationIntent) => void;
  now?: () => number;
};

/**
 * The same single-recording state machine as the web (`app/src/lib/dictation/session.ts`), kept
 * independent of React so it is tested without a native module: results arriving after cancel are
 * dropped by generation, the 120 s cap finishes the recording, and a failed transcription can be
 * retried without recording again.
 */
export class DictationSession {
  private state: DictationState = idle;
  private generation = 0;
  private recording?: NativeRecording;
  private audio?: { uri: string; mimeType: string; sizeBytes: number };
  private abort?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  private intent: DictationIntent = "draft";

  constructor(private readonly deps: DictationDeps) {}

  private listeners = new Set<() => void>();

  getSnapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private update(state: DictationState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
  private clearTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  cancel = () => {
    this.generation++;
    this.clearTimer();
    this.recording?.cancel();
    this.recording = undefined;
    this.abort?.abort();
    this.audio = undefined;
    this.intent = "draft";
    this.update(idle);
  };

  start = async () => {
    this.cancel();
    const generation = this.generation;
    this.update({ ...idle, phase: "requesting" });
    try {
      const recording = await this.deps.record((error) => {
        if (generation !== this.generation) return;
        this.cancel();
        this.update({ ...idle, phase: "error", error: error.message });
      });
      if (generation !== this.generation) {
        recording.cancel();
        return;
      }
      this.recording = recording;
      this.update({ ...idle, phase: "recording" });
      const now = this.deps.now ?? (() => Date.now());
      const started = now();
      this.timer = setInterval(() => {
        const seconds = Math.floor((now() - started) / 1000);
        if (seconds !== this.state.seconds)
          this.update({ ...this.state, seconds });
        if (seconds >= MAX_DICTATION_SECONDS) void this.finish();
      }, 250);
    } catch (error) {
      if (generation !== this.generation) return;
      this.update({
        ...idle,
        phase: "error",
        error:
          error instanceof Error && error.name === "NotAllowedError"
            ? "Microphone access was denied. Allow it in your device settings and try again."
            : "Could not start recording. Check your microphone and try again.",
      });
    }
  };

  finish = async (intent: DictationIntent = "draft") => {
    if (this.state.phase !== "recording" || !this.recording) return;
    this.clearTimer();
    this.intent = intent;
    const generation = this.generation;
    this.update({ ...this.state, phase: "transcribing" });
    try {
      const audio = await this.recording.finish();
      if (generation !== this.generation) return;
      this.recording = undefined;
      this.audio = audio;
      await this.transcribe(generation);
    } catch {
      if (generation !== this.generation) return;
      this.recording?.cancel();
      this.recording = undefined;
      this.update({
        ...idle,
        phase: "error",
        error: "Could not finish recording. Please record again.",
      });
    }
  };

  retry = async () => {
    if (this.state.phase !== "error" || !this.audio) return;
    await this.transcribe(this.generation);
  };

  private async transcribe(generation: number) {
    if (!this.audio) return;
    this.abort = new AbortController();
    this.update({
      ...this.state,
      phase: "transcribing",
      error: undefined,
      canRetry: false,
    });
    try {
      const transcript = await this.deps.transcribe(
        this.audio,
        this.abort.signal,
      );
      if (generation !== this.generation) return;
      this.audio = undefined;
      const intent = this.intent;
      this.update(idle);
      this.deps.onTranscript(transcript, intent);
    } catch (error) {
      if (generation !== this.generation) return;
      this.update({
        ...this.state,
        phase: "error",
        canRetry: true,
        error:
          error instanceof Error
            ? error.message
            : "Transcription failed. Please retry.",
      });
    }
  }
}
