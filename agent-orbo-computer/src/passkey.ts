/**
 * G9 - WebAuthn / passkey proxy.
 *
 * A headless Bot browser has no authenticator, so a site that offers "Sign in with a passkey" is a
 * dead end. This module is the proxy: it asks the server-side owner for an assertion over the
 * challenge the page handed to `navigator.credentials.get()`, and returns it to the page in the
 * shape WebAuthn expects. The private key never leaves the owner's authenticator; only the signed
 * assertion travels, and it is single-use because it is bound to the challenge hash.
 *
 * The page-side shim is injected before any script runs (`addInitScript`) and talks to the native
 * binding the computer exposes on `window.__orboPasskey`. This file is the Playwright-free half:
 * the request/response validation, so the proxy can be tested without a browser.
 */

export type PasskeyAssertionRequest = {
  /** The WebAuthn publicKey options the page passed, JSON-serialised by the shim. */
  publicKey: {
    challenge: string;
    rpId?: string;
    allowCredentials?: { id: string; type?: string }[];
    timeout?: number;
    userVerification?: string;
  };
  /** Where the request came from, for the audit trail. */
  origin: string;
};

export type PasskeyAssertion = {
  id: string;
  rawId: string;
  type: "public-key";
  response: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    userHandle?: string | null;
  };
};

export type PasskeyProxy = (
  request: PasskeyAssertionRequest,
) => Promise<PasskeyAssertion | null>;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function isBase64(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && BASE64.test(value);
}

/** The challenge and rpId are the only fields a page controls; both must be well-formed. */
export function parsePasskeyRequest(
  value: unknown,
  origin: string,
): PasskeyAssertionRequest | null {
  if (!value || typeof value !== "object") return null;
  const publicKey = (value as { publicKey?: unknown }).publicKey;
  if (!publicKey || typeof publicKey !== "object") return null;
  const key = publicKey as Record<string, unknown>;
  if (!isBase64(key.challenge)) return null;
  if (key.rpId !== undefined && (typeof key.rpId !== "string" || !key.rpId))
    return null;
  if (key.timeout !== undefined && typeof key.timeout !== "number") return null;
  return {
    publicKey: {
      challenge: key.challenge,
      ...(typeof key.rpId === "string" ? { rpId: key.rpId } : {}),
      ...(Array.isArray(key.allowCredentials)
        ? {
            allowCredentials: key.allowCredentials
              .filter(
                (entry): entry is { id: string; type?: string } =>
                  !!entry &&
                  typeof entry === "object" &&
                  typeof (entry as { id?: unknown }).id === "string",
              )
              .map((entry) => ({ id: entry.id })),
          }
        : {}),
      ...(typeof key.timeout === "number" ? { timeout: key.timeout } : {}),
      ...(typeof key.userVerification === "string"
        ? { userVerification: key.userVerification }
        : {}),
    },
    origin,
  };
}

/**
 * The shim a Bot's page sees. It replaces `navigator.credentials.get` for public-key requests,
 * forwards the challenge to the computer's passkey endpoint, and rebuilds the `PublicKeyCredential`
 * the page's own script expects. Written as a string so it can go straight into `addInitScript`.
 */
export const PASSKEY_SHIM = `(() => {
  if (!navigator.credentials || typeof navigator.credentials.get !== "function") return;
  const original = navigator.credentials.get.bind(navigator.credentials);
  const decode = (value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  navigator.credentials.get = async (options) => {
    if (!options || !options.publicKey) return original(options);
    const publicKey = options.publicKey;
    const encode = (buffer) => {
      const bytes = new Uint8Array(buffer);
      let text = "";
      for (const byte of bytes) text += String.fromCharCode(byte);
      return btoa(text);
    };
    const payload = {
      publicKey: {
        challenge: encode(publicKey.challenge),
        ...(publicKey.rpId ? { rpId: publicKey.rpId } : {}),
        ...(publicKey.timeout ? { timeout: publicKey.timeout } : {}),
        ...(publicKey.userVerification ? { userVerification: publicKey.userVerification } : {}),
        ...(publicKey.allowCredentials
          ? { allowCredentials: publicKey.allowCredentials.map((c) => ({ id: encode(c.id) })) }
          : {}),
      },
    };
    const response = await fetch("/passkey/assertion", {
      // The shim lives in the Bot's browser; this route is on the computer itself.
      credentials: "omit",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new DOMException("The passkey could not be used.", "NotAllowedError");
    const assertion = await response.json();
    return {
      id: assertion.id,
      rawId: decode(assertion.rawId),
      type: "public-key",
      authenticatorAttachment: "cross-platform",
      response: {
        authenticatorData: decode(assertion.response.authenticatorData),
        clientDataJSON: decode(assertion.response.clientDataJSON),
        signature: decode(assertion.response.signature),
        userHandle: assertion.response.userHandle ? decode(assertion.response.userHandle) : null,
      },
      getClientExtensionResults: () => ({}),
    };
  };
})();`;

/** A passkey assertion is only accepted when every WebAuthn field the page needs is present. */
export function parsePasskeyAssertion(value: unknown): PasskeyAssertion | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const response = record.response;
  if (!response || typeof response !== "object") return null;
  const r = response as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    !record.id ||
    typeof record.rawId !== "string" ||
    !record.rawId ||
    !isBase64(r.authenticatorData) ||
    !isBase64(r.clientDataJSON) ||
    !isBase64(r.signature)
  )
    return null;
  return {
    id: record.id,
    rawId: record.rawId,
    type: "public-key",
    response: {
      authenticatorData: r.authenticatorData,
      clientDataJSON: r.clientDataJSON,
      signature: r.signature,
      ...(typeof r.userHandle === "string" ? { userHandle: r.userHandle } : {}),
    },
  };
}
