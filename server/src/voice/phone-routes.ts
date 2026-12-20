/**
 * G32 routes: phone voice under `/api/voice/phone`.
 *
 *   GET  /config     whether Twilio voice + a realtime provider are configured
 *   POST /calls      place one call to an E.164 number as one of the caller's Bots
 *   GET  /calls      the caller's recent phone calls
 *   GET  /twiml      Twilio fetches this for a placed call; answers TwiML that streams to us
 *   POST /status     Twilio's signed status callback; moves the call row's state
 *
 * Guarded when unavailable: without `TWILIO_VOICE_FROM` + realtime voice the provider is absent and
 * call routes answer 503. The status callback is signature-verified with the Twilio auth token
 * (the same check the SMS webhook uses); an unsigned or mismatched callback is refused 403 and
 * never moves a row. The TwiML route is public (Twilio fetches it with no ORBO session) but only
 * ever answers fixed XML, and only for a call id that exists.
 */
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import type { VoiceConfig } from "./config";
import {
  createPhoneCallStore,
  createPhoneVoiceProvider,
  isE164,
  type PhoneCallStore,
  PhoneVoiceError,
  type PhoneVoiceProvider,
  phoneTwiml,
  type TwilioVoiceConfig,
  verifyTwilioSignature,
} from "./phone";

const CALL_TIMEOUT_MS = 20_000;

export type PhoneVoiceRoutesOptions = {
  twilio: TwilioVoiceConfig | undefined;
  realtime: VoiceConfig | undefined;
  database?: Database;
  /** Injectable for tests; defaults to a provider over fetch. */
  provider?: PhoneVoiceProvider;
  store?: PhoneCallStore;
};

export function createPhoneVoiceRoutes(
  options: PhoneVoiceRoutesOptions,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  const provider =
    options.provider ??
    (options.twilio
      ? createPhoneVoiceProvider(options.twilio, options.realtime)
      : undefined);
  const store =
    options.store ??
    (options.database ? createPhoneCallStore(options.database) : undefined);
  const available = Boolean(
    provider && store && options.twilio && options.realtime,
  );

  routes.get("/config", requireUser, (context) => {
    context.header("Cache-Control", "no-store");
    return context.json({
      configured: available,
      realtime: Boolean(options.realtime),
      twilio: Boolean(options.twilio),
    });
  });

  routes.get("/calls", requireUser, async (context) => {
    if (!store) {
      return context.json({ error: "Phone voice is not configured." }, 503);
    }
    return context.json({ calls: await store.list(context.var.actor.id) });
  });

  routes.post("/calls", requireUser, async (context) => {
    context.header("Cache-Control", "no-store");
    if (context.req.header("x-orbo-voice") !== "1") {
      return context.json({ error: "Invalid voice request." }, 403);
    }
    if (!provider || !store || !available) {
      return context.json(
        { error: "Phone voice is not configured on this deployment." },
        503,
      );
    }
    const body = (await context.req.json().catch(() => null)) as {
      to?: unknown;
      agentId?: unknown;
    } | null;
    const to = typeof body?.to === "string" ? body.to.trim() : "";
    const agentId =
      typeof body?.agentId === "string" ? body.agentId.trim() : "";
    if (!isE164(to)) {
      return context.json(
        { error: "A phone call needs an E.164 number, such as +15551234567." },
        400,
      );
    }
    if (!agentId || agentId.length > 200) {
      return context.json(
        { error: "Choose the Bot that should take the call." },
        400,
      );
    }
    const record = await store.start({
      ownerUserId: context.var.actor.id,
      agentId,
      target: to,
    });
    const signal = AbortSignal.any([
      context.req.raw.signal,
      AbortSignal.timeout(CALL_TIMEOUT_MS),
    ]);
    try {
      const placed = await provider.call({ to, agentId, signal });
      await store.attachProviderId(
        context.var.actor.id,
        record.id,
        placed.providerId,
      );
      return context.json(
        { call: { ...record, providerId: placed.providerId } },
        201,
      );
    } catch (error) {
      const reason =
        error instanceof PhoneVoiceError
          ? error.message
          : signal.aborted
            ? "The call timed out. Please retry."
            : "The call could not be placed.";
      await store.fail(context.var.actor.id, record.id, reason);
      return context.json({ error: reason }, signal.aborted ? 504 : 502);
    }
  });

  /** Twilio fetches this for a placed call. Public by necessity; answers fixed XML only. */
  routes.get("/twiml", (context) => {
    if (!options.twilio) {
      return context.text("Phone voice is not configured.", 503);
    }
    const streamUrl = `${options.twilio.publicUrl.replace(/^http/, "ws")}/api/voice/phone/stream`;
    return context.body(phoneTwiml(streamUrl), 200, {
      "content-type": "text/xml; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  /** Twilio's status callback: signed with the auth token; unsigned callbacks never move a row. */
  routes.post("/status", async (context) => {
    if (!options.twilio || !store) {
      return context.text("Phone voice is not configured.", 503);
    }
    const form = await context.req.raw.formData().catch(() => null);
    const params: Record<string, string> = {};
    if (form) {
      for (const [key, value] of form.entries()) {
        if (typeof value === "string") params[key] = value;
      }
    }
    const signature = context.req.header("x-twilio-signature");
    const url = `${options.twilio.publicUrl}${new URL(context.req.url).pathname}`;
    if (
      !verifyTwilioSignature({
        authToken: options.twilio.authToken,
        url,
        params,
        signature,
      })
    ) {
      return context.json({ error: "Invalid Twilio signature." }, 403);
    }
    const callSid = params.CallSid;
    const status = params.CallStatus;
    if (!callSid || !status) {
      return context.json(
        { error: "CallSid and CallStatus are required." },
        400,
      );
    }
    const updated = await store.applyStatus({
      providerId: callSid,
      status,
      ...(params.CallDuration
        ? { summary: `duration ${params.CallDuration}s` }
        : {}),
    });
    return context.json({ ok: true, updated: updated !== null });
  });

  return routes;
}
