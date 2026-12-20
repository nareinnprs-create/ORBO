/**
 * G32 - speak replies: the client half of TTS.
 *
 * `speakReply` asks `/api/tts/speech` for the audio of one reply and plays it through an
 * `Audio` element (the browser's own decoder — no dependency). The response is `{ id, mimeType,
 * url }`; `url` is a same-origin `/api/tts/speech/:id` the element plays directly, with the
 * session cookie the browser already sends. One module-level element at a time: starting a new
 * reply stops the previous one, and `stopSpeaking` silences the current one (leaving a chat or
 * starting a call).
 */
import { client } from "@/lib/client";

let current: HTMLAudioElement | null = null;

export function stopSpeaking(): void {
  if (!current) return;
  current.pause();
  current.src = "";
  current = null;
}

export type SpeakResult = { url: string; mimeType: string };

export async function speakReply(
  text: string,
  signal?: AbortSignal,
): Promise<SpeakResult> {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("There is nothing to speak.");
  stopSpeaking();
  const answer = (await client("/api/tts/speech", {
    method: "POST",
    headers: { "x-orbo-tts": "1" },
    body: { text: trimmed },
    fallback: "Could not speak that reply.",
    ...(signal ? { signal } : {}),
  })) as { url?: unknown; mimeType?: unknown };
  if (
    typeof answer.url !== "string" ||
    !answer.url.startsWith("/api/tts/speech/")
  ) {
    throw new Error("The speech service returned no audio.");
  }
  const audio = new Audio(answer.url);
  current = audio;
  audio.addEventListener(
    "ended",
    () => {
      if (current === audio) current = null;
    },
    { once: true },
  );
  await audio.play().catch(() => {
    // Autoplay can be blocked before a user gesture; the URL is still returned so a caller can
    // offer a play control rather than treating a blocked autoplay as a failure.
  });
  return {
    url: answer.url,
    mimeType:
      typeof answer.mimeType === "string" ? answer.mimeType : "audio/mpeg",
  };
}
