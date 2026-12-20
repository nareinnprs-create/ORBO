import { ssoClient } from "@better-auth/sso/client";
import { createAuthClient } from "better-auth/react";
import type { AuthProviderId } from "./queries";

export const authClient = createAuthClient({ plugins: [ssoClient()] });

/** What each provider is called on the button, since none of them are called by their id. */
const PROVIDER_NAMES: Record<AuthProviderId, string> = {
  google: "Google",
  microsoft: "Microsoft",
  okta: "Okta",
  apple: "Apple",
};

export function providerName(provider: AuthProviderId): string {
  return PROVIDER_NAMES[provider];
}

/** What a sign-in attempt came back with, which is either nothing or a reason. */
type SocialResult = { error?: { message?: string } | null };

/**
 * Start sign-in with one provider.
 *
 * One call for all three, including Okta. Okta is served by the generic OAuth plugin rather than as
 * a named provider, but the plugin registers under a provider id like any other, so the browser does
 * not need to know which kind it is asking for. Keeping that distinction on the server is the point:
 * a deployment can gain a provider without the app being rebuilt.
 *
 * `start` is injectable because Better Auth's client is a proxy, so a test cannot replace the method
 * on it. Named so it cannot shadow anything it defaults to.
 */
export async function signInWith(
  provider: AuthProviderId,
  start: (input: {
    provider: string;
    callbackURL: string;
  }) => Promise<SocialResult> = (input) =>
    authClient.signIn.social(input as never) as Promise<SocialResult>,
) {
  const result = await start({
    provider,
    callbackURL: window.location.origin,
  });

  if (result.error) {
    // Naming the provider matters more with three buttons than it did with one: "Could not start
    // sign-in" leaves somebody looking at three of them with no idea which one refused.
    throw new Error(
      result.error.message ||
        `Could not start ${providerName(provider)} sign-in.`,
    );
  }
}

/**
 * Start sign-in through whichever identity provider covers this address.
 *
 * The email is not a credential here and no password is asked for: only the part after the @ is
 * used, to decide which registered provider to hand somebody to. A company with two IdPs mid-merger
 * has two domains, and this is how somebody reaches theirs without being asked which one they are.
 *
 * Injectable for the same reason as `signInWith`: the Better Auth client is a proxy.
 */
/**
 * G39: passkey sign-in. The server issues a challenge for this email (or a discoverable one with
 * no email); the browser's WebAuthn API signs it; the signed assertion goes back to the server.
 * The deployment's auth layer decides whether a verified assertion becomes a session.
 */
export async function signInWithPasskey(email?: string): Promise<void> {
  const optionsResponse = await fetch("/api/passkeys/sign-in/options", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(email ? { email } : {}),
  });
  if (!optionsResponse.ok) {
    const body = (await optionsResponse.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new Error(
      body?.error ?? "Passkeys are not available on this deployment.",
    );
  }
  const options = (await optionsResponse.json()) as {
    challenge: string;
    rpId: string;
    allowCredentials?: { id: string; type: string }[];
  };
  const toBytes = (value: string) =>
    Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
      c.charCodeAt(0),
    );
  const toBase64url = (buffer: ArrayBuffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  };
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: toBytes(options.challenge),
      rpId: options.rpId,
      ...(options.allowCredentials?.length
        ? {
            allowCredentials: options.allowCredentials.map((entry) => ({
              id: toBytes(entry.id),
              type: "public-key" as const,
            })),
          }
        : {}),
      timeout: 60_000,
      userVerification: "preferred",
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was chosen.");
  const assertion = credential.response as AuthenticatorAssertionResponse;
  const verify = await fetch("/api/passkeys/sign-in/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      challenge: options.challenge,
      credentialId: toBase64url(credential.rawId),
      response: {
        authenticatorData: toBase64url(assertion.authenticatorData),
        clientDataJSON: toBase64url(assertion.clientDataJSON),
        signature: toBase64url(assertion.signature),
        ...(assertion.userHandle
          ? { userHandle: toBase64url(assertion.userHandle) }
          : {}),
      },
    }),
  });
  if (!verify.ok) {
    const body = (await verify.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new Error(body?.error ?? "The passkey could not be verified.");
  }
}

export async function signInWithEmailDomain(
  email: string,
  start: (input: {
    email: string;
    callbackURL: string;
  }) => Promise<SocialResult> = (input) =>
    (
      authClient as unknown as {
        signIn: { sso: (i: unknown) => Promise<SocialResult> };
      }
    ).signIn.sso(input),
) {
  const result = await start({ email, callbackURL: window.location.origin });

  if (result.error) {
    throw new Error(
      result.error.message ||
        "No identity provider is registered for that address.",
    );
  }
}
