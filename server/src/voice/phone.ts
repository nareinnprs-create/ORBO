/**
 * G32 - phone voice: an outbound Twilio call whose audio is bridged to the deployment's realtime
 * voice provider.
 *
 * THE SHAPE. Twilio's REST API creates a call (`POST /2010-04-01/Accounts/{sid}/Calls.json`) with
 * a TwiML `Url`; Twilio fetches that URL and runs the TwiML, which here connects the call's audio
 * to `<Connect><Stream url="wss://…/api/voice/phone/stream">` — the server's own WebSocket bridge
 * (see `createPhoneBridge`, below) that relays Twilio's μ-law frames to the configured realtime
 * provider. The bridge is what makes the phone and the web call the same Bot with the same
 * instructions: `agentInstructions` from `./provider.ts` is reused verbatim.
 *
 * GUARDED WHEN UNAVAILABLE. Twilio voice needs the account SID, the auth token and a voice-capable
 * caller ID (`TWILIO_VOICE_FROM`). Without them `createPhoneVoiceProvider` is undefined and every
 * route answers 503 — a deployment that has only SMS configured (`TWILIO_FROM_NUMBER`) does not
 * silently try to ring people from an SMS number.
 *
 * The Twilio REST call goes through an injected transport (same seam as `./provider.ts`), so tests
 * never dial Twilio; `verifyTwilioSignature` validates the status callback so a forged webhook
 * cannot move a call's state.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { phoneCalls } from "../db/schema/parity";
import type { VoiceConfig } from "./config";

export type TwilioVoiceConfig = {
  accountSid: string;
  authToken: string;
  /** The Twilio number calls are placed from (E.164); must be voice-capable. */
  from: string;
  /** Public base URL Twilio reaches for the TwiML and the status callback. */
  publicUrl: string;
};

export function twilioVoiceConfigFromEnv(
  environment: Record<string, string | undefined>,
): TwilioVoiceConfig | undefined {
  const accountSid = environment.TWILIO_ACCOUNT_SID?.trim();
  const authToken = environment.TWILIO_AUTH_TOKEN?.trim();
  const from = environment.TWILIO_VOICE_FROM?.trim();
  const publicUrl = environment.ORBO_PUBLIC_URL?.trim()?.replace(/\/+$/, "");
  if (!accountSid || !authToken || !from || !publicUrl) return undefined;
  return { accountSid, authToken, from, publicUrl };
}

/** E.164 only: a phone call is never placed to a name or a local number. */
export function isE164(value: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(value);
}

/** The TwiML that bridges the call's audio to the server's WebSocket relay. */
export function phoneTwiml(streamUrl: string): string {
  // Escape for XML text/attribute context: the URL is ours, but a config mistake must not break XML.
  const safe = streamUrl
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${safe}"/></Connect></Response>`;
}

/**
 * Twilio's request signature: HMAC-SHA1 over the full URL followed by the sorted POST parameters
 * (name + value), base64, compared in constant time. Empty for a GET without params.
 */
export function verifyTwilioSignature(input: {
  authToken: string;
  url: string;
  params: Record<string, string>;
  signature: string | undefined;
}): boolean {
  const { authToken, url, params, signature } = input;
  if (!signature || !authToken) return false;
  const payload =
    url +
    Object.keys(params)
      .sort()
      .map((key) => `${key}${params[key]}`)
      .join("");
  const expected = createHmac("sha1", authToken)
    .update(payload, "utf8")
    .digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class PhoneVoiceError extends Error {
  override name = "PhoneVoiceError";
}

export type PhoneVoiceProvider = {
  /** Place one call; answers the provider's call id (CallSid) once accepted. */
  call(input: {
    to: string;
    agentId: string;
    signal: AbortSignal;
  }): Promise<{ providerId: string }>;
};

type Transport = (url: string, init: RequestInit) => Promise<Response>;

export function createPhoneVoiceProvider(
  config: TwilioVoiceConfig,
  realtime: VoiceConfig | undefined,
  transport: Transport = fetch,
): PhoneVoiceProvider {
  return {
    async call({ to, agentId, signal }) {
      if (!realtime) {
        throw new PhoneVoiceError(
          "Phone voice needs a live voice provider configured (VOICE_PROVIDER, VOICE_MODEL, VOICE_API_KEY).",
        );
      }
      if (!isE164(to)) {
        throw new PhoneVoiceError(
          "A phone call needs an E.164 number, such as +15551234567.",
        );
      }
      signal.throwIfAborted();
      const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}/Calls.json`;
      const twimlUrl = `${config.publicUrl}/api/voice/phone/twiml?agentId=${encodeURIComponent(agentId)}`;
      const statusUrl = `${config.publicUrl}/api/voice/phone/status`;
      const body = new URLSearchParams({
        To: to,
        From: config.from,
        Url: twimlUrl,
        StatusCallback: statusUrl,
        StatusCallbackEvent: "initiated ringing answered completed",
        StatusCallbackMethod: "POST",
      });
      let response: Response;
      try {
        response = await transport(url, {
          method: "POST",
          headers: {
            authorization: `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString("base64")}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: body.toString(),
          signal,
          redirect: "error",
        });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new PhoneVoiceError("Twilio could not be reached. Please retry.");
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new PhoneVoiceError(
          response.status === 429
            ? "Twilio is rate-limiting calls right now. Please retry shortly."
            : "Twilio refused the call.",
        );
      }
      const answer = (await response.json().catch(() => null)) as {
        sid?: unknown;
        status?: unknown;
      } | null;
      if (!answer || typeof answer.sid !== "string" || !answer.sid) {
        throw new PhoneVoiceError("Twilio returned an invalid response.");
      }
      return { providerId: answer.sid };
    },
  };
}

export type PhoneCallRecord = {
  id: string;
  agentId: string;
  target: string;
  providerId: string | null;
  status: "queued" | "ringing" | "in-progress" | "completed" | "failed";
  summary: string | null;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
};

type CallRow = typeof phoneCalls.$inferSelect;
function toCall(row: CallRow): PhoneCallRecord {
  return {
    id: row.id,
    agentId: row.agentId,
    target: row.target,
    providerId: row.providerId,
    status: row.status,
    summary: row.summary,
    error: row.error,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
  };
}

const STATUS_BY_TWILIO: Record<string, PhoneCallRecord["status"]> = {
  queued: "queued",
  initiated: "queued",
  ringing: "ringing",
  "in-progress": "in-progress",
  completed: "completed",
  busy: "failed",
  "no-answer": "failed",
  failed: "failed",
  canceled: "failed",
};

export type PhoneCallStore = {
  start(input: {
    ownerUserId: string;
    agentId: string;
    target: string;
  }): Promise<PhoneCallRecord>;
  /** Record the provider's call id once Twilio accepted the call. */
  attachProviderId(
    ownerUserId: string,
    id: string,
    providerId: string,
  ): Promise<void>;
  /** Mark the call failed with a sentence safe to show. */
  fail(ownerUserId: string, id: string, error: string): Promise<void>;
  /** Apply a Twilio status callback (matched on the CallSid); returns the updated row or null. */
  applyStatus(input: {
    providerId: string;
    status: string;
    summary?: string;
  }): Promise<PhoneCallRecord | null>;
  list(ownerUserId: string, limit?: number): Promise<PhoneCallRecord[]>;
};

export function createPhoneCallStore(database: Database): PhoneCallStore {
  return {
    async start(input) {
      const now = new Date();
      const [row] = await database
        .insert(phoneCalls)
        .values({
          id: `phone_${crypto.randomUUID()}`,
          ownerUserId: input.ownerUserId,
          agentId: input.agentId,
          target: input.target,
          status: "queued",
          startedAt: now,
          updatedAt: now,
        })
        .returning();
      if (!row) throw new PhoneVoiceError("The call could not be recorded.");
      return toCall(row);
    },
    async attachProviderId(ownerUserId, id, providerId) {
      await database
        .update(phoneCalls)
        .set({ providerId, updatedAt: new Date() })
        .where(
          and(eq(phoneCalls.ownerUserId, ownerUserId), eq(phoneCalls.id, id)),
        );
    },
    async fail(ownerUserId, id, error) {
      await database
        .update(phoneCalls)
        .set({
          status: "failed",
          error: error.slice(0, 400),
          endedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(eq(phoneCalls.ownerUserId, ownerUserId), eq(phoneCalls.id, id)),
        );
    },
    async applyStatus(input) {
      const status = STATUS_BY_TWILIO[input.status] ?? "in-progress";
      const [row] = await database
        .update(phoneCalls)
        .set({
          status,
          ...(input.summary !== undefined
            ? { summary: input.summary.slice(0, 400) }
            : {}),
          ...(status === "completed" || status === "failed"
            ? { endedAt: new Date() }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(phoneCalls.providerId, input.providerId))
        .returning();
      return row ? toCall(row) : null;
    },
    async list(ownerUserId, limit = 50) {
      const rows = await database
        .select()
        .from(phoneCalls)
        .where(eq(phoneCalls.ownerUserId, ownerUserId))
        .orderBy(desc(phoneCalls.startedAt))
        .limit(Math.min(Math.max(limit, 1), 200));
      return rows.map(toCall);
    },
  };
}

/**
 * The Twilio Media Streams frame relay for the WebSocket bridge. Twilio sends JSON text frames:
 * `connected`, `start` (carries streamSid), `media` (base64 μ-law payload), `stop`. The bridge
 * turns them into the realtime provider's `input_audio_buffer.append` events (audio/pcm 24 kHz
 * μ-law→PCM is the provider's job; here the μ-law bytes are passed as base64 with the Twilio
 * media format stated in the session) and returns a `media` frame for each provider audio delta.
 * Kept as pure functions so the harness (G35) drives the relay without a socket.
 */
export type TwilioStreamFrame =
  | { event: "connected" }
  | { event: "start"; streamSid: string; callSid?: string }
  | { event: "media"; streamSid: string; payload: string }
  | { event: "stop"; streamSid: string };

export function parseTwilioStreamFrame(raw: string): TwilioStreamFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const frame = value as Record<string, unknown>;
  const event = frame.event;
  if (event === "connected") return { event: "connected" };
  if (event === "start" || event === "media" || event === "stop") {
    const streamSid = (frame.streamSid ??
      (frame.start as { streamSid?: unknown } | undefined)
        ?.streamSid) as unknown;
    if (typeof streamSid !== "string" || !streamSid) return null;
    if (event === "media") {
      const media = frame.media as { payload?: unknown } | undefined;
      if (typeof media?.payload !== "string") return null;
      return { event: "media", streamSid, payload: media.payload };
    }
    if (event === "start") {
      const start = frame.start as
        | { streamSid?: unknown; callSid?: unknown }
        | undefined;
      return {
        event: "start",
        streamSid,
        ...(typeof start?.callSid === "string"
          ? { callSid: start.callSid }
          : {}),
      };
    }
    return { event: "stop", streamSid };
  }
  return null;
}

/** The realtime event for one Twilio media frame (μ-law base64 → the provider's append event). */
export function twilioMediaToRealtime(payload: string): {
  type: "input_audio_buffer.append";
  audio: string;
} {
  return { type: "input_audio_buffer.append", audio: payload };
}

/** The Twilio media frame for one provider audio delta (base64). */
export function realtimeAudioToTwilio(
  streamSid: string,
  audio: string,
): { event: "media"; streamSid: string; media: { payload: string } } {
  return { event: "media", streamSid, media: { payload: audio } };
}

/** The realtime session for a phone call: μ-law in and out, so Twilio's codec is used directly. */
export function phoneRealtimeSession(
  realtime: VoiceConfig,
  instructions: string,
): Record<string, unknown> {
  return {
    type: "realtime",
    model: realtime.model,
    instructions,
    audio: {
      input: {
        format: { type: "audio/g711-ulaw", rate: 8000 },
        turn_detection: { type: "server_vad" },
      },
      output: {
        format: { type: "audio/g711-ulaw", rate: 8000 },
        voice: realtime.voice,
      },
    },
  };
}
