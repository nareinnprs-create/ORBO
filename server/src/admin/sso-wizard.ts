/**
 * The org SSO wizard's server side: what the admin UI needs to register an identity provider.
 *
 * Registration itself stays where it was: `POST /api/auth/sso/register`, handled by Better Auth's
 * SSO plugin, admin-guarded and audited in app.ts. This route never parses metadata or writes
 * `sso_providers` — it only validates the wizard's form, forwards the body to that same route with
 * the caller's own headers (cookie, origin), and answers with a clear contract:
 *
 * - 200 `{ registered: true, provider: { providerId, domain, protocol } }`
 * - 400 `{ error }` when the form is incomplete or malformed (nothing is sent upstream)
 * - 502 `{ error }` when Better Auth refused the metadata or could not be reached; its message is
 *   passed through so the wizard can show why.
 *
 * Secrets (a client secret, a signing certificate in metadata) pass through to Better Auth only;
 * this module never stores or logs them.
 */
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { type AppVariables, requireAdmin } from "../auth/guards";

const httpsOrHttp = z.string().trim().url().max(2_000);

const base = {
  providerId: z.string().trim().min(1).max(100),
  domain: z.string().trim().min(1).max(253),
  issuer: httpsOrHttp,
};

const wizardInput = z.discriminatedUnion("protocol", [
  z.strictObject({
    protocol: z.literal("saml"),
    ...base,
    entryPoint: httpsOrHttp,
    metadata: z.string().trim().min(1).max(200_000),
  }),
  z.strictObject({
    protocol: z.literal("oidc"),
    ...base,
    clientId: z.string().trim().min(1).max(500),
    clientSecret: z.string().trim().min(1).max(5_000),
  }),
]);

export type SsoWizardInput = z.infer<typeof wizardInput>;

/** The body Better Auth's `/sso/register` expects, built exactly as the app's own mutation does. */
export function wizardRegisterBody(input: SsoWizardInput) {
  const common = {
    providerId: input.providerId,
    issuer: input.issuer,
    domain: input.domain,
  };
  if (input.protocol === "saml") {
    return {
      ...common,
      samlConfig: {
        entryPoint: input.entryPoint,
        idpMetadata: { metadata: input.metadata },
      },
    };
  }
  return {
    ...common,
    oidcConfig: {
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      discoveryEndpoint: `${input.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
    },
  };
}

type RegisterForward = (request: Request) => Promise<Response>;

export function createSsoWizardRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  register: RegisterForward,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);

  routes.post("/register", async (context: Context) => {
    const denied = requireAdmin(context);
    if (denied) {
      return denied;
    }
    if (context.var.actor.role !== "admin") {
      return context.json(
        { error: "Only an administrator may register an identity provider." },
        403,
      );
    }
    const parsed = wizardInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        {
          error:
            parsed.error.issues[0]?.message ??
            "Fill in the provider details first.",
        },
        400,
      );
    }
    const input = parsed.data;
    const upstream = await register(
      new Request(new URL("/api/auth/sso/register", context.req.url), {
        method: "POST",
        headers: context.req.raw.headers,
        body: JSON.stringify(wizardRegisterBody(input)),
      }),
    ).catch(() => null);
    if (!upstream) {
      return context.json(
        { error: "The identity provider could not be reached." },
        502,
      );
    }
    const answer = (await upstream.json().catch(() => null)) as {
      message?: string;
      error?: string;
    } | null;
    if (!upstream.ok) {
      return context.json(
        {
          error:
            answer?.message ??
            answer?.error ??
            "The identity provider refused the registration.",
        },
        502,
      );
    }
    return context.json({
      registered: true,
      provider: {
        providerId: input.providerId,
        domain: input.domain,
        protocol: input.protocol,
      },
    });
  });

  return routes;
}
