import { client } from "@/lib/client";

/**
 * G32 - phone voice client: place an outbound Twilio call from the app and read back the call's
 * state. The server route (`/api/voice/phone`) is guarded when unavailable — `GET /config` answers
 * `{ configured: false }`, and the UI offers the phone option only when `configured` is true.
 */

export type PhoneCall = {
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

export type PhoneVoiceConfig = {
  configured: boolean;
  realtime: boolean;
  twilio: boolean;
};

export const phoneVoiceConfigQueryOptions = () => ({
  queryKey: ["voice", "phone", "config"] as const,
  queryFn: async (): Promise<PhoneVoiceConfig> => {
    const response = await client("/api/voice/phone/config", {
      fallback: "Could not load phone voice settings",
    });
    return (await response.json()) as PhoneVoiceConfig;
  },
  staleTime: Number.POSITIVE_INFINITY,
});

export const phoneCallsQueryOptions = () => ({
  queryKey: ["voice", "phone", "calls"] as const,
  queryFn: async (): Promise<PhoneCall[]> => {
    const response = await client("/api/voice/phone/calls", {
      fallback: "Could not load phone calls",
    });
    return ((await response.json()) as { calls: PhoneCall[] }).calls;
  },
  refetchInterval: 15_000,
});

/** Place one call to an E.164 number as one of the person's Bots. */
export const placePhoneCall = async (input: {
  to: string;
  agentId: string;
}): Promise<PhoneCall> => {
  const response = await client("/api/voice/phone/calls", {
    method: "POST",
    headers: { "x-orbo-voice": "1" },
    body: input,
    fallback: "Could not place the call",
  });
  return ((await response.json()) as { call: PhoneCall }).call;
};
