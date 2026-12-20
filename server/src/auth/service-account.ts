/**
 * G38 - service accounts as non-human actors.
 *
 * A service account presents its bearer token (`Authorization: Bearer obot_agt_...`) or the
 * `x-orbo-service-account` header. The token is stored only as a hash; the lookup returns the
 * enabled account, records `last_used_at`, and puts `service_account.authenticated` on the audit
 * trail with the account id (never the token). Routes that accept a service account check the
 * scope they need, not a person's role.
 */
import type { Context, MiddlewareHandler } from "hono";
import type {
  EnterpriseSettingsStore,
  ServiceAccount,
  ServiceAccountScope,
} from "../admin/enterprise-store";
import { type AuditStore, recordAuditEvent } from "../audit";
import type { AppVariables } from "./guards";

export function serviceAccountTokenFrom(headers: Headers): string | null {
  const direct = headers.get("x-orbo-service-account")?.trim();
  if (direct) return direct;
  const authorization = headers.get("authorization")?.trim();
  if (!authorization) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  return match?.[1]?.trim() || null;
}

export function serviceAccountRefusal(
  account: ServiceAccount | null,
  needed: ServiceAccountScope,
): string | null {
  if (!account)
    return "That service account token is not valid or is disabled.";
  if (!account.enabled) return "That service account is disabled.";
  if (!account.scopes.includes(needed)) {
    return `This service account does not hold the "${needed}" scope.`;
  }
  return null;
}

/**
 * Resolve a presented token to an enabled account. Null for a missing/unknown/disabled token;
 * an audit row is written only for a token that resolved, so a guess leaves no row naming it.
 */
export async function resolveServiceAccount(
  settings: EnterpriseSettingsStore,
  headers: Headers,
  auditStore?: AuditStore,
): Promise<ServiceAccount | null> {
  const token = serviceAccountTokenFrom(headers);
  if (!token) return null;
  const account = await settings
    .serviceAccountForToken(token)
    .catch(() => null);
  if (!account) return null;
  if (auditStore) {
    await recordAuditEvent(auditStore, {
      eventType: "service_account.authenticated",
      targetType: "service_account",
      targetId: account.id,
      initiator: { kind: "deployment" },
      payload: { name: account.name, scopes: account.scopes },
    }).catch(() => undefined);
  }
  return account;
}

/**
 * Middleware for a route a service account may call: accepts either a signed-in person (through
 * `requireUser`) or a service-account token holding `needed`. A service account is never a person
 * and never gets an admin role; `context.var.serviceAccount` carries which one acted.
 */
export function allowServiceAccount(
  settings: EnterpriseSettingsStore,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  needed: ServiceAccountScope,
  auditStore?: AuditStore,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context: Context<{ Variables: AppVariables }>, next) => {
    const token = serviceAccountTokenFrom(context.req.raw.headers);
    if (token) {
      const account = await resolveServiceAccount(
        settings,
        context.req.raw.headers,
        auditStore,
      );
      const refusal = serviceAccountRefusal(account, needed);
      if (refusal || !account)
        return context.json({ error: refusal ?? "Refused." }, 401);
      // The actor is always a plain user, never an admin: the service account's scope is its
      // authority, not a role.
      context.set("actor", {
        id: `service-account:${account.id}`,
        email: `${account.name} (service account)`,
        name: account.name,
        role: "user",
      });
      return next();
    }
    return requireUser(context, next);
  };
}

/** True when the acting identity is a service account (its id is prefixed). */
export function isServiceAccountActor(actorId: string): boolean {
  return actorId.startsWith("service-account:");
}
