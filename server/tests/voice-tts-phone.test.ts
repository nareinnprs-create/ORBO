import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  createPhoneVoiceProvider,
  isE164,
  parseTwilioStreamFrame,
  phoneRealtimeSession,
  phoneTwiml,
  realtimeAudioToTwilio,
  twilioMediaToRealtime,
  twilioVoiceConfigFromEnv,
  verifyTwilioSignature,
} from "../src/voice/phone";
import { createPhoneVoiceRoutes } from "../src/voice/phone-routes";
import {
  createTtsProvider,
  MAX_TTS_CHARACTERS,
  TtsError,
  ttsConfigFromEnv,
} from "../src/voice/tts";
import { createTtsRoutes } from "../src/voice/tts-routes";

/**
 * G32 - TTS (speak replies) and Twilio phone voice: pure provider/transport pieces and the routes
 * over injected transports. No network, no database.
 */

const actor = {
  id: "user-1",
  email: "user@example.com",
  role: "user",
} as const;
const user: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  context.set("actor", actor);
  await next();
};

describe("G32 TTS configuration", () => {
  test("absent key disables speech; present key gives defaults and reads overrides", () => {
    expect(ttsConfigFromEnv({})).toBeUndefined();
    expect(ttsConfigFromEnv({ ORBO_TTS_API_KEY: "  " })).toBeUndefined();
    expect(ttsConfigFromEnv({ ORBO_TTS_API_KEY: "k" })).toEqual({
      apiKey: "k",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini-tts",
      voice: "alloy",
      format: "mp3",
    });
    expect(
      ttsConfigFromEnv({
        ORBO_TTS_API_KEY: "k",
        ORBO_TTS_BASE_URL: "https://speech.example/v1/",
        ORBO_TTS_MODEL: "tts-1",
        ORBO_TTS_VOICE: "nova",
        ORBO_TTS_FORMAT: "WAV",
      }),
    ).toEqual({
      apiKey: "k",
      baseUrl: "https://speech.example/v1",
      model: "tts-1",
      voice: "nova",
      format: "wav",
    });
    // An unknown format falls back to mp3 rather than refusing the whole configuration.
    expect(
      ttsConfigFromEnv({ ORBO_TTS_API_KEY: "k", ORBO_TTS_FORMAT: "midi" })
        ?.format,
    ).toBe("mp3");
  });
});

describe("G32 TTS provider", () => {
  const config = ttsConfigFromEnv({ ORBO_TTS_API_KEY: "secret" })!;

  test("synthesizes through the injected transport and returns audio bytes", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const provider = createTtsProvider(config, async (url, init) => {
      seen = { url, init };
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    });
    const audio = await provider.synthesize(
      "  Hello there  ",
      new AbortController().signal,
    );
    expect(audio.mimeType).toBe("audio/mpeg");
    expect([...audio.bytes]).toEqual([1, 2, 3, 4]);
    expect(seen?.url).toBe("https://api.openai.com/v1/audio/speech");
    expect(seen?.init.method).toBe("POST");
    expect(
      (seen?.init.headers as Record<string, string> | undefined)?.authorization,
    ).toBe("Bearer secret");
    expect(JSON.parse(String(seen?.init.body))).toEqual({
      model: "gpt-4o-mini-tts",
      voice: "alloy",
      input: "Hello there",
      response_format: "mp3",
    });
  });

  test("refuses empty, too-long, non-audio and failed answers with safe sentences", async () => {
    const provider = createTtsProvider(config, async (url) => {
      if (url.includes("html")) throw new Error("unreachable");
      return new Response("<html>nope</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });
    await expect(
      provider.synthesize("   ", new AbortController().signal),
    ).rejects.toThrow(TtsError);
    await expect(
      provider.synthesize(
        "x".repeat(MAX_TTS_CHARACTERS + 1),
        new AbortController().signal,
      ),
    ).rejects.toThrow(TtsError);
    await expect(
      provider.synthesize("hi", new AbortController().signal),
    ).rejects.toThrow(/invalid response/i);

    const refusing = createTtsProvider(
      config,
      async () => new Response("{}", { status: 429 }),
    );
    await expect(
      refusing.synthesize("hi", new AbortController().signal),
    ).rejects.toThrow(/busy/i);
    const broken = createTtsProvider(config, async () => {
      throw new Error("network down");
    });
    await expect(
      broken.synthesize("hi", new AbortController().signal),
    ).rejects.toThrow(/could not be reached/i);
  });

  test("an aborted signal propagates as the abort rather than a TtsError", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = createTtsProvider(config, async () => {
      throw new Error("should not be called");
    });
    await expect(
      provider.synthesize("hi", controller.signal),
    ).rejects.toThrow();
  });
});

describe("G32 TTS routes", () => {
  const config = ttsConfigFromEnv({ ORBO_TTS_API_KEY: "secret" })!;

  test("unconfigured: config says so and speech answers 503", async () => {
    const routes = createTtsRoutes({ provider: undefined }, user);
    expect(await (await routes.request("/config")).json()).toEqual({
      configured: false,
    });
    const response = await routes.request("/speech", {
      method: "POST",
      headers: { "content-type": "application/json", "x-orbo-tts": "1" },
      body: JSON.stringify({ text: "hi" }),
    });
    expect(response.status).toBe(503);
  });

  test("configured: speech needs the CSRF header, JSON and text; success returns id/url/mime", async () => {
    const provider = createTtsProvider(
      config,
      async () =>
        new Response(new Uint8Array([9, 8, 7]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        }),
    );
    const routes = createTtsRoutes({ provider }, user);
    expect(await (await routes.request("/config")).json()).toMatchObject({
      configured: true,
      format: "mp3",
      mimeType: "audio/mpeg",
      maxCharacters: MAX_TTS_CHARACTERS,
    });
    expect(
      (
        await routes.request("/speech", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hi" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await routes.request("/speech", {
          method: "POST",
          headers: { "content-type": "text/plain", "x-orbo-tts": "1" },
          body: JSON.stringify({ text: "hi" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await routes.request("/speech", {
          method: "POST",
          headers: { "content-type": "application/json", "x-orbo-tts": "1" },
          body: JSON.stringify({ text: "" }),
        })
      ).status,
    ).toBe(400);
    const ok = await routes.request("/speech", {
      method: "POST",
      headers: { "content-type": "application/json", "x-orbo-tts": "1" },
      body: JSON.stringify({ text: "Hello" }),
    });
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as {
      id: string;
      mimeType: string;
      url: string | null;
      bytes: number;
    };
    expect(body.mimeType).toBe("audio/mpeg");
    expect(body.bytes).toBe(3);
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    // No database in this test: the audio is returned but there is no replay URL to store it at.
    expect(body.url).toBeNull();
  });
});

describe("G32 Twilio phone voice", () => {
  const config = twilioVoiceConfigFromEnv({
    TWILIO_ACCOUNT_SID: "AC123",
    TWILIO_AUTH_TOKEN: "tok",
    TWILIO_VOICE_FROM: "+15550001111",
    ORBO_PUBLIC_URL: "https://orbo.example/",
  })!;

  test("configuration needs all four values and strips the trailing slash", () => {
    expect(twilioVoiceConfigFromEnv({})).toBeUndefined();
    expect(
      twilioVoiceConfigFromEnv({
        TWILIO_ACCOUNT_SID: "AC123",
        TWILIO_AUTH_TOKEN: "tok",
        TWILIO_VOICE_FROM: "+15550001111",
      }),
    ).toBeUndefined();
    expect(config.publicUrl).toBe("https://orbo.example");
  });

  test("E.164 validation and the TwiML bridge", () => {
    expect(isE164("+15551234567")).toBe(true);
    expect(isE164("5551234567")).toBe(false);
    expect(isE164("+0123")).toBe(false);
    const twiml = phoneTwiml("wss://orbo.example/api/voice/phone/stream");
    expect(twiml).toContain(
      '<Connect><Stream url="wss://orbo.example/api/voice/phone/stream"/></Connect>',
    );
    expect(phoneTwiml('wss://x/?a="b"&c')).not.toContain('"b"');
  });

  test("Twilio signature verification accepts the right signature and rejects tampering", () => {
    const params = {
      CallSid: "CA1",
      CallStatus: "completed",
      CallDuration: "12",
    };
    const url = "https://orbo.example/api/voice/phone/status";
    // Compute the expected signature the same way Twilio does.
    const { createHmac } =
      require("node:crypto") as typeof import("node:crypto");
    const payload =
      url +
      Object.keys(params)
        .sort()
        .map((key) => `${key}${(params as Record<string, string>)[key]}`)
        .join("");
    const signature = createHmac("sha1", "tok")
      .update(payload, "utf8")
      .digest("base64");
    expect(
      verifyTwilioSignature({ authToken: "tok", url, params, signature }),
    ).toBe(true);
    expect(
      verifyTwilioSignature({
        authToken: "tok",
        url,
        params,
        signature: "wrong",
      }),
    ).toBe(false);
    expect(
      verifyTwilioSignature({
        authToken: "tok",
        url,
        params: { ...params, CallDuration: "99" },
        signature,
      }),
    ).toBe(false);
    expect(
      verifyTwilioSignature({
        authToken: "tok",
        url,
        params,
        signature: undefined,
      }),
    ).toBe(false);
  });

  test("placing a call posts to Twilio with TwiML and status callback URLs and returns the CallSid", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const provider = createPhoneVoiceProvider(
      config,
      {
        provider: "openai-realtime",
        model: "gpt-realtime",
        apiKey: "k",
        voice: "marin",
      },
      async (url, init) => {
        seen = { url, init };
        return Response.json({ sid: "CA999", status: "queued" });
      },
    );
    const placed = await provider.call({
      to: "+15557654321",
      agentId: "bot-1",
      signal: new AbortController().signal,
    });
    expect(placed).toEqual({ providerId: "CA999" });
    expect(seen?.url).toBe(
      "https://api.twilio.com/2010-04-01/Accounts/AC123/Calls.json",
    );
    const body = new URLSearchParams(String(seen?.init.body));
    expect(body.get("To")).toBe("+15557654321");
    expect(body.get("From")).toBe("+15550001111");
    expect(body.get("Url")).toBe(
      "https://orbo.example/api/voice/phone/twiml?agentId=bot-1",
    );
    expect(body.get("StatusCallback")).toBe(
      "https://orbo.example/api/voice/phone/status",
    );
  });

  test("placing a call without a realtime provider or a bad number refuses before the network", async () => {
    let calls = 0;
    const transport = async () => {
      calls += 1;
      return Response.json({ sid: "CA1" });
    };
    const noRealtime = createPhoneVoiceProvider(config, undefined, transport);
    await expect(
      noRealtime.call({
        to: "+15557654321",
        agentId: "b",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/live voice provider/i);
    const realtime = {
      provider: "openai-realtime" as const,
      model: "m",
      apiKey: "k",
      voice: "marin",
    };
    const provider = createPhoneVoiceProvider(config, realtime, transport);
    await expect(
      provider.call({
        to: "not-a-number",
        agentId: "b",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/E\.164/);
    expect(calls).toBe(0);
  });

  test("Twilio Media Streams frames translate to and from realtime events", () => {
    expect(parseTwilioStreamFrame('{"event":"connected"}')).toEqual({
      event: "connected",
    });
    expect(
      parseTwilioStreamFrame(
        '{"event":"start","start":{"streamSid":"MZ1","callSid":"CA1"}}',
      ),
    ).toEqual({ event: "start", streamSid: "MZ1", callSid: "CA1" });
    expect(
      parseTwilioStreamFrame(
        '{"event":"media","streamSid":"MZ1","media":{"payload":"AAEC"}}',
      ),
    ).toEqual({ event: "media", streamSid: "MZ1", payload: "AAEC" });
    expect(
      parseTwilioStreamFrame('{"event":"stop","streamSid":"MZ1"}'),
    ).toEqual({
      event: "stop",
      streamSid: "MZ1",
    });
    expect(parseTwilioStreamFrame("not json")).toBeNull();
    expect(parseTwilioStreamFrame('{"event":"media"}')).toBeNull();
    expect(twilioMediaToRealtime("AAEC")).toEqual({
      type: "input_audio_buffer.append",
      audio: "AAEC",
    });
    expect(realtimeAudioToTwilio("MZ1", "BAUG")).toEqual({
      event: "media",
      streamSid: "MZ1",
      media: { payload: "BAUG" },
    });
    const session = phoneRealtimeSession(
      {
        provider: "openai-realtime",
        model: "gpt-realtime",
        apiKey: "k",
        voice: "marin",
      },
      "You are the Bot.",
    );
    expect(session).toMatchObject({
      type: "realtime",
      model: "gpt-realtime",
      instructions: "You are the Bot.",
    });
    expect(JSON.stringify(session)).toContain("audio/g711-ulaw");
  });
});

describe("G32 phone voice routes", () => {
  test("unconfigured: config reports false and calls answer 503", async () => {
    const routes = createPhoneVoiceRoutes(
      { twilio: undefined, realtime: undefined },
      user,
    );
    expect(await (await routes.request("/config")).json()).toEqual({
      configured: false,
      realtime: false,
      twilio: false,
    });
    expect(
      (
        await routes.request("/calls", {
          method: "POST",
          headers: { "content-type": "application/json", "x-orbo-voice": "1" },
          body: JSON.stringify({ to: "+15551234567", agentId: "b" }),
        })
      ).status,
    ).toBe(503);
  });

  test("twiml is fixed XML naming the stream URL; status refuses an unsigned callback", async () => {
    const config = twilioVoiceConfigFromEnv({
      TWILIO_ACCOUNT_SID: "AC1",
      TWILIO_AUTH_TOKEN: "tok",
      TWILIO_VOICE_FROM: "+15550001111",
      ORBO_PUBLIC_URL: "https://orbo.example",
    })!;
    const routes = createPhoneVoiceRoutes(
      {
        twilio: config,
        realtime: {
          provider: "openai-realtime",
          model: "m",
          apiKey: "k",
          voice: "marin",
        },
        provider: { call: async () => ({ providerId: "CA1" }) },
        store: {
          start: async () => {
            throw new Error("not used");
          },
          attachProviderId: async () => undefined,
          fail: async () => undefined,
          applyStatus: async () => null,
          list: async () => [],
        },
      },
      user,
    );
    const twiml = await routes.request("/twiml");
    expect(twiml.status).toBe(200);
    expect(twiml.headers.get("content-type")).toContain("text/xml");
    expect(await twiml.text()).toContain(
      "wss://orbo.example/api/voice/phone/stream",
    );
    const unsigned = await routes.request("/status", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ CallSid: "CA1", CallStatus: "completed" }),
    });
    expect(unsigned.status).toBe(403);
  });
});
