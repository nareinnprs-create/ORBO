# Realtime call verification harness (G35)

The offline half of live-voice verification. It drives the whole call lifecycle with **mocked
transports** — no network, no real WebRTC, no real Twilio — so a change to the provider seam, the
routes or the phone relay is caught by `bun test` long before anyone dials a real call.

## What it covers

| Layer | Test file | What is mocked | What is asserted |
| --- | --- | --- | --- |
| Server provider seam (WebRTC) | `tests/realtime-call-harness.test.ts` | `fetch` via `createVoiceProvider(config, transport)` | multipart SDP offer + realtime `session` body, `Authorization: Bearer`, the SDP answer, 429/network/non-SDP refusals as fixed `VoiceError`s |
| Server provider seam (WebSocket / xAI) | same | `fetch` | `client_secrets` mint, the `wss://api.x.ai/v1/realtime?model=…` URL, the returned `session` (pcm 24 kHz, server VAD), refused echoed/expired secrets |
| Voice routes | same | a fake `VoiceProvider` | `GET /config`; `POST /calls` for both transports; refusal order: CSRF header → JSON → SDP shape → channel → single-agent; `Cache-Control: no-store`; 502 on provider failure; 504 on abort/timeout |
| Twilio phone relay | same | `createPhoneVoiceProvider(twilio, realtime, transport)` + hand-written Media Streams frames | REST call create (`To`/`From`/`Url`/`StatusCallback`), `connected`/`start`/`media`/`stop` frame parsing, `twilioMediaToRealtime` / `realtimeAudioToTwilio`, malformed frames ignored |

Existing offline suites complement it:

- `server/tests/voice-provider.test.ts` — provider request/answer shapes and refusals.
- `server/tests/voice-routes.test.ts` — route guards, rate limiting, concurrency slots.
- `server/tests/voice.test.ts` — the in-memory `VoiceService` with an injected realtime transport.
- `server/tests/voice-session-*.test.ts` — transcript save/list/summarize.
- `app/tests/voice-*.test.ts`, `app/tests/use-voice*.test.ts` — client session/outbox/archive/context.

Run:

```pwsh
bun test tests/realtime-call-harness.test.ts
bun test server/tests/voice-provider.test.ts server/tests/voice-routes.test.ts server/tests/voice.test.ts
```

## Live checklist (not automated)

The harness proves the wiring; it cannot prove a vendor's live service. For a real deployment:

1. **WebRTC (OpenAI Realtime)** — set `VOICE_PROVIDER=openai-realtime`, `VOICE_MODEL`,
   `VOICE_API_KEY`; `GET /api/capabilities` reports `voice: true`; `GET /api/voice/config`
   reports `transport: "webrtc"`. Open a channel, start a call, confirm audio both ways, mute,
   barge-in, hang-up and that a voice session appears in the channel history.
2. **WebSocket (xAI Realtime)** — `VOICE_PROVIDER=xai-realtime`; confirm the `wss://` connect,
   `session.update` is acknowledged (`session.updated`), audio plays and truncation works on
   interruption.
3. **Phone (Twilio)** — set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VOICE_FROM` (a
   voice-capable number), `ORBO_PUBLIC_URL`; place a call from the app; confirm Twilio fetches
   `/api/voice/phone/twiml`, the status callback is accepted (signed), and the call row moves
   `queued → ringing → in-progress → completed`.
4. **TTS (speak replies)** — set `ORBO_TTS_API_KEY` (+ optional `ORBO_TTS_MODEL`, `ORBO_TTS_VOICE`,
   `ORBO_TTS_FORMAT`, `ORBO_TTS_BASE_URL`); `GET /api/capabilities` reports `tts: true`; the Speak
   button appears under the last answer and plays audio.

See `docs/planning/live-verification-checklist.md` for the wider deployment checklist.
