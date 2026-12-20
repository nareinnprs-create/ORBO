/**
 * G32 - speak replies: text-to-speech through an OpenAI-compatible `/audio/speech` endpoint.
 *
 * Separate from live voice (`./config.ts`) and from dictation: a deployment may configure speech
 * without either. The credential is its own (`ORBO_TTS_API_KEY`) and never borrowed from the
 * realtime voice key, for the same reason dictation has its own: one credential enabling a
 * different surface than the operator opted into is a surprise nobody can audit.
 *
 * The provider seam is an injected `transport`, so tests drive synthesis without a network. The
 * response is bounded (`MAX_TTS_BYTES`) and its content type must be audio, so a misconfigured
 * endpoint cannot turn into an HTML error page stored as "speech".
 *
 * Env:
 *   ORBO_TTS_API_KEY      (required; absent disables speech entirely)
 *   ORBO_TTS_BASE_URL     (default https://api.openai.com/v1)
 *   ORBO_TTS_MODEL        (default gpt-4o-mini-tts)
 *   ORBO_TTS_VOICE        (default alloy)
 *   ORBO_TTS_FORMAT       (default mp3; one of mp3, opus, aac, flac, wav, pcm)
 */
import { z } from "zod";

export const TTS_FORMATS = [
  "mp3",
  "opus",
  "aac",
  "flac",
  "wav",
  "pcm",
] as const;
export type TtsFormat = (typeof TTS_FORMATS)[number];

export const TTS_MIME: Record<TtsFormat, string> = {
  mp3: "audio/mpeg",
  opus: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/pcm",
};

export const DEFAULT_TTS_MODEL = "gpt-4o-mini-tts";
export const DEFAULT_TTS_VOICE = "alloy";
export const DEFAULT_TTS_BASE_URL = "https://api.openai.com/v1";

/** The most text one request may speak. */
export const MAX_TTS_CHARACTERS = 4096;
/** The largest audio answer accepted, in bytes. */
export const MAX_TTS_BYTES = 8 * 1024 * 1024;

export type TtsConfig = {
  apiKey: string;
  baseUrl: string;
  model: string;
  voice: string;
  format: TtsFormat;
};

export function ttsConfigFromEnv(
  environment: Record<string, string | undefined>,
): TtsConfig | undefined {
  const apiKey = environment.ORBO_TTS_API_KEY?.trim();
  if (!apiKey) return undefined;
  const baseUrl = (
    environment.ORBO_TTS_BASE_URL?.trim() || DEFAULT_TTS_BASE_URL
  ).replace(/\/+$/, "");
  const formatRaw = environment.ORBO_TTS_FORMAT?.trim().toLowerCase();
  const format = (TTS_FORMATS as readonly string[]).includes(formatRaw ?? "")
    ? (formatRaw as TtsFormat)
    : "mp3";
  return {
    apiKey,
    baseUrl,
    model: environment.ORBO_TTS_MODEL?.trim() || DEFAULT_TTS_MODEL,
    voice: environment.ORBO_TTS_VOICE?.trim() || DEFAULT_TTS_VOICE,
    format,
  };
}

/** Only fixed, safe sentences: an upstream body may carry provider detail. */
export class TtsError extends Error {
  override name = "TtsError";
}

export type TtsAudio = { bytes: Buffer; mimeType: string };

export type TtsProvider = {
  readonly format: TtsFormat;
  synthesize(text: string, signal: AbortSignal): Promise<TtsAudio>;
};

type Transport = (url: string, init: RequestInit) => Promise<Response>;

export function createTtsProvider(
  config: TtsConfig,
  transport: Transport = fetch,
): TtsProvider {
  return {
    format: config.format,
    async synthesize(text, signal) {
      const trimmed = text.trim();
      if (!trimmed) throw new TtsError("There is no text to speak.");
      if (trimmed.length > MAX_TTS_CHARACTERS) {
        throw new TtsError(
          `That reply is too long to speak (at most ${MAX_TTS_CHARACTERS} characters).`,
        );
      }
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await transport(`${config.baseUrl}/audio/speech`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: config.model,
            voice: config.voice,
            input: trimmed,
            response_format: config.format,
          }),
          signal,
          redirect: "error",
        });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new TtsError(
          "The speech service could not be reached. Please retry.",
        );
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new TtsError(
          response.status === 429
            ? "The speech service is busy. Please retry shortly."
            : "The speech service could not speak that reply.",
        );
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().startsWith("audio/")) {
        await response.body?.cancel().catch(() => undefined);
        throw new TtsError("The speech service returned an invalid response.");
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0) {
        throw new TtsError("The speech service returned no audio.");
      }
      if (bytes.length > MAX_TTS_BYTES) {
        throw new TtsError(
          "The speech audio was larger than this deployment accepts.",
        );
      }
      return { bytes, mimeType: TTS_MIME[config.format] };
    },
  };
}

/** The request body a speak route accepts: text, plus an optional voice override within limits. */
export const speakInputSchema = z
  .object({
    text: z.string().trim().min(1).max(MAX_TTS_CHARACTERS),
  })
  .strict();
