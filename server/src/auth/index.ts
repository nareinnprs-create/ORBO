import { createHmac } from "node:crypto";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { electron } from "@better-auth/electron";
import { expo } from "@better-auth/expo";
import { scim } from "@better-auth/scim";
import { sso } from "@better-auth/sso";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { genericOAuth, okta } from "better-auth/plugins";
import { eq, sql } from "drizzle-orm";
import { createGovernanceStore } from "../admin/governance-store";
import { decideJoin, parseAllowedEmails } from "../admin/join";
import { createEnterpriseStore } from "../admin/settings-store";
import type { AuditEventInput, AuditStore } from "../audit";
import { recordAuditEvent } from "../audit";
import type { DeploymentConfig } from "../config";
import type { Database } from "../db/client";
import {
  accounts,
  scimConnectionBindings,
  scimGroupMembers,
  scimGroups,
  scimIdentityTombstones,
  scimProjectionGrants,
  scimSubjects,
  scimUsers,
  sessions,
  ssoProviders,
  users,
  verifications,
} from "../db/schema";
import { DOMAIN_REFUSAL_MESSAGE, emailDomainAllowed } from "./email-domain";
import { encryptSsoConfig } from "./encrypt-sso-config";
import { applyConfiguredAdmin, isConfiguredAdmin, seedRole } from "./roles";
import { recordProvisioned, scimOptions } from "./scim";

/** What a person sees when SSO is required and they tried another way in. */
/** The native app's custom scheme (mobile/app.config.ts). */
/** D16: `orbo:` is canonical; accept legacy `orbomobile:` for one release. */
const NATIVE_APP_ORIGIN = "orbo://";
const LEGACY_NATIVE_APP_ORIGIN = "orbomobile://";

export const SSO_REQUIRED_MESSAGE =
  "This deployment requires signing in through your company's identity provider. Enter your work email to continue.";

/**
 * SSO-required mode, decided on every sign-in, account link and account creation.
 *
 * Better Auth's `validateUserInfo` is told how the identity arrived (`oauth` for Google, Microsoft
 * and Okta-by-OAuth; `sso-oidc` / `sso-saml` for a registered enterprise provider; `scim` for a
 * directory). While `sso_required` is on, only the last three are admitted.
 *
 * BREAK-GLASS: an address in INITIAL_ADMIN_EMAILS may still sign in another way, so a broken or
 * misconfigured identity provider cannot lock every administrator out. Each such sign-in is written
 * as `session.break_glass`. Fails closed: settings that cannot be read refuse the sign-in.
 */
export async function decideSignInMethod(input: {
  method: string;
  email: string | undefined;
  ssoRequired: () => Promise<boolean>;
  initialAdminEmails: readonly string[];
}): Promise<"allow" | "break_glass" | "refuse"> {
  if (["sso-oidc", "sso-saml", "scim"].includes(input.method)) return "allow";
  let required: boolean;
  try {
    required = await input.ssoRequired();
  } catch {
    required = true;
  }
  if (!required) return "allow";
  if (input.email && isConfiguredAdmin(input.email, input.initialAdminEmails)) {
    return "break_glass";
  }
  return "refuse";
}

/**
 * Write a row about a sign-in, and never let the writing of it stop one.
 *
 * These run inside Better Auth's own hooks, where a thrown error becomes a refused sign-in. A trail
 * that is briefly unavailable must not lock everybody out of the deployment, so the failure is
 * logged where an operator will see it and the sign-in continues.
 */
async function record(
  auditStore: AuditStore | undefined,
  event: AuditEventInput,
): Promise<void> {
  if (!auditStore) return;
  try {
    await recordAuditEvent(auditStore, event);
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "sign-in-audit-write-failed",
        eventType: event.eventType,
        error: String(error),
      }),
    );
  }
}

export async function stampSignIn(
  database: Database,
  userId: string,
  at: Date,
): Promise<void> {
  try {
    await database
      .update(users)
      .set({
        lastSignedInAt: sql`greatest(coalesce(${users.lastSignedInAt}, ${at}), ${at})`,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "sign-in-stamp-write-failed",
        userId,
        error: String(error),
      }),
    );
  }
}

/**
 * An address for somebody arriving from Entra, whatever claim it turned up in.
 *
 * Entra does not always send `email`. Microsoft return it only when the profile carries an email
 * attribute, and for a multi-tenant application optional claims may not arrive at all, because an
 * external user's token is minted by their own tenant and does not inherit this application's claim
 * configuration. `common`, the default tenant here, is multi-tenant.
 *
 * Better Auth maps `email` straight through with no fallback, so on those deployments it is
 * undefined. That matters more here than in most products: every authorization decision ORBO
 * makes about a person is keyed on their address. `INITIAL_ADMIN_EMAILS`, the role, the deny list
 * and the People screen all read it, so an absent address is not a cosmetic gap. Somebody would
 * sign in successfully, match no administrator, and land as a plain user with nothing on any screen
 * explaining why.
 *
 * `upn` first because it is the directory's own name for the account, then `preferred_username`,
 * which the OIDC spec explicitly does not promise is an address but which Entra populates with the
 * UPN in practice. Returning nothing when neither is present is deliberate: Better Auth then
 * refuses the sign-in, and being refused is a far better answer than being quietly admitted as
 * somebody the deployment cannot recognise.
 */
export function mapEntraProfile(profile: Record<string, unknown>) {
  const claim = (name: string) => {
    const value = profile[name];
    return typeof value === "string" && value.includes("@") ? value : undefined;
  };

  const email = claim("email") ?? claim("upn") ?? claim("preferred_username");
  if (!email) {
    console.error(
      JSON.stringify({
        type: "entra-profile-missing-email",
        note: "Entra returned no email, upn or preferred_username claim, so this person cannot be identified. Add `email` as an optional claim on the app registration, or use a single-tenant MICROSOFT_OAUTH_TENANT_ID.",
        claims: Object.keys(profile),
      }),
    );
    return {};
  }

  return { email };
}

/**
 * How long a signed-in session lasts, in better-auth's own units.
 *
 * better-auth takes `session.expiresIn` and `session.updateAge` in SECONDS — verified against the
 * installed version's declarations (`@better-auth/core` init-options: `expiresIn` default
 * 60 * 60 * 24 * 7, `updateAge` default 60 * 60 * 24, where 0 renews the session on every use) and
 * its `create-context.mjs`, which reads both directly. The deployment writes days; the translation
 * happens here and only here, so the two unit systems never share a line elsewhere.
 *
 * `updateAgeSeconds` absent keeps the library's own 1-day cadence rather than naming a default here
 * that could drift from the library's.
 */
export function sessionOptions(config: DeploymentConfig) {
  return {
    expiresIn: config.session.expiresInDays * 24 * 60 * 60,
    ...(config.session.updateAgeSeconds !== undefined
      ? { updateAge: config.session.updateAgeSeconds }
      : {}),
  };
}

/**
 * The session-issuer seam a verified passkey assertion hands to (G39): `completeSignIn` mints a
 * Better Auth session for an already-proved user and returns the signed session cookie plus the
 * session as JSON, or null when the auth layer cannot issue one. Kept separate from the Hono
 * `AuthService` (which only reads sessions) so tests can replace it without a database.
 */
export type PasskeySessionIssuer = (input: {
  userId: string;
  request: Request;
}) => Promise<{
  session: Record<string, unknown>;
  user: Record<string, unknown>;
  setCookie: string;
} | null>;

/**
 * Serialize a signed session cookie in Better Auth's own format: `value.signature` (HMAC-SHA256 of
 * the token with the deployment secret, standard base64), URL-encoded, with the cookie attributes
 * Better Auth's `setSessionCookie` writes. `getSession` verifies the same signature.
 */
function signedSessionCookie(
  name: string,
  token: string,
  secret: string,
  attributes: {
    httpOnly?: boolean;
    sameSite?: string | boolean;
    path?: string;
    secure?: boolean;
    maxAge?: number;
    domain?: string;
  },
): string {
  const signature = createHmac("sha256", secret).update(token).digest("base64");
  const value = encodeURIComponent(`${token}.${signature}`);
  const parts = [`${name}=${value}`];
  if (attributes.maxAge !== undefined)
    parts.push(`Max-Age=${attributes.maxAge}`);
  if (attributes.domain) parts.push(`Domain=${attributes.domain}`);
  parts.push(`Path=${attributes.path ?? "/"}`);
  if (attributes.httpOnly !== false) parts.push("HttpOnly");
  if (attributes.secure) parts.push("Secure");
  if (attributes.sameSite === true || attributes.sameSite === undefined)
    parts.push("SameSite=Lax");
  else if (typeof attributes.sameSite === "string") {
    const normalized = attributes.sameSite.toLowerCase();
    parts.push(
      `SameSite=${normalized[0]?.toUpperCase()}${normalized.slice(1)}`,
    );
  }
  return parts.join("; ");
}

/**
 * Issue a Better Auth session for a user who has just proved possession of a registered passkey.
 *
 * Uses Better Auth's own `internalAdapter.createSession` (so the session row, expiry and the
 * session.create hooks that enforce the deny list, domain list and join policy all run) and its
 * signed session cookie format. The cookie is returned rather than written, so the caller (a Hono
 * route) can attach it to its response.
 */
export function createPasskeySessionIssuer(
  auth: ReturnType<typeof createAuth>,
): PasskeySessionIssuer {
  return async ({ userId }) => {
    const context = await auth.$context;
    const created = await context.internalAdapter.createSession(userId, false);
    if (!created) return null;
    const token = created.token;
    const expiresAt =
      created.expiresAt instanceof Date
        ? created.expiresAt
        : new Date(created.expiresAt);
    const user = await context.internalAdapter.findUserById(userId);
    if (!user) return null;
    const setCookie = signedSessionCookie(
      context.authCookies.sessionToken.name,
      token,
      context.secret,
      {
        ...context.authCookies.sessionToken.attributes,
        maxAge: context.sessionConfig.expiresIn,
      },
    );
    return {
      session: {
        id: created.id,
        token,
        userId: created.userId,
        expiresAt: expiresAt.toISOString(),
      },
      user: { id: user.id, email: user.email, name: user.name ?? null },
      setCookie,
    };
  };
}

export function createAuth(
  config: DeploymentConfig,
  database: Database,
  /**
   * Whether an administrator has removed this address.
   *
   * Checked here rather than only in the request guard, because a removed person whose sign-in
   * still succeeds gets a session, a user row and a place in the list: the removal would read as
   * having worked while quietly not having.
   */
  isRevoked?: (email: string) => Promise<boolean>,
  /**
   * Where getting in, and being turned away, are written down.
   *
   * Sign-in was the one thing this deployment did that left no trace. Two questions could not be
   * answered at all: who granted themselves the administrator role by editing the configuration, and
   * whether a person somebody has just removed had ever been here, because removing them deletes the
   * sessions that were the only evidence.
   *
   * Optional and never fatal. A trail that is unavailable must not stop somebody signing in, so every
   * write below is guarded and its failure is logged rather than raised.
   */
  auditStore?: AuditStore,
) {
  const authConfig = config.auth;
  if (!authConfig) {
    throw new Error("No identity provider is configured.");
  }

  /*
   * Okta goes through the generic OAuth plugin, the other two do not.
   *
   * Google and Entra are named providers that Better Auth knows the endpoints of. Okta is not one
   * place: every customer has their own issuer, so it is OIDC discovery against a URL rather than a
   * provider with a fixed address. The plugin is only registered when Okta is configured, so a
   * deployment that does not use it carries no extra routes.
   *
   * They converge again at the browser: `signIn.social({ provider })` starts all three, so the
   * sign-in screen has one code path and does not need to know which kind each provider is.
   */
  const scimDeps = {
    database,
    initialAdminEmails: authConfig.initialAdminEmails,
    ...(auditStore ? { auditStore } : {}),
  };
  const scimPluginOptions = scimOptions(scimDeps);
  const enterpriseStore = createEnterpriseStore(database);
  const governance = createGovernanceStore(database);

  /**
   * Join controls (D4): the domain list plus the enterprise join policy (open / roster approval /
   * allowlist). Reads the policy fresh on every sign-in so an administrator's change applies
   * immediately; a policy that cannot be read refuses rather than opens.
   */
  const checkJoin = async (email: string | null | undefined) => {
    const allowedEmails = parseAllowedEmails(process.env.SIGNIN_ALLOWED_EMAILS);
    let policy = "approval";
    try {
      policy = (await enterpriseStore.settings()).joinPolicy;
    } catch {
      policy = "approval";
    }
    // The domain list is checked separately in the hooks; this is the join policy alone.
    return decideJoin(
      email,
      policy,
      {
        allowedEmails,
        allowedDomains: [],
        roster: async (address) => Boolean(await governance.rosterFor(address)),
      },
      () => true,
    );
  };

  /*
   * The native app signs in through its custom scheme, and the Expo plugin appends the session cookie
   * to that redirect. Any Android app can register the same scheme, so the scheme is trusted only on
   * a deployment that runs the native app (EXPO_PROJECT_ID, as for push). Elsewhere a sign-in can
   * never be sent there.
   */
  const nativeApp = Boolean(process.env.EXPO_PROJECT_ID?.trim());
  const plugins = [
    ...(nativeApp ? [expo()] : []),
    /*
     * SCIM 2.0 at /api/auth/scim/v2, only when SCIM_BEARER_TOKEN is set. See scim.ts.
     */
    ...(scimPluginOptions ? [scim(scimPluginOptions)] : []),
    electron({ clientID: "orbo-desktop", codeExpiresIn: 120 }),
    ...(authConfig.okta
      ? [
          genericOAuth({
            config: [
              okta({
                clientId: authConfig.okta.clientId,
                clientSecret: authConfig.okta.clientSecret,
                issuer: authConfig.okta.issuer,
              }),
            ],
          }),
        ]
      : []),
    /*
     * Identity providers a company registers while this is running, by SAML or OIDC.
     *
     * Always on, unlike the three above, because it has nothing to configure: what it can do
     * depends entirely on what an administrator has registered, and an empty table means it offers
     * nothing. Turning it on and off would only mean a deployment could hold a registered IdP that
     * silently stopped working.
     *
     * `provisionUser` runs when somebody arrives through one of them. Their role has to be written
     * here or they land with no role at all and the request guard refuses them with a 403, which
     * reads as a broken deployment rather than a first sign-in.
     */
    sso({
      provisionUser: async ({ user }) => {
        await seedRole(
          database,
          user.id,
          user.email,
          authConfig.initialAdminEmails,
        );
      },
    }),
  ];

  return betterAuth({
    session: sessionOptions(config),
    /*
     * Stated, not inherited. The library ships a limiter already — enabled whenever it decides
     * `NODE_ENV` looks like production, window 10 seconds, max 100 — but every part of that
     * default is a decision this deployment should own and none of it is written anywhere an
     * operator could read. So it is written here: on in every mode (a person signing in does not
     * need a hundred requests a minute, and a laptop that exercises sign-in in development is
     * owed the same proof the ceiling holds), one minute wide, one hundred requests deep. The
     * library's own tighter rules stay on top of this for the paths where a request is a guess —
     * sign-in, sign-up and password reset get their own smaller windows — which is exactly the
     * shape wanted here and the reason the general numbers can stay generous.
     *
     * In memory, like everything else this library keeps per process: the server is one process,
     * so there is nothing to share.
     */
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
    },
    user: {
      additionalFields: {
        preferences: {
          type: "json",
          required: false,
          // Settings validates and patches this field for both SSO and single-user mode.
          input: false,
        },
        /*
         * Directory groups, written by SCIM's projection (scim.ts) and read by the per-group
         * capability switches and network policies. Never accepted from a sign-in request.
         */
        groups: {
          type: "string[]",
          required: false,
          input: false,
        },
      },
      validateUserInfo: async ({ user, source }) => {
        const verdict = await decideSignInMethod({
          method: source.method,
          email: typeof user.email === "string" ? user.email : undefined,
          ssoRequired: async () =>
            (await enterpriseStore.settings()).ssoRequired,
          initialAdminEmails: authConfig.initialAdminEmails,
        });
        if (verdict === "allow") return;
        const provider = source.oauth?.providerId ?? source.method;
        if (verdict === "break_glass") {
          await record(auditStore, {
            eventType: "session.break_glass",
            targetType: "person",
            payload: {
              email: user.email,
              provider,
              action: source.action,
              reason:
                "SSO is required, and this address is named in INITIAL_ADMIN_EMAILS, so it was let in another way",
            },
          });
          return;
        }
        await record(auditStore, {
          eventType: "session.refused",
          targetType: "person",
          payload: {
            email: user.email,
            provider,
            reason: "SSO is required on this deployment",
          },
        });
        return {
          error: "sso_required",
          errorDescription: SSO_REQUIRED_MESSAGE,
        };
      },
    },
    baseURL: authConfig.baseUrl,
    secret: authConfig.secret,
    trustedOrigins: [
      ...authConfig.trustedOrigins,
      ...(nativeApp ? [NATIVE_APP_ORIGIN, LEGACY_NATIVE_APP_ORIGIN] : []),
    ],
    /*
     * Wrapped, so a company's client secret is ciphertext in the column.
     *
     * The SSO plugin writes `oidc_config` and `saml_config` as plaintext JSON, and the client secret
     * for a customer's directory is inside them. Every other secret this deployment keeps goes
     * through `KEY_ENCRYPTION_KEY`; these two were the exception. See encrypt-sso-config.ts.
     */
    database: encryptSsoConfig(
      drizzleAdapter(database, {
        provider: "pg",
        usePlural: true,
        schema: {
          users,
          sessions,
          accounts,
          verifications,
          ssoProviders,
          scimConnectionBindings,
          scimIdentityTombstones,
          scimSubjects,
          scimUsers,
          scimProjectionGrants,
          scimGroups,
          scimGroupMembers,
        },
        // The SCIM plugin needs interactive transactions; nothing else here asked for them.
        transaction: Boolean(scimPluginOptions),
      }),
      config.keyEncryptionKey,
    ),
    account: {
      /*
       * The provider's access and refresh tokens, encrypted at rest.
       *
       * Better Auth's own mechanism, which uses `BETTER_AUTH_SECRET` rather than
       * `KEY_ENCRYPTION_KEY`. Deliberately theirs: it encrypts on the way into storage and decrypts
       * on the way out, in the one place that knows every path a token takes, and hand-rolling that
       * inside somebody else's storage layer is how rows become permanently unreadable. It also
       * tolerates the plaintext already in the column, so switching it on does not invalidate the
       * accounts of everybody who has already signed in.
       */
      encryptOAuthTokens: true,
    },
    plugins,
    socialProviders: {
      ...(authConfig.google ? { google: authConfig.google } : {}),
      ...(authConfig.microsoft
        ? {
            microsoft: {
              clientId: authConfig.microsoft.clientId,
              clientSecret: authConfig.microsoft.clientSecret,
              tenantId: authConfig.microsoft.tenantId,
              mapProfileToUser: mapEntraProfile,
            },
          }
        : {}),
      // G39: Sign in with Apple. `clientSecret` is Apple's signed client-secret JWT (ES256).
      ...(authConfig.apple
        ? {
            apple: {
              clientId: authConfig.apple.clientId,
              clientSecret: authConfig.apple.clientSecret,
              ...(authConfig.apple.appBundleIdentifier
                ? { appBundleIdentifier: authConfig.apple.appBundleIdentifier }
                : {}),
            },
          }
        : {}),
    },
    databaseHooks: {
      user: {
        create: {
          /*
           * Refuse before the account exists.
           *
           * Somebody removed and then signing in again would otherwise arrive as a brand-new person
           * with a fresh id, no role and no memory of having been removed, which is why the deny
           * list is keyed on the address rather than the id.
           */
          before: async (user, context) => {
            /*
             * Join controls first (D4), then the deny list. SCIM provisioning is the directory's
             * decision and is written to the roster by its own hook, so it skips the roster gate
             * here (its user is still checked against the domain list).
             */
            const scimPath = context?.path?.startsWith("/scim") === true;
            const join = scimPath ? null : await checkJoin(user.email);
            if (join && !join.allowed) {
              await record(auditStore, {
                eventType: "session.refused",
                targetType: "person",
                payload: { email: user.email, reason: join.reason },
              });
              throw new APIError("FORBIDDEN", { message: join.message });
            }
            if (
              !emailDomainAllowed(user.email, authConfig.allowedEmailDomains)
            ) {
              await record(auditStore, {
                eventType: "session.refused",
                targetType: "person",
                payload: {
                  email: user.email,
                  reason: "email domain not admitted by this deployment",
                },
              });
              throw new APIError("FORBIDDEN", {
                message: DOMAIN_REFUSAL_MESSAGE,
              });
            }
            if (await isRevoked?.(user.email)) {
              // The row a removed person coming back produces. Nothing else records the attempt:
              // no user row is written and no session exists to look at afterwards.
              await record(auditStore, {
                eventType: "session.refused",
                targetType: "person",
                payload: {
                  email: user.email,
                  reason: "access removed by an administrator",
                },
              });
              throw new APIError("FORBIDDEN", {
                message: "Your access to this deployment has been removed.",
              });
            }
            return { data: user };
          },
          after: async (user, context) => {
            /*
             * Who is an administrator is decided by email, not by which provider signed them in. A
             * deployment mid-migration has the same person arriving through Entra one week and
             * Okta the next, and they are the same person to this list.
             */
            await seedRole(
              database,
              user.id,
              user.email,
              authConfig.initialAdminEmails,
            );
            if (context?.path?.startsWith("/scim")) {
              await recordProvisioned(scimDeps, user);
              // A directory-provisioned person is on the roster by definition; otherwise the
              // roster gate would refuse their first sign-in moments after SCIM created them.
              await governance
                .upsertRoster(
                  [{ email: user.email, name: user.name ?? null }],
                  "scim:directory",
                )
                .catch(() => undefined);
              return;
            }
            // Every session through a provider is a verified sign-in; this is the first one for
            // a new roster address, so it is the acceptance. Roster-only rows (not yet signed in)
            // carry the flag; an existing roster row without it is someone else's decision.
            await governance
              .markRosterAccepted(user.email, user.id)
              .catch(() => undefined);
          },
        },
      },
      session: {
        create: {
          /*
           * And again for somebody who already has an account. The user hook above only fires for a
           * new one, so without this a removed person signs straight back in.
           */
          before: async (session) => {
            const [user] = await database
              .select({
                email: users.email,
                emailVerified: users.emailVerified,
              })
              .from(users)
              .where(eq(users.id, session.userId))
              .limit(1);
            /*
             * And again for an account that already exists, for the reason the deny list is checked
             * twice: the user hook fires only for a new one, so a domain later removed from the
             * list would otherwise keep admitting everybody who had already signed in once.
             */
            if (
              user &&
              !emailDomainAllowed(user.email, authConfig.allowedEmailDomains)
            ) {
              await record(auditStore, {
                eventType: "session.refused",
                targetType: "person",
                targetId: session.userId,
                actorUserId: session.userId,
                payload: {
                  email: user.email,
                  reason: "email domain not admitted by this deployment",
                },
              });
              throw new APIError("FORBIDDEN", {
                message: DOMAIN_REFUSAL_MESSAGE,
              });
            }
            if (user?.emailVerified) {
              const join = await checkJoin(user.email);
              if (!join.allowed) {
                await record(auditStore, {
                  eventType: "session.refused",
                  targetType: "person",
                  targetId: session.userId,
                  actorUserId: session.userId,
                  payload: { email: user.email, reason: join.reason },
                });
                throw new APIError("FORBIDDEN", { message: join.message });
              }
            }
            if (user && (await isRevoked?.(user.email))) {
              await record(auditStore, {
                eventType: "session.refused",
                targetType: "person",
                targetId: session.userId,
                actorUserId: session.userId,
                payload: {
                  email: user.email,
                  reason: "access removed by an administrator",
                },
              });
              throw new APIError("FORBIDDEN", {
                message: "Your access to this deployment has been removed.",
              });
            }
            return { data: session };
          },
          after: async (session) => {
            await stampSignIn(database, session.userId, session.createdAt);

            /*
             * The configured floor, re-applied on every sign-in. Editing the list has to mean
             * something for people already in the table, or adding yourself after you first signed
             * in silently does nothing. Only promotes, and only addresses the list names: everybody
             * else's role belongs to the admin screen.
             */
            const promoted = await applyConfiguredAdmin(
              database,
              session.userId,
              authConfig.initialAdminEmails,
            );

            const [user] = await database
              .select({ email: users.email })
              .from(users)
              .where(eq(users.id, session.userId))
              .limit(1);

            /*
             * The promotion, on the trail.
             *
             * The floor is applied silently by design, which meant anybody who could edit
             * `INITIAL_ADMIN_EMAILS` made themselves an administrator and nothing anywhere said so.
             * Written only when the role actually changed, so a returning administrator does not
             * produce one of these on every sign-in.
             */
            if (promoted) {
              await record(auditStore, {
                eventType: "person.admin_by_configuration",
                targetType: "person",
                targetId: session.userId,
                actorUserId: session.userId,
                payload: {
                  email: user?.email,
                  reason:
                    "this address is named in INITIAL_ADMIN_EMAILS, so the configuration granted it",
                },
              });
            }

            await record(auditStore, {
              eventType: "session.signed_in",
              targetType: "person",
              targetId: session.userId,
              actorUserId: session.userId,
              payload: { email: user?.email },
            });
          },
        },
      },
    },
  });
}
