/**
 * Outbound phone calls for Bots (G25): Twilio Voice, the same account the SMS transport uses.
 *
 * CONFIGURED MEANS ALL THREE: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_CALL_FROM`
 * (an E.164 number or a TwiML Bin / Twilio number the account owns). Any one without the rest is a
 * half-set-up deployment and the transport is disabled, the same fail-closed rule the SES sender
 * follows.
 *
 * THE CALL IS PLACED, NOT SPOKEN. Twilio's `Calls` endpoint dials the `To` number from `From` and
 * runs `Url` (or `Twiml`) when the person answers. Without a per-deployment TwiML URL the call says
 * nothing useful, so `twimlUrl` is required; the default is a TwiML document built here that reads
 * the message with `<Say>`. The message text is passed in the TwiML body, never in the URL.
 *
 * E.164 ONLY: Twilio wants `+` and digits; a number that does not parse is refused before the
 * network, because a mistyped number is a call to a stranger.
 */
import type { ProviderFetch } from "../delivery/types";

export type PhoneConfig = {
  accountSid: string;
  authToken: string;
  /** The verified caller id: an E.164 number or a Twilio number owned by the account. */
  from: string;
};

export function phoneConfigFromEnv(
  env: Record<string, string | undefined>,
): PhoneConfig | null {
  const sid = env.TWILIO_ACCOUNT_SID?.trim() ?? "";
  const token = env.TWILIO_AUTH_TOKEN?.trim() ?? "";
  const from = env.TWILIO_CALL_FROM?.trim() ?? "";
  return sid && token && from
    ? { accountSid: sid, authToken: token, from }
    : null;
}

/** One outbound call: one E.164 number, a short spoken message. */
export type OutgoingCall = {
  to: string;
  /** What the Bot should say when the person answers. Spoken by Twilio `<Say>`. */
  message: string;
};

export class PhoneCallError extends Error {
  override name = "PhoneCallError";
  constructor(
    readonly uncertain: boolean,
    message: string,
  ) {
    super(message);
  }
}

export type PhoneCaller = {
  config: PhoneConfig;
  call(
    call: OutgoingCall,
  ): Promise<{ id: string | null; status: string | null }>;
};

/** E.164: `+`, a non-zero country digit, up to 15 digits total. */
export function parsePhoneNumber(raw: string): string | null {
  const value = raw.replace(/[\s().-]/g, "");
  return /^\+[1-9]\d{6,14}$/.test(value) ? value : null;
}

/** The TwiML document a default call runs: says the message, then hangs up. */
export function callTwiml(spoken: string): string {
  const escapeXml = (text: string) =>
    text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(spoken)}</Say><Hangup/></Response>`;
}

export function createPhoneCaller(
  config: PhoneConfig,
  fetchImpl: ProviderFetch = fetch,
): PhoneCaller {
  return {
    config,
    async call(call) {
      const to = parsePhoneNumber(call.to);
      if (!to) {
        throw new PhoneCallError(
          false,
          `"${call.to}" is not a phone number in E.164 form.`,
        );
      }
      const message = call.message.trim();
      if (!message) {
        throw new PhoneCallError(false, "The call message is empty.");
      }
      const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}/Calls.json`;
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          headers: {
            authorization: `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString("base64")}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            To: to,
            From: config.from,
            Twiml: callTwiml(message),
          }).toString(),
        });
      } catch {
        // A network failure after the request may or may not have been accepted: uncertain.
        throw new PhoneCallError(
          true,
          "Twilio could not be reached to place the call.",
        );
      }
      const body = (await response.json().catch(() => null)) as {
        sid?: unknown;
        status?: unknown;
        message?: unknown;
      } | null;
      if (!response.ok) {
        const detail =
          typeof body?.message === "string"
            ? body.message
            : `HTTP ${response.status}`;
        // 5xx leaves the call uncertain; 4xx is Twilio refusing this request (bad number, unverified
        // caller id) and will refuse a retry identically.
        throw new PhoneCallError(
          response.status >= 500,
          `Twilio refused the call (${detail}).`,
        );
      }
      return {
        id: typeof body?.sid === "string" ? body.sid : null,
        status: typeof body?.status === "string" ? body.status : null,
      };
    },
  };
}
