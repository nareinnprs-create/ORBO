/**
 * `/api/admin/enterprise` G37/G38 additions: seats, spend caps, usage bars, trial grants, upgrade
 * surface, org controls (repo allowlist summary, public-share restriction, team features) and
 * service accounts. Mounted on the same admin router after the existing governance routes so every
 * path keeps its admin-only guard and audit shape; `/api/me/enterprise` (mounted separately) gives
 * any signed-in caller their own seat/cap/usage bar for the upgrade surface.
 */
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { type AuditStore, recordAuditEvent } from "../audit";
import type { AppVariables } from "../auth/guards";
import {
  type EnterpriseSettingsStore,
  isServiceAccountScope,
  SERVICE_ACCOUNT_SCOPES,
  type Subject,
  type SubjectKind,
  spendVerdict,
} from "./enterprise-store";
import type { GovernanceStore } from "./governance-store";

const subjectInput = z.strictObject({
  subjectKind: z.enum(["org", "user"]),
  subjectId: z.string().trim().max(200).default(""),
});

const seatInput = subjectInput.extend({
  seats: z.number().int().min(0).max(1_000_000),
});

const capInput = subjectInput.extend({
  limitMicros: z.number().int().min(0).max(1_000_000_000_000).nullable(),
});

const trialInput = z.strictObject({
  subjectKind: z.enum(["org", "user"]).default("org"),
  subjectId: z.string().trim().max(200).default(""),
  seats: z.number().int().min(0).max(100_000).default(0),
  spendLimitMicros: z
    .number()
    .int()
    .min(0)
    .max(1_000_000_000_000)
    .nullable()
    .default(null),
  days: z.number().int().min(1).max(365).default(14),
});

const serviceAccountInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullable().optional(),
  ownerUserId: z.string().trim().max(200).nullable().optional(),
  scopes: z
    .array(z.string())
    .max(SERVICE_ACCOUNT_SCOPES.length)
    .refine((list) => list.every(isServiceAccountScope), "Unknown scope."),
});

const orgPolicyInput = z.strictObject({
  key: z.enum(["publicShareRestricted", "enterpriseTeamFeatures"]),
  value: z.boolean(),
});

/** Normalise a subject: org always has the empty id; user requires an id. */
export function parseSubject(kind: SubjectKind, id: string): Subject | null {
  if (kind === "org") return { kind: "org", id: "" };
  const trimmed = id.trim();
  return trimmed ? { kind: "user", id: trimmed } : null;
}

export type EnterpriseRoutesDeps = {
  settings: EnterpriseSettingsStore;
  governance: GovernanceStore;
  /** The scm allowlist rows when the SCM service is mounted; absent leaves it empty. */
  repoAllowlist?: () => Promise<
    { id: string; forge: string; pattern: string; allowWrites: boolean }[]
  >;
  /** Service-account tokens currently allowed to act, for the upgrade surface count. */
  auditStore?: AuditStore;
};

const spendRange = (raw: string | undefined) => {
  const days = Math.min(Math.max(Number(raw ?? 30) || 30, 1), 365);
  return days;
};

export function createEnterpriseSettingsRoutes(
  deps: EnterpriseRoutesDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);

  const actorOf = (context: Context<{ Variables: AppVariables }>) =>
    context.var.actor;

  const audit = async (
    context: Context<{ Variables: AppVariables }>,
    eventType: Parameters<typeof recordAuditEvent>[1]["eventType"],
    targetType: string,
    targetId: string,
    payload: Record<string, unknown>,
  ) => {
    if (!deps.auditStore) return;
    try {
      await recordAuditEvent(deps.auditStore, {
        eventType,
        targetType,
        targetId,
        actorUserId: actorOf(context).id,
        payload: { ...payload, by: actorOf(context).email },
      });
    } catch {
      // Never fatal: a trail that is briefly unavailable must not turn a saved change into a 500.
    }
  };

  /** The overview: org + per-user effective seats/caps, usage bars, trials, upgrade surface. */
  routes.get("/billing", async (context) => {
    const org = { kind: "org" as const, id: "" };
    const orgEffective = await deps.settings.effective(org);
    const seatsUsed = await deps.settings.seatUsage();
    const usage = await deps.governance.usageSummary({
      days: spendRange(context.req.query("days")),
    });
    const orgCap = spendVerdict(
      usage.totals.costMicros,
      orgEffective.spendCapMicros,
    );
    const trials = await deps.settings.listTrials();
    const serviceAccounts = await deps.settings.listServiceAccounts();
    return context.json({
      org: {
        seats: orgEffective.seats,
        seatsUsed,
        seatsRemaining: Math.max(0, orgEffective.seats - seatsUsed),
        spendCapMicros: orgEffective.spendCapMicros,
        spentMicros: usage.totals.costMicros,
        ...orgCap,
        trial: orgEffective.trial,
      },
      usage: {
        days: usage.days,
        totals: usage.totals,
        byUser: usage.byUser,
        byModel: usage.byModel,
      },
      trials,
      serviceAccounts: {
        total: serviceAccounts.length,
        enabled: serviceAccounts.filter((account) => account.enabled).length,
      },
      upgrade: {
        // The upsell surface: what this deployment is short of, and the next tier's name.
        seatsShort: Math.max(0, seatsUsed - orgEffective.seats),
        spendExceeded: orgCap.exceeded,
        trialActive: orgEffective.trial !== null,
        nextTier: orgEffective.trial ? "enterprise" : "team",
      },
    });
  });

  routes.put("/seats", async (context) => {
    const parsed = seatInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid seat count." },
        400,
      );
    }
    const subject = parseSubject(
      parsed.data.subjectKind,
      parsed.data.subjectId,
    );
    if (!subject)
      return context.json({ error: "Name the person for a user seat." }, 400);
    const seats = await deps.settings.setSeatCount(
      subject,
      parsed.data.seats,
      actorOf(context).email,
    );
    await audit(
      context,
      "enterprise.setting_changed",
      "seat_assignment",
      `${subject.kind}:${subject.id}`,
      {
        setting: "seats",
        after: seats,
      },
    );
    return context.json({ subject, seats });
  });

  routes.put("/spend-caps", async (context) => {
    const parsed = capInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid spend cap." },
        400,
      );
    }
    const subject = parseSubject(
      parsed.data.subjectKind,
      parsed.data.subjectId,
    );
    if (!subject)
      return context.json(
        { error: "Name the person for a user spend cap." },
        400,
      );
    const limitMicros = await deps.settings.setSpendCap(
      subject,
      parsed.data.limitMicros,
      actorOf(context).email,
    );
    await audit(
      context,
      "enterprise.setting_changed",
      "spend_cap",
      `${subject.kind}:${subject.id}`,
      {
        setting: "spend_cap_micros",
        after: limitMicros,
      },
    );
    return context.json({ subject, limitMicros });
  });

  routes.post("/trials", async (context) => {
    const parsed = trialInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid trial grant." },
        400,
      );
    }
    const subject = parseSubject(
      parsed.data.subjectKind,
      parsed.data.subjectId,
    );
    if (!subject)
      return context.json({ error: "Name the person for a user trial." }, 400);
    const expiresAt = new Date(Date.now() + parsed.data.days * 86_400_000);
    const trial = await deps.settings.grantTrial({
      subject,
      seats: parsed.data.seats,
      spendLimitMicros: parsed.data.spendLimitMicros,
      expiresAt,
      grantedBy: actorOf(context).email,
    });
    await audit(
      context,
      "enterprise.setting_changed",
      "trial_grant",
      trial.id,
      {
        setting: "trial_granted",
        subject: `${subject.kind}:${subject.id}`,
        seats: trial.seats,
        expiresAt: trial.expiresAt,
      },
    );
    return context.json({ trial }, 201);
  });

  routes.delete("/trials/:id", async (context) => {
    const id = context.req.param("id");
    const removed = await deps.settings.revokeTrial(id, actorOf(context).email);
    if (!removed)
      return context.json(
        { error: "That trial grant was not found or already revoked." },
        404,
      );
    await audit(context, "enterprise.setting_changed", "trial_grant", id, {
      setting: "trial_revoked",
    });
    return context.json({ removed: true });
  });

  /* ----------------------------- G38 org controls ----------------------------- */

  routes.get("/org-controls", async (context) => {
    const policy = await deps.settings.orgPolicy();
    let repoAllowlist: {
      id: string;
      forge: string;
      pattern: string;
      allowWrites: boolean;
    }[] = [];
    if (deps.repoAllowlist) {
      repoAllowlist = await deps.repoAllowlist().catch(() => []);
    }
    return context.json({
      policy,
      repoAllowlist,
      serviceAccounts: await deps.settings.listServiceAccounts(),
    });
  });

  routes.put("/org-controls", async (context) => {
    const parsed = orgPolicyInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid org policy." },
        400,
      );
    }
    await deps.settings.setOrgPolicy(
      parsed.data.key,
      parsed.data.value,
      actorOf(context).email,
    );
    await audit(
      context,
      "enterprise.setting_changed",
      "org_policy",
      parsed.data.key,
      {
        setting: parsed.data.key,
        after: parsed.data.value,
      },
    );
    return context.json({ key: parsed.data.key, value: parsed.data.value });
  });

  routes.post("/service-accounts", async (context) => {
    const parsed = serviceAccountInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        {
          error: parsed.error.issues[0]?.message ?? "Invalid service account.",
        },
        400,
      );
    }
    if (parsed.data.scopes.length === 0) {
      return context.json(
        { error: "Choose at least one scope for the service account." },
        400,
      );
    }
    const { account, token } = await deps.settings.createServiceAccount({
      name: parsed.data.name,
      description: parsed.data.description ?? null,
      ownerUserId: parsed.data.ownerUserId ?? null,
      scopes: parsed.data.scopes as never,
      createdBy: actorOf(context).email,
    });
    await audit(
      context,
      "enterprise.setting_changed",
      "service_account",
      account.id,
      {
        setting: "service_account_created",
        name: account.name,
        scopes: account.scopes,
      },
    );
    // The token is shown once here and never written to the audit payload or stored in clear.
    return context.json({ account, token }, 201);
  });

  routes.patch("/service-accounts/:id", async (context) => {
    const body = (await context.req.json().catch(() => null)) as {
      enabled?: unknown;
    } | null;
    if (typeof body?.enabled !== "boolean") {
      return context.json({ error: "enabled must be true or false." }, 400);
    }
    const id = context.req.param("id");
    const updated = await deps.settings.setServiceAccountEnabled(
      id,
      body.enabled,
    );
    if (!updated)
      return context.json(
        { error: "That service account was not found." },
        404,
      );
    await audit(context, "enterprise.setting_changed", "service_account", id, {
      setting: body.enabled
        ? "service_account_enabled"
        : "service_account_disabled",
    });
    return context.json({ id, enabled: body.enabled });
  });

  routes.delete("/service-accounts/:id", async (context) => {
    const id = context.req.param("id");
    const removed = await deps.settings.deleteServiceAccount(id);
    if (!removed)
      return context.json(
        { error: "That service account was not found." },
        404,
      );
    await audit(context, "enterprise.setting_changed", "service_account", id, {
      setting: "service_account_deleted",
    });
    return context.json({ removed: true });
  });

  return routes;
}

/**
 * `/api/me/enterprise`: the signed-in person's own seat/cap/usage bar and upgrade hint. Read-only;
 * every write stays on the admin router.
 */
export function createMyEnterpriseRoutes(
  deps: Pick<EnterpriseRoutesDeps, "settings" | "governance">,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);

  routes.get("/", async (context) => {
    const days = spendRange(context.req.query("days"));
    const subject: Subject = { kind: "user", id: context.var.actor.id };
    const org: Subject = { kind: "org", id: "" };
    const [effective, orgEffective] = await Promise.all([
      deps.settings.effective(subject),
      deps.settings.effective(org),
    ]);
    const usage = await deps.governance.usageSummary({
      days,
      userId: subject.id,
    });
    // The person's cap is the tighter of their own and the organization's (when either is set).
    const caps = [effective.spendCapMicros, orgEffective.spendCapMicros].filter(
      (value): value is number => value !== null,
    );
    const cap = caps.length > 0 ? Math.min(...caps) : null;
    const verdict = spendVerdict(usage.totals.costMicros, cap);
    return context.json({
      days: usage.days,
      spentMicros: usage.totals.costMicros,
      calls: usage.totals.calls,
      capMicros: cap,
      ...verdict,
      trialActive: effective.trial !== null,
      upgrade: {
        needed: verdict.exceeded,
        message: verdict.exceeded
          ? "You have reached this month's usage allowance. Ask an administrator to raise your cap or upgrade the plan."
          : null,
      },
    });
  });

  return routes;
}

/**
 * G38 public-share restriction: refuse a public share when the organization turned it off.
 * Pure so the agent routes and the tests share one answer.
 */
export function publicShareRefusal(
  policy: { publicShareRestricted: boolean },
  visibility: unknown,
): string | null {
  if (visibility !== "public") return null;
  if (!policy.publicShareRestricted) return null;
  return "This organization does not allow public sharing. Keep the Bot private, or ask an administrator to allow it.";
}

/** G38: may this deployment use enterprise/team features (team Bots, shared apps, groups)? */
export function teamFeaturesRefusal(policy: {
  enterpriseTeamFeatures: boolean;
}): string | null {
  return policy.enterpriseTeamFeatures
    ? null
    : "Team and enterprise features are switched off for this organization.";
}
