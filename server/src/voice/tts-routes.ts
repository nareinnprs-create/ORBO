/**
 * G32 routes: speak replies (TTS) under `/api/tts`.
 *
 * `GET /config` says whether speech is configured and in what format; `POST /speech` synthesizes
 * one reply and answers `{ id, mimeType, url }` with the audio stored in `speech_audio` (so the
 * same reply can be replayed without paying for synthesis twice); `GET /speech/:id` serves the
 * bytes back to the person who asked for them. Absent configuration answers 503, never a fake
 * success — the app hides the Speak button when `/api/capabilities` says `tts` is off.
 */
import { and, eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { speechAudio } from "../db/schema/parity";
import {
  MAX_TTS_CHARACTERS,
  speakInputSchema,
  TTS_MIME,
  type TtsProvider,
} from "./tts";

const SPEAK_TIMEOUT_MS = 30_000;
const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TtsRoutesOptions = {
  provider: TtsProvider | undefined;
  database?: Database;
  now?: () => Date;
};

export function createTtsRoutes(
  options: TtsRoutesOptions,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  const now = options.now ?? (() => new Date());
  routes.use("*", requireUser);

  routes.get("/config", (context) => {
    context.header("Cache-Control", "no-store");
    if (!options.provider) {
      return context.json({ configured: false });
    }
    return context.json({
      configured: true,
      format: options.provider.format,
      mimeType: TTS_MIME[options.provider.format],
      maxCharacters: MAX_TTS_CHARACTERS,
    });
  });

  routes.post(
    "/speech",
    bodyLimit({
      maxSize: MAX_TTS_CHARACTERS * 4 + 4096,
      onError: (context) =>
        context.json({ error: "That reply is too long to speak." }, 413),
    }),
    async (context) => {
      context.header("Cache-Control", "no-store");
      if (context.req.header("x-orbo-tts") !== "1") {
        return context.json({ error: "Invalid speech request." }, 403);
      }
      if (!options.provider) {
        return context.json({ error: "Speech is not configured." }, 503);
      }
      if (
        context.req.header("content-type")?.split(";")[0]?.trim() !==
        "application/json"
      ) {
        return context.json(
          { error: "A JSON speech request is required." },
          400,
        );
      }
      const parsed = speakInputSchema.safeParse(
        await context.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return context.json(
          {
            error: `Send text to speak, at most ${MAX_TTS_CHARACTERS} characters.`,
          },
          400,
        );
      }
      const signal = AbortSignal.any([
        context.req.raw.signal,
        AbortSignal.timeout(SPEAK_TIMEOUT_MS),
      ]);
      try {
        const audio = await options.provider.synthesize(
          parsed.data.text,
          signal,
        );
        const id = crypto.randomUUID();
        if (options.database) {
          await options.database.insert(speechAudio).values({
            id,
            ownerUserId: context.var.actor.id,
            provider: "openai-compatible",
            voice: "default",
            mimeType: audio.mimeType,
            bytes: audio.bytes,
            createdAt: now(),
          });
        }
        return context.json(
          {
            id,
            mimeType: audio.mimeType,
            url: options.database ? `/api/tts/speech/${id}` : null,
            bytes: audio.bytes.byteLength,
          },
          201,
        );
      } catch (error) {
        if (signal.aborted) {
          return context.json(
            { error: "Speech timed out or was cancelled. Please retry." },
            504,
          );
        }
        return context.json(
          {
            error:
              error instanceof Error && error.name === "TtsError"
                ? error.message
                : "The speech service could not speak that reply. Please retry.",
          },
          502,
        );
      }
    },
  );

  routes.get("/speech/:id", async (context) => {
    if (!options.database) {
      return context.json({ error: "Speech is not configured." }, 503);
    }
    const id = context.req.param("id");
    if (!UUID_SHAPE.test(id)) {
      return context.json({ error: "No such speech." }, 404);
    }
    const rows = await options.database
      .select({ mimeType: speechAudio.mimeType, bytes: speechAudio.bytes })
      .from(speechAudio)
      .where(
        and(
          eq(speechAudio.id, id),
          eq(speechAudio.ownerUserId, context.var.actor.id),
        ),
      )
      .limit(1)
      .catch(() => null);
    if (rows === null) {
      return context.json(
        { error: "Speech could not be read just now. Try again." },
        503,
      );
    }
    const row = rows[0];
    if (!row) return context.json({ error: "No such speech." }, 404);
    const bytes = new Uint8Array(
      row.bytes.buffer as ArrayBuffer,
      row.bytes.byteOffset,
      row.bytes.byteLength,
    );
    return context.body(bytes, 200, {
      "Content-Type": row.mimeType,
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-cache",
    });
  });

  return routes;
}
