/**
 * Join controls (D4): who may become a member of this deployment.
 *
 * Two independent gates, both off unless configured, both enforced where an account or session is
 * created (auth/index.ts) so no sign-in path can skip them:
 *
 * - `joinPolicy` in enterprise settings: `open` (the historical default), `approval` (an address
 *   must be on the roster), or `allowlist` (an address must be on the roster OR named in
 *   `SIGNIN_ALLOWED_EMAILS`). The roster is the one source of truth for both "approval" and the
 *   non-domain allowlist; SCIM-provisioned users are written to it so directory-provisioned staff
 *   are not refused.
 * - `SIGNIN_ALLOWED_EMAIL_DOMAINS` (existing env): an exact-domain check, unchanged.
 *
 * A refusal is a closed door, not a filter: the auth hooks throw before any user row exists and
 * the refusal is written to the audit trail.
 */
import type { Database } from "../db/client";
import {
  createEnterpriseStore,
  type EnterpriseSettings,
} from "./settings-store";

export type JoinPolicy = "open" | "approval" | "allowlist";

export type JoinControlInput = {
  /** Addresses named in SIGNIN_ALLOWED_EMAILS, normalized. */
  allowedEmails: readonly string[];
  /** Addresses on the roster. */
  roster: (email: string) => Promise<boolean>;
  /** SIGNIN_ALLOWED_EMAIL_DOMAINS, normalized. */
  allowedDomains: readonly string[];
};

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

/** The env half of the allowlist: comma-separated exact addresses, normalized. */
export function parseAllowedEmails(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.includes("@"));
}

export type JoinDecision =
  | { allowed: true }
  | { allowed: false; reason: string; message: string };

/**
 * Decide whether one address may join, given the current policy and allowlist inputs.
 *
 * The domain list is checked first (it applies to every policy, including open), then the join
 * policy. An unknown policy string is treated as approval (fail closed) rather than open.
 */
export async function decideJoin(
  email: string | null | undefined,
  policy: string,
  input: JoinControlInput,
  domainAllowed: (
    email: string | null | undefined,
    domains: readonly string[],
  ) => boolean = () => true,
): Promise<JoinDecision> {
  if (!domainAllowed(email, input.allowedDomains)) {
    return {
      allowed: false,
      reason: "email domain not admitted by this deployment",
      message:
        "This deployment does not admit that email domain. Sign in with your work account, or ask an administrator to add your domain.",
    };
  }
  if (policy === "open") return { allowed: true };
  if (typeof email !== "string" || !email.trim()) {
    return {
      allowed: false,
      reason: "join policy requires a verified work address",
      message:
        "This deployment needs a work email address to check who may join.",
    };
  }
  const normalized = normalizeEmail(email);
  if (await input.roster(normalized)) return { allowed: true };
  if (
    (policy === "allowlist" || policy === "approval") &&
    input.allowedEmails.includes(normalized)
  ) {
    return { allowed: true };
  }
  if (policy === "approval") {
    return {
      allowed: false,
      reason: "address is not on the roster",
      message:
        "This deployment requires an administrator to add you to the roster before you can join.",
    };
  }
  if (policy === "allowlist") {
    return {
      allowed: false,
      reason: "address is not on the allowlist",
      message:
        "This deployment only admits addresses on its allowlist. Ask an administrator to add you.",
    };
  }
  // Unknown policy value: fail closed as approval.
  return {
    allowed: false,
    reason: "address is not on the roster",
    message:
      "This deployment requires an administrator to add you to the roster before you can join.",
  };
}

/**
 * The join policy stored in enterprise settings. `open` when absent, so existing deployments are
 * unchanged; anything unrecognised is read as `approval` so a corrupt row cannot open the door.
 */
export async function readJoinPolicy(database: Database): Promise<JoinPolicy> {
  const store = createEnterpriseStore(database);
  const settings: EnterpriseSettings = await store.settings();
  const value = (settings as unknown as { joinPolicy?: unknown }).joinPolicy;
  if (value === "open" || value === "approval" || value === "allowlist") {
    return value;
  }
  if (value === undefined) return "open";
  return "approval";
}
