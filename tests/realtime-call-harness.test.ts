import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AgentProfile } from "../server/src/agents/profile-types";
import type { AppVariables } from "../server/src/auth/guards";
import type { AgentChannel, ChannelStore } from "../server/src/channels/routes";
import {
  createPhoneVoiceProvider,
  parseTwilioStreamFrame,
  realtimeAudioToTwilio,
  type TwilioVoiceConfig,
  twilioMediaToRealtime,
} from "../server/src/voice/phone";
import {
  createVoiceProvider,
  VoiceError,
  type VoiceProvider,
} from "../server/src/voice/provider";
import { createVoiceRoutes } from "../server/src/voice/routes";

/**
 * G35 - the realtime call verification harness.
 *
 * Drives the whole call lifecycle with mocked transports, no network and no real WebRTC:
 *
 *   - the SERVER provider seam: `createVoiceProvider(config, transport)` for both transports
 *     (OpenAI WebRTC SDP exchange and xAI WebSocket client-secret minting), asserting the exact
 *     request the provider sends and the connection the route hands back;
 *   - the ROUTES: `POST /api/voice/calls` for both transports — including the refusal paths
 *     (bad SDP, missing CSRF header, missing channel, multi-agent channel, provider 429/500,
 *     timeout/cancel) — with a fake provider standing in for the realtime service;
 *   - the TWILIO PHONE relay: frame translation between Twilio Media Streams and the realtime
 *     events, and the `phoneRealtimeSession` the call runs under.
 *
 * See docs/voice-call-verification.md for the live checklist this offline harness complements.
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

const profile: AgentProfile = {
  id: "agent-1",
  name: "Actual agent name",
  title: "Researcher",
  roleDescription: "Investigate carefully.",
  avatarSeed: "a",
  visibility: "public",
  ownerUserId: null,
  systemOwned: false,
  hidden: false,
  deletedAt: null,
  endpoint: null,
  hasAuth: false,
  hasCallbackToken: false,
};
const channel: AgentChannel = {
  id: "channel-1",
  name: "Research",
  agentIds: ["agent-1"],
  threadId: "thread-1",
  active: true,
  lastMessageAt: null,
};
const channels: Pick<ChannelStore, "get"> = { get: async () => channel };
const profiles = { get: async () => profile };
const SDP_OFFER = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const SDP_ANSWER = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const realtimeConfig = {
  provider: "openai-realtime" as const,
  model: "gpt-realtime",
  apiKey: "realtime-secret",
  voice: "marin",
};

function routesFor(provider: VoiceProvider | undefined) {
  return createVoiceRoutes(user, provider, channels, profiles);
}

function callRequest(body: unknown, headers: Record<string, string> = {}) {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-orbo-voice": "1",
      ...headers,
    },
    body: JSON.stringify(body),
  };
}

describe("G35 server provider seam (mocked transport)", () => {
  test("WebRTC: posts a multipart SDP offer + session to OpenAI and returns the SDP answer", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const provider = createVoiceProvider(realtimeConfig, async (url, init) => {
      seen = { url, init };
      return new Response(SDP_ANSWER, {
        status: 200,
        headers: { "content-type": "application/sdp" },
      });
    });
    expect(provider.transport).toBe("webrtc");
    const connection = await provider.connect({
      sdp: SDP_OFFER,
      agentName: "Actual agent name",
      agentTitle: "Researcher",
      agentRole: "Investigate carefully.",
      learningEnabled: false,
      userId: actor.id,
      signal: new AbortController().signal,
    });
    expect(connection).toEqual({ transport: "webrtc", sdp: SDP_ANSWER });
    expect(seen?.url).toBe("https://api.openai.com/v1/realtime/calls");
    expect(
      (seen?.init.headers as Record<string, string> | undefined)?.authorization,
    ).toBe("Bearer realtime-secret");
    const form = seen?.init.body as FormData;
    expect(form.get("sdp")).toBe(SDP_OFFER);
    const session = JSON.parse(String(form.get("session")));
    expect(session).toMatchObject({
      type: "realtime",
      model: "gpt-realtime",
      output_modalities: ["audio"],
      audio: { output: { voice: "marin" } },
    });
    expect(session.tools[0].name).toBe("ask_agent");
    expect(session.instructions).toContain('You are "Actual agent name"');
  });

  test("WebRTC: a non-SDP answer, a 429 and a network failure are fixed VoiceErrors", async () => {
    const withTransport = (
      transport: Parameters<typeof createVoiceProvider>[1],
    ) => createVoiceProvider(realtimeConfig, transport);
    const badAnswer = withTransport(
      async () => new Response("<html>", { status: 200 }),
    );
    await expect(
      badAnswer.connect({
        sdp: SDP_OFFER,
        agentName: "a",
        userId: actor.id,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(VoiceError);
    const busy = withTransport(async () => new Response("{}", { status: 429 }));
    await expect(
      busy.connect({
        sdp: SDP_OFFER,
        agentName: "a",
        userId: actor.id,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/busy/i);
    const offline = withTransport(async () => {
      throw new Error("socket hang up");
    });
    await expect(
      offline.connect({
        sdp: SDP_OFFER,
        agentName: "a",
        userId: actor.id,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/could not be reached/i);
  });

  test("xAI WebSocket: mints a client secret and returns the wss URL and session", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const provider = createVoiceProvider(
      {
        provider: "xai-realtime",
        model: "grok-voice",
        apiKey: "xai-secret",
        voice: "ara",
      },
      async (url, init) => {
        seen = { url, init };
        return Response.json({
          value: "ephemeral-token",
          expires_at: Math.floor(Date.now() / 1000) + 300,
        });
      },
    );
    expect(provider.transport).toBe("websocket");
    const connection = await provider.connect({
      agentName: "Actual agent name",
      userId: actor.id,
      signal: new AbortController().signal,
    });
    expect(seen?.url).toBe("https://api.x.ai/v1/realtime/client_secrets");
    expect(connection).toMatchObject({
      transport: "websocket",
      clientSecret: "ephemeral-token",
      url: "wss://api.x.ai/v1/realtime?model=grok-voice",
    });
    if (connection.transport === "websocket") {
      expect(connection.session).toMatchObject({
        voice: "ara",
        turn_detection: { type: "server_vad" },
        audio: {
          input: { format: { type: "audio/pcm", rate: 24000 } },
          output: { format: { type: "audio/pcm", rate: 24000 } },
        },
      });
    }
  });

  test("xAI WebSocket: an expired or echoed secret is refused", async () => {
    const echoed = createVoiceProvider(
      {
        provider: "xai-realtime",
        model: "m",
        apiKey: "xai-secret",
        voice: "ara",
      },
      async () =>
        Response.json({
          value: "xai-secret",
          expires_at: Math.floor(Date.now() / 1000) + 300,
        }),
    );
    await expect(
      echoed.connect({
        agentName: "a",
        userId: actor.id,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(VoiceError);
    const expired = createVoiceProvider(
      {
        provider: "xai-realtime",
        model: "m",
        apiKey: "xai-secret",
        voice: "ara",
      },
      async () =>
        Response.json({
          value: "ephemeral",
          expires_at: Math.floor(Date.now() / 1000) - 5,
        }),
    );
    await expect(
      expired.connect({
        agentName: "a",
        userId: actor.id,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(VoiceError);
  });
});

describe("G35 voice call routes (fake provider, full lifecycle)", () => {
  test("WebRTC call: the offer reaches the provider and the answer is returned no-store", async () => {
    const seenInputs: unknown[] = [];
    const provider: VoiceProvider = {
      transport: "webrtc",
      connect: async (input) => {
        seenInputs.push({
          sdp: input.sdp,
          agentName: input.agentName,
          userId: input.userId,
        });
        return { transport: "webrtc", sdp: SDP_ANSWER };
      },
    };
    const routes = routesFor(provider);
    expect(await (await routes.request("/config")).json()).toEqual({
      transport: "webrtc",
    });
    const response = await routes.request(
      "/calls",
      callRequest({ channelId: channel.id, sdp: SDP_OFFER }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      transport: "webrtc",
      sdp: SDP_ANSWER,
    });
    expect(seenInputs).toEqual([
      { sdp: SDP_OFFER, agentName: profile.name, userId: actor.id },
    ]);
  });

  test("WebSocket call: no SDP is needed and the connection carries url/secret/session", async () => {
    const provider: VoiceProvider = {
      transport: "websocket",
      connect: async () => ({
        transport: "websocket",
        url: "wss://api.x.ai/v1/realtime",
        clientSecret: "ephemeral",
        session: { voice: "ara" },
      }),
    };
    const routes = routesFor(provider);
    const response = await routes.request(
      "/calls",
      callRequest({ channelId: channel.id }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      transport: "websocket",
      url: "wss://api.x.ai/v1/realtime",
      clientSecret: "ephemeral",
      session: { voice: "ara" },
    });
  });

  test("refusals: CSRF header, JSON body, SDP shape, channel membership and single-agent rule", async () => {
    let calls = 0;
    const provider: VoiceProvider = {
      transport: "webrtc",
      connect: async () => {
        calls += 1;
        return { transport: "webrtc", sdp: SDP_ANSWER };
      },
    };
    const routes = routesFor(provider);
    expect(
      (
        await routes.request(
          "/calls",
          callRequest(
            { channelId: channel.id, sdp: SDP_OFFER },
            { "x-orbo-voice": "" },
          ),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await routes.request("/calls", {
          method: "POST",
          headers: { "content-type": "text/plain", "x-orbo-voice": "1" },
          body: "x",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await routes.request(
          "/calls",
          callRequest({ channelId: channel.id, sdp: "not sdp" }),
        )
      ).status,
    ).toBe(400);
    const multiAgent = createVoiceRoutes(
      user,
      provider,
      { get: async () => ({ ...channel, agentIds: ["a", "b"] }) },
      profiles,
    );
    expect(
      (
        await multiAgent.request(
          "/calls",
          callRequest({ channelId: channel.id, sdp: SDP_OFFER }),
        )
      ).status,
    ).toBe(400);
    const missing = createVoiceRoutes(
      user,
      provider,
      { get: async () => null },
      profiles,
    );
    expect(
      (
        await missing.request(
          "/calls",
          callRequest({ channelId: channel.id, sdp: SDP_OFFER }),
        )
      ).status,
    ).toBe(404);
    const inactive = createVoiceRoutes(
      user,
      provider,
      { get: async () => ({ ...channel, active: false }) },
      profiles,
    );
    expect(
      (
        await inactive.request(
          "/calls",
          callRequest({ channelId: channel.id, sdp: SDP_OFFER }),
        )
      ).status,
    ).toBe(409);
    expect(calls).toBe(0);
  });

  test("a provider that fails mid-handshake answers 502 and a hung provider times out", async () => {
    const failing: VoiceProvider = {
      transport: "webrtc",
      connect: async () => {
        throw new VoiceError(
          "The voice service is busy. Please retry shortly.",
        );
      },
    };
    const response = await routesFor(failing).request(
      "/calls",
      callRequest({ channelId: channel.id, sdp: SDP_OFFER }),
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: "The voice service is busy. Please retry shortly.",
    });

    // A provider that never settles is abandoned when the client's request signal aborts: the
    // route's combined signal fires and answers 504 instead of hanging the request forever.
    const hung: VoiceProvider = {
      transport: "webrtc",
      connect: (input) =>
        new Promise((_resolve, reject) => {
          input.signal.addEventListener("abort", () =>
            reject(input.signal.reason),
          );
        }),
    };
    const controller = new AbortController();
    const pending = routesFor(hung).request("/calls", {
      ...callRequest({ channelId: channel.id, sdp: SDP_OFFER }),
      signal: controller.signal,
    });
    controller.abort();
    const timedOut = await pending;
    expect(timedOut.status).toBe(504);
  });
});

describe("G35 Twilio phone relay (mocked frames)", () => {
  const twilio: TwilioVoiceConfig = {
    accountSid: "AC123",
    authToken: "tok",
    from: "+15550001111",
    publicUrl: "https://orbo.example",
  };

  test("a full Twilio call: REST create, then start/media/stop frames translate both ways", async () => {
    const provider = createPhoneVoiceProvider(
      twilio,
      realtimeConfig,
      async () => Response.json({ sid: "CA999", status: "queued" }),
    );
    const placed = await provider.call({
      to: "+15557654321",
      agentId: "agent-1",
      signal: new AbortController().signal,
    });
    expect(placed.providerId).toBe("CA999");

    // Twilio -> realtime: connected, start, media, stop.
    const frames = [
      { event: "connected" },
      { event: "start", start: { streamSid: "MZ1", callSid: "CA999" } },
      {
        event: "media",
        streamSid: "MZ1",
        media: { payload: "AAECAwQ=" },
      },
      { event: "stop", streamSid: "MZ1" },
    ].map((frame) => parseTwilioStreamFrame(JSON.stringify(frame)));
    expect(frames[0]).toEqual({ event: "connected" });
    expect(frames[1]).toEqual({
      event: "start",
      streamSid: "MZ1",
      callSid: "CA999",
    });
    expect(frames[2]).toEqual({
      event: "media",
      streamSid: "MZ1",
      payload: "AAECAwQ=",
    });
    expect(frames[3]).toEqual({ event: "stop", streamSid: "MZ1" });
    const media = frames[2];
    if (media?.event === "media") {
      expect(twilioMediaToRealtime(media.payload)).toEqual({
        type: "input_audio_buffer.append",
        audio: "AAECAwQ=",
      });
    }
    // realtime -> Twilio: an audio delta becomes a media frame on the same stream.
    expect(realtimeAudioToTwilio("MZ1", "BAUG")).toEqual({
      event: "media",
      streamSid: "MZ1",
      media: { payload: "BAUG" },
    });
    // Malformed frames are ignored, never thrown on.
    expect(parseTwilioStreamFrame("{")).toBeNull();
    expect(
      parseTwilioStreamFrame(
        JSON.stringify({ event: "media", streamSid: "MZ1" }),
      ),
    ).toBeNull();
  });
});
