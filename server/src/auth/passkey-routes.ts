/**
 * G39 - passkey routes and the sandbox passkey proxy.
 *
 * `/api/passkeys` (any signed-in person): list, register (two-step: challenge then verify),
 * remove. `/api/passkeys/sign-in` (unauthenticated by session): the assertion challenge/verify
 * pair a sign-in screen uses when the deployment's auth layer accepts a verified assertion.
 *
 * `/api/computers/passkey/assertion` is the sandbox proxy consumed by agent-orbo-computer's
 * passkey-store responder: a Bot's page asks for an assertion over a challenge; the owner's
 * deployment answers with one only if the caller owns the Bot and holds a registered passkey,
 * after consuming the single-use challenge it issued for that page.
 */

import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { BotAccessCheck } from "../agents/profile-policy";
import type { AuditStore } from "../audit";
import { recordAuditEvent } from "../audit";
import type { AppVariables } from "../auth/guards";
import {
  challengeFromPage,
  decodeBase64url,
  mintChallenge,
  type PasskeyStore,
  type PasskeyVerifier,
  refuseAllPasskeys,
  relyingParty,
} from "./passkeys";

const registerFinishInput = z.strictObject({
  challenge: z.string().min(1).max(500),
  name: z.string().trim().min(1).max(100).default("Passkey"),
  response: z.unknown(),
});

const assertionPageInput = z.strictObject({
  botId: z.string().trim().min(1).max(200),
  origin: z.string().trim().min(1).max(500),
  /**
   * A signed assertion response (the real verifier's `assert` input). When present the proxy
   * verifies it with the stored credential; when absent the verifier must be able to sign the
   * page's challenge itself (the injected test seam).
   */
  response: z.unknown().optional(),
  publicKey: z.strictObject({
    challenge: z.string().min(1).max(500),
    rpId: z.string().max(300).optional(),
    allowCredentials: z
      .array(
        z.strictObject({
          id: z.string().min(1).max(500),
          type: z.string().optional(),
        }),
      )
      .max(50)
      .optional(),
    timeout: z.number().optional(),
    userVerification: z.string().max(50).optional(),
  }),
});

export type PasskeyRouteDeps = {
  store: PasskeyStore;
  /** The WebAuthn verifier; absent refuses every registration/assertion. */
  verifier?: PasskeyVerifier;
  publicUrl?: string;
  auditStore?: AuditStore;
  /** Resolve a sign-in email to a user id for the challenge; absent leaves it discoverable. */
  findUserIdByEmail?: (email: string) => Promise<string | null>;
  /** Issue a session for a verified passkey sign-in. Absent refuses with 501. */
  completeSignIn?: (input: {
    userId: string;
    request: Request;
  }) => Promise<Record<string, unknown> | null>;
};

export function createPasskeyRoutes(
  deps: PasskeyRouteDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  const verifier = deps.verifier ?? refuseAllPasskeys;
  const rp = relyingParty(deps.publicUrl);

  /**
   * Sign-in step 1 (no session yet): a challenge for the account a passkey belongs to. Without
   * an email the challenge is discoverable and any registered passkey may answer it. A
   * deployment with no verifier configured refuses rather than handing out a challenge it
   * cannot check.
   */
  routes.post("/sign-in/options", async (context) => {
    if (!deps.verifier) {
      return context.json(
        { error: "Passkeys are not enabled on this deployment." },
        503,
      );
    }
    // The challenge is anonymous; the rate limiter on the auth boundary still applies.
    const body = (await context.req.json().catch(() => null)) as {
      email?: unknown;
    } | null;
    const email =
      typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const challenge = mintChallenge();
    // The challenge row's user id is filled at verify time for a discoverable challenge; a
    // named email is resolved through the injected account lookup below.
    // A discoverable challenge has no account yet; it is stored under a sign-in marker and the
    // verify step consumes it against the credential's owner.
    const userId = email
      ? await deps.findUserIdByEmail?.(email).catch(() => null)
      : null;
    const issued = await deps.store.issueChallenge({
      userId: userId ?? `sign-in:${email || "discoverable"}`,
      purpose: "assert",
      challenge,
      rpId: rp.rpId,
      origin: rp.origin,
    });
    const credentials = userId ? await deps.store.credentialsFor(userId) : [];
    return context.json({
      challenge: issued.challenge,
      rpId: rp.rpId,
      expiresAt: issued.expiresAt,
      allowCredentials: credentials.map((credential) => ({
        id: credential.credentialId,
        type: "public-key",
      })),
    });
  });

  /**
   * Sign-in step 2 (no session yet): verify the assertion and hand the verified account to the
   * deployment's auth layer through `completeSignIn`. Absent that hook the assertion is checked
   * and refused with 501 rather than issuing a session this module does not own.
   */
  routes.post("/sign-in/verify", async (context) => {
    if (!deps.verifier) {
      return context.json(
        { error: "Passkeys are not enabled on this deployment." },
        503,
      );
    }
    const body = (await context.req.json().catch(() => null)) as {
      challenge?: unknown;
      credentialId?: unknown;
      response?: unknown;
    } | null;
    if (
      typeof body?.challenge !== "string" ||
      typeof body.credentialId !== "string" ||
      !body.response ||
      typeof body.response !== "object"
    ) {
      return context.json(
        { error: "Send the challenge, credential id and response." },
        400,
      );
    }
    const credentials = await deps.store.findByCredentialId?.(
      body.credentialId,
    );
    if (!credentials) {
      return context.json(
        { error: "That passkey is not registered here." },
        404,
      );
    }
    // A sign-in challenge is issued before the credential is named, so it is consumed by the
    // challenge alone (single use, whoever it was issued for). Stores that predate the sign-in
    // lookup fall back to the per-user/marker lookup so a custom store still works.
    const consumed = deps.store.consumeSignInChallenge
      ? await deps.store.consumeSignInChallenge(body.challenge)
      : ((await deps.store.consumeChallenge({
          userId: credentials.userId,
          purpose: "assert",
          challenge: body.challenge,
        })) ??
        (await deps.store.consumeChallenge({
          userId: `sign-in:discoverable`,
          purpose: "assert",
          challenge: body.challenge,
        })));
    if (!consumed) {
      return context.json(
        {
          error: "That passkey challenge is unknown, expired or already used.",
        },
        400,
      );
    }
    const verified = await verifier.assert({
      challenge: body.challenge,
      credentialId: credentials.credentialId,
      publicKey: credentials.publicKey,
      response: body.response,
      expectedOrigin: consumed.origin,
      rpId: consumed.rpId,
    });
    if (!verified) {
      return context.json({ error: "The passkey could not be verified." }, 401);
    }
    // A stored counter that goes backwards is a cloned authenticator: refuse rather than trust it.
    // Counters of zero are authenticators that do not keep one (some passkey providers), so only a
    // non-zero stored counter can regress.
    if (credentials.counter > 0 && verified.counter < credentials.counter) {
      return context.json({ error: "The passkey could not be verified." }, 401);
    }
    // Authenticators that keep no counter report 0 on every assertion; never regress a stored one.
    await deps.store.touch(
      credentials.id,
      verified.counter > 0 ? verified.counter : credentials.counter,
    );
    const answer = deps.completeSignIn
      ? await deps.completeSignIn({
          userId: credentials.userId,
          request: context.req.raw,
        })
      : null;
    if (!answer) {
      return context.json(
        { error: "This deployment has no session issuer for passkey sign-in." },
        501,
      );
    }
    // A real session issuer returns the signed session cookie; a test seam may return JSON only.
    const setCookie = answer.setCookie;
    if (typeof setCookie === "string" && setCookie) {
      const { setCookie: _cookie, ...rest } = answer;
      return context.json({ verified: true, ...rest }, 200, {
        "set-cookie": setCookie,
      });
    }
    return context.json({ verified: true, ...answer });
  });

  const audit = async (
    context: Context<{ Variables: AppVariables }>,
    eventType: Parameters<typeof recordAuditEvent>[1]["eventType"],
    targetId: string,
    payload: Record<string, unknown>,
  ) => {
    if (!deps.auditStore) return;
    try {
      await recordAuditEvent(deps.auditStore, {
        eventType,
        targetType: "passkey",
        targetId,
        actorUserId: context.var.actor.id,
        payload,
      });
    } catch {
      // Never fatal.
    }
  };

  routes.get("/", requireUser, async (context) =>
    context.json({ passkeys: await deps.store.list(context.var.actor.id) }),
  );

  /** Step 1 of registration: issue a single-use challenge bound to this person and origin. */
  routes.post("/register/options", requireUser, async (context) => {
    const challenge = mintChallenge();
    const issued = await deps.store.issueChallenge({
      userId: context.var.actor.id,
      purpose: "register",
      challenge,
      rpId: rp.rpId,
      origin: rp.origin,
    });
    return context.json({
      challenge: issued.challenge,
      rp: { id: rp.rpId, name: "ORBO" },
      user: {
        id: Buffer.from(context.var.actor.id).toString("base64url"),
        name: context.var.actor.email,
        displayName: context.var.actor.name ?? context.var.actor.email,
      },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      timeout: 300_000,
      attestation: "none",
      expiresAt: issued.expiresAt,
    });
  });

  /** Step 2: verify the attestation against the consumed challenge and store the credential. */
  routes.post("/register", requireUser, async (context) => {
    const parsed = registerFinishInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid registration." },
        400,
      );
    }
    const challenge = await deps.store.consumeChallenge({
      userId: context.var.actor.id,
      purpose: "register",
      challenge: parsed.data.challenge,
    });
    if (!challenge) {
      return context.json(
        {
          error: "That passkey challenge is unknown, expired or already used.",
        },
        400,
      );
    }
    const verified = await verifier.register({
      challenge: parsed.data.challenge,
      response: parsed.data.response,
      expectedOrigin: challenge.origin,
      rpId: challenge.rpId,
    });
    if (!verified) {
      return context.json({ error: "The passkey could not be verified." }, 400);
    }
    const record = await deps.store.register({
      userId: context.var.actor.id,
      name: parsed.data.name,
      credentialId: verified.credentialId,
      publicKey: verified.publicKey,
      counter: verified.counter,
      transports: extractTransports(parsed.data.response),
    });
    await audit(context, "passkey.registered", record.id, {
      name: record.name,
      email: context.var.actor.email,
    });
    return context.json({ passkey: publicView(record) }, 201);
  });

  routes.delete("/:id", requireUser, async (context) => {
    const id = context.req.param("id");
    const removed = await deps.store.remove(context.var.actor.id, id);
    if (!removed)
      return context.json({ error: "That passkey was not found." }, 404);
    await audit(context, "passkey.removed", id, {
      email: context.var.actor.email,
    });
    return context.json({ removed: true });
  });

  return routes;
}

function publicView(record: {
  id: string;
  name: string;
  credentialId: string;
  transports: string[];
  createdAt: string;
  lastUsedAt: string | null;
}) {
  return {
    id: record.id,
    name: record.name,
    credentialId: record.credentialId,
    transports: record.transports,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
  };
}

function extractTransports(response: unknown): string[] {
  const value = (response as { transports?: unknown } | null)?.transports;
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .slice(0, 8);
}

/**
 * The sandbox passkey proxy. Mounted at `/api/computers/passkey` and called by the computer's
 * passkey-store responder. The Bot's page has no authenticator; the owner's deployment signs the
 * page's challenge with a registered credential after the WebAuthn verifier accepts it.
 */
export function createPasskeyProxyRoutes(
  deps: PasskeyRouteDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  canUseBot: BotAccessCheck,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  const verifier = deps.verifier ?? refuseAllPasskeys;

  routes.post("/assertion", requireUser, async (context) => {
    const parsed = assertionPageInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        {
          error:
            parsed.error.issues[0]?.message ??
            "A page passkey assertion request is required.",
        },
        400,
      );
    }
    const actor = context.var.actor;
    if (!(await canUseBot(actor, parsed.data.botId))) {
      return context.json({ error: "That Bot is not yours to act for." }, 403);
    }
    const challenge = challengeFromPage(parsed.data.publicKey.challenge);
    if (!challenge) {
      return context.json(
        { error: "The page sent a malformed challenge." },
        400,
      );
    }
    const allowed = parsed.data.publicKey.allowCredentials?.map(
      (entry) => entry.id,
    );
    const credentials = await deps.store.credentialsFor(actor.id, allowed);
    if (credentials.length === 0) {
      return context.json(
        { error: "No passkey is registered for this account." },
        404,
      );
    }
    const origin = parsed.data.origin;
    const rpId = parsed.data.publicKey.rpId ?? relyingParty(origin).rpId;
    // The page's challenge was not minted here, so bind it to the owner for a single assertion.
    await deps.store.issueChallenge({
      userId: actor.id,
      purpose: "assert",
      challenge,
      rpId,
      origin,
    });
    const consumed = await deps.store.consumeChallenge({
      userId: actor.id,
      purpose: "assert",
      challenge,
    });
    if (!consumed) {
      return context.json(
        { error: "That passkey challenge was already used." },
        409,
      );
    }
    let lastFailure: 403 | 501 = 403;
    for (const credential of credentials) {
      const verified = await verifier.assert({
        challenge,
        credentialId: credential.credentialId,
        publicKey: credential.publicKey,
        // A signed assertion response when the caller supplies one; otherwise the page's options
        // (a signing-capable verifier answers with the assertion over them).
        response: parsed.data.response ?? parsed.data.publicKey,
        expectedOrigin: consumed.origin,
        rpId: consumed.rpId,
      });
      if (!verified) continue;
      if (!verified.assertion) {
        // The proof held but the verifier cannot produce the assertion the page needs; a
        // signing-capable verifier (or a supplied assertion) is what answers a page.
        if (verifier.sign && parsed.data.response === undefined) {
          const signed = await verifier.sign({
            challenge,
            credentialId: credential.credentialId,
            publicKey: credential.publicKey,
            origin: consumed.origin,
            rpId: consumed.rpId,
          });
          if (signed) {
            await deps.store.touch(credential.id, verified.counter);
            await writePasskeyAudit(
              deps.auditStore,
              actor.id,
              "passkey.assertion_served",
              credential.id,
              { botId: parsed.data.botId, origin },
            );
            return context.json(signed);
          }
        }
        lastFailure = 501;
        continue;
      }
      await deps.store.touch(credential.id, verified.counter);
      await writePasskeyAudit(
        deps.auditStore,
        actor.id,
        "passkey.assertion_served",
        credential.id,
        { botId: parsed.data.botId, origin },
      );
      return context.json(verified.assertion);
    }
    return context.json(
      {
        error:
          lastFailure === 501
            ? "This deployment's passkey verifier cannot produce assertions."
            : "No registered passkey could sign that challenge.",
      },
      lastFailure,
    );
  });

  return routes;
}

/** One audit write for a passkey event; never fatal, matching every other trail write here. */
async function writePasskeyAudit(
  auditStore: AuditStore | undefined,
  actorUserId: string,
  eventType: Parameters<typeof recordAuditEvent>[1]["eventType"],
  targetId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!auditStore) return;
  try {
    await recordAuditEvent(auditStore, {
      eventType,
      targetType: "passkey",
      targetId,
      actorUserId,
      payload,
    });
  } catch {
    // Never fatal: the assertion is already decided.
  }
}

export { decodeBase64url };
