import { expoClient } from "@better-auth/expo/client";
import { ssoClient } from "@better-auth/sso/client";
import { createAuthClient } from "better-auth/react";
import * as SecureStore from "expo-secure-store";

const configured = process.env.EXPO_PUBLIC_SERVER_URL;
if (!configured)
  throw new Error(
    "Set EXPO_PUBLIC_SERVER_URL to your ORBO deployment before building the native app.",
  );
const endpoint = new URL(configured);
if (
  endpoint.protocol !== "https:" &&
  !(__DEV__ && endpoint.protocol === "http:")
)
  throw new Error("ORBO native sign-in requires HTTPS.");
if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
  throw new Error(
    "Use the public deployment URL without credentials or query parameters.",
  );
export const serverUrl = endpoint.origin;
export const authClient = createAuthClient({
  baseURL: serverUrl,
  plugins: [
    expoClient({
      scheme: "orbo",
      storagePrefix: `orbo-${endpoint.host.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
      storage: SecureStore,
    }),
    ssoClient(),
  ],
});
export type MobileAuthProvider = "google" | "microsoft" | "okta" | "apple";
export async function signIn(provider: MobileAuthProvider) {
  const result = await authClient.signIn.social({
    provider: provider as "google",
    callbackURL: "orbo://",
  });
  if (result.error)
    throw new Error(result.error.message ?? "Could not sign in.");
}
/**
 * G39: passkey sign-in on the native app is offered by the OS browser / platform authenticator
 * rather than a React Native sheet; the web sign-in screen carries the passkey button and the
 * `/api/passkeys` routes. Kept as a capability flag so the screen can say whether to offer it.
 */
export function passkeySignInSupported(): boolean {
  return typeof globalThis.crypto?.subtle !== "undefined";
}
export async function signInEnterprise(email: string) {
  const result = await authClient.signIn.sso({
    email,
    callbackURL: "orbo://",
  });
  if (result.error)
    throw new Error(
      result.error.message ?? "Could not sign in to your organization.",
    );
}
