import { describe, expect, test } from "bun:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createPasskeySessionIssuer } from "../src/auth";

/**
 * G39: the passkey session issuer mints a real Better Auth session (row + signed cookie) that
 * Better Auth's own `getSession` accepts. Uses the memory adapter, so no database is needed.
 */
describe("G39 passkey session issuer", () => {
  const origin = "http://localhost:39100";
  const auth = betterAuth({
    baseURL: origin,
    secret: "a-fixed-test-fixture-secret-at-least-32-characters",
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
    }),
    emailAndPassword: { enabled: true },
  });

  test("issues a session cookie Better Auth accepts for the user", async () => {
    const signup = await auth.api.signUpEmail({
      body: {
        email: `passkey-${crypto.randomUUID()}@example.com`,
        password: "test-fixture-password",
        name: "Passkey Person",
      },
      asResponse: true,
    });
    const created = (await signup.json()) as { user: { id: string } };
    const issuer = createPasskeySessionIssuer(auth);
    const issued = await issuer({
      userId: created.user.id,
      request: new Request(origin),
    });
    expect(issued).not.toBeNull();
    expect(issued?.session.userId).toBe(created.user.id);
    expect(issued?.setCookie).toContain("better-auth.session_token=");

    // The cookie alone authenticates a session, the same way requireUser reads it.
    const cookie = issued?.setCookie.split(";")[0] ?? "";
    const session = await auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    expect(session?.user.id).toBe(created.user.id);
    expect(session?.user.email).toContain("passkey-");
  });
});
