/**
 * `/api/admin/enterprise`: the screen behind Admin > Enterprise controls.
 *
 * Every write is administrator-only, validated, saved with a NOTIFY (see settings-store.ts) and put
 * on the audit trail with who made it. `GET /me` is the one read any signed-in person may make: the
 * capabilities that apply to them, so the app can hide what they may not use.
 */
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { recordAuditEvent } from "../audit";
import { type AppVariables, requireAdmin } from "../auth/guards";
import { scimStatus } from "../auth/scim";
import {
  hasIdentityProvider,
  revokeSessionsWithoutSso,
} from "../auth/sso-required";
import {
  DEFAULT_EGRESS_DESTINATIONS,
  parseEgressRules,
} from "../computer/policy-network";
import { mcpServers, ssoProviders } from "../db/schema";
import { otelConfigured } from "../telemetry/otel";
import {
  CAPABILITIES,
  CAPABILITY_LABELS,
  DEFAULT_CAPABILITIES,
  isCapability,
} from "./capabilities";
import { ACTION_RECORD_RETENTION_DAYS, enterpriseControls } from "./controls";
import { DsrError, erasePersonData, exportPersonData } from "./dsr";
import {
  createEnterpriseSettingsRoutes,
  type EnterpriseRoutesDeps,
  teamFeaturesRefusal,
} from "./enterprise-routes";
import type { EnterpriseSettingsStore } from "./enterprise-store";
import type { GovernanceStore } from "./governance-store";
import { parseAllowedEmails } from "./join";
import type { EnterpriseSettings } from "./settings-store";

const capabilityInput = z.strictObject({
  scopeKind: z.enum(["organization", "role", "group"]),
  scopeId: z.string().trim().max(200).default(""),
  capability: z.string(),
  allowed: z.boolean().nullable(),
});

const networkInput = z.strictObject({
  scopeKind: z.enum(["organization", "group"]),
  scopeId: z.string().trim().max(200).default(""),
  mode: z.enum(["allow_all", "defaults_plus_allowlist", "allowlist_only"]),
  rules: z.array(z.unknown()).max(5_000),
  locked: z.boolean().default(false),
});

/** Enterprise settings: model gateway and join controls, read from the deployment's environment. */
export type ModelGatewaySettings = {
  provider: "openai" | "anthropic";
  baseUrl: string | null;
  configured: boolean;
};

export function modelGatewaySettings(
  environment: Record<string, string | undefined>,
  builtInModel?: string | null,
): ModelGatewaySettings {
  const provider =
    environment.BOT_PROVIDER?.trim().toLowerCase() === "anthropic" ||
    builtInModel?.startsWith("anthropic/")
      ? "anthropic"
      : "openai";
  const baseUrl = (
    provider === "anthropic"
      ? environment.ANTHROPIC_BASE_URL
      : environment.OPENAI_BASE_URL
  )?.trim();
  return { provider, baseUrl: baseUrl || null, configured: Boolean(baseUrl) };
}

export function joinSettings(environment: Record<string, string | undefined>): {
  allowedDomains: string[];
  allowedEmails: string[];
} {
  return {
    allowedDomains: (environment.SIGNIN_ALLOWED_EMAIL_DOMAINS ?? "")
      .split(",")
      .map((domain) => domain.trim().toLowerCase())
      .filter(Boolean),
    allowedEmails: parseAllowedEmails(environment.SIGNIN_ALLOWED_EMAILS),
  };
}

const MODEL_GATEWAY_TIMEOUT_MS = 5_000;

export type ModelGatewayProbe = {
  reachable: boolean;
  status: number | null;
  latencyMs: number;
  error: string | null;
};

/**
 * Reachability only: any HTTP answer proves the gateway is up, even a 401, because keys are the
 * gateway's business. Mirrors `/health`'s probe. Never sends a credential.
 */
export async function probeModelGateway(
  baseUrl: string,
  timeoutMs = MODEL_GATEWAY_TIMEOUT_MS,
): Promise<ModelGatewayProbe> {
  const startedAt = performance.now();
  try {
    const response = await fetch(baseUrl, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
    return {
      reachable: true,
      status: response.status,
      latencyMs: Math.round(performance.now() - startedAt),
      error: null,
    };
  } catch (error) {
    return {
      reachable: false,
      status: null,
      latencyMs: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const MODEL = z.string().trim().min(1).max(200);
const SERVER = z.string().trim().min(1).max(200);

const settingInputs: {
  [K in keyof EnterpriseSettings]: z.ZodType<EnterpriseSettings[K]>;
} = {
  ssoRequired: z.boolean(),
  actionRecording: z.boolean(),
  inactiveComputerDays: z.number().int().min(0).max(3650),
  modelAllowlist: z.strictObject({
    enabled: z.boolean(),
    models: z.array(MODEL).max(500),
  }),
  mcpAllowlist: z.strictObject({
    enabled: z.boolean(),
    servers: z.array(SERVER).max(500),
  }),
  joinPolicy: z.enum(["open", "approval", "allowlist"]),
};

const rosterInput = z.strictObject({
  entries: z
    .array(
      z.strictObject({
        email: z.string().trim().email().max(320),
        name: z.string().trim().max(200).nullable().optional(),
        groupName: z.string().trim().max(200).nullable().optional(),
      }),
    )
    .min(1)
    .max(5_000),
});

const policyInput = z.strictObject({
  version: z.string().trim().min(1).max(100),
  body: z.string().max(100_000).default(""),
});

const priceInput = z.strictObject({
  model: z.string().trim().min(1).max(200),
  inputMicrosPerMillion: z.number().int().min(0).max(1_000_000_000),
  outputMicrosPerMillion: z.number().int().min(0).max(1_000_000_000),
});

const usageInput = z.strictObject({
  model: z.string().trim().min(1).max(200),
  inputTokens: z.number().int().min(0).max(1_000_000_000),
  outputTokens: z.number().int().min(0).max(1_000_000_000),
  userId: z.string().trim().max(200).nullable().optional(),
  agentId: z.string().trim().max(200).nullable().optional(),
  threadId: z.string().trim().max(200).nullable().optional(),
  runId: z.string().trim().max(200).nullable().optional(),
});

/** An SSO provider as the wizard needs it: never a secret or a certificate. */
function providerSummary(row: typeof ssoProviders.$inferSelect) {
  return {
    providerId: row.providerId,
    issuer: row.issuer,
    domain: row.domain,
    protocol: row.samlConfig ? ("saml" as const) : ("oidc" as const),
    registeredBy: row.userId,
  };
}

export function createEnterpriseAdminRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  governanceStore?: GovernanceStore,
  enterpriseSettings?: EnterpriseSettingsStore,
  enterpriseExtras?: Omit<EnterpriseRoutesDeps, "settings" | "governance">,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);

  const unavailable = (context: Context) =>
    context.json(
      { error: "Enterprise controls are not running on this server." },
      503,
    );

  routes.get("/me", async (context) => {
    const controls = enterpriseControls();
    if (!controls) {
      return context.json({
        capabilities: DEFAULT_CAPABILITIES,
        enforced: false,
      });
    }
    return context.json({
      capabilities: await controls.capabilitiesFor(context.var.actor.id),
      enforced: true,
    });
  });

  routes.use("*", async (context, next) => {
    if (new URL(context.req.url).pathname.endsWith("/me")) return next();
    const denied = requireAdmin(context);
    if (denied) return denied;
    return next();
  });

  routes.get("/", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    // Sequential: see the note in controls.ts about concurrent statements on one connection.
    const rows = await controls.store.capabilityRows();
    const settings = await controls.store.settings();
    const groups = await controls.store.groups();
    const network = await controls.store.networkPolicies();
    const servers = await controls.deps.database
      .select({
        id: mcpServers.id,
        title: mcpServers.title,
        url: mcpServers.url,
      })
      .from(mcpServers);
    const policy = governanceStore
      ? await governanceStore.currentPolicy()
      : { version: "", body: "", updatedAt: null };
    const providers = await controls.deps.database
      .select()
      .from(ssoProviders)
      .orderBy(ssoProviders.domain);
    return context.json({
      capabilities: CAPABILITIES.map((capability) => ({
        capability,
        ...CAPABILITY_LABELS[capability],
        default: DEFAULT_CAPABILITIES[capability],
        organization:
          rows.find(
            (row) =>
              row.scopeKind === "organization" && row.capability === capability,
          )?.allowed ?? null,
        roles: Object.fromEntries(
          rows
            .filter(
              (row) =>
                row.scopeKind === "role" && row.capability === capability,
            )
            .map((row) => [row.scopeId, row.allowed]),
        ),
        groups: Object.fromEntries(
          rows
            .filter(
              (row) =>
                row.scopeKind === "group" && row.capability === capability,
            )
            .map((row) => [row.scopeId, row.allowed]),
        ),
      })),
      settings,
      groups,
      network,
      defaultDestinations: DEFAULT_EGRESS_DESTINATIONS,
      mcpServers: servers,
      builtInModel: controls.deps.builtInModel ?? null,
      modelGateway: modelGatewaySettings(
        controls.deps.env ?? process.env,
        controls.deps.builtInModel,
      ),
      join: joinSettings(controls.deps.env ?? process.env),
      policy,
      sso: { providers: providers.map(providerSummary) },
      scim: scimStatus(controls.deps.env ?? process.env),
      otel: { configured: otelConfigured(controls.deps.env ?? process.env) },
      actionRecordRetentionDays: ACTION_RECORD_RETENTION_DAYS,
    });
  });

  routes.put("/capabilities", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const parsed = capabilityInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success || !isCapability(parsed.data.capability)) {
      return context.json(
        { error: "Name a capability, a scope and true, false or null." },
        400,
      );
    }
    const input = parsed.data;
    if (input.scopeKind === "organization") input.scopeId = "";
    if (
      input.scopeKind === "role" &&
      !["admin", "user"].includes(input.scopeId)
    ) {
      return context.json({ error: 'A role is "admin" or "user".' }, 400);
    }
    if (input.scopeKind === "group" && !input.scopeId) {
      return context.json({ error: "Name the group." }, 400);
    }
    // G38: team Bots is an enterprise/team feature; refuse turning it on while features are off.
    if (
      input.capability === "teamBots" &&
      input.allowed === true &&
      enterpriseSettings
    ) {
      const refusal = teamFeaturesRefusal(await enterpriseSettings.orgPolicy());
      if (refusal) return context.json({ error: refusal }, 409);
    }
    await controls.store.setCapability(input, context.var.actor.email);
    await controls.refresh();
    await recordAuditEvent(controls.deps.auditStore, {
      eventType: "capability.changed",
      targetType: "capability",
      targetId: input.capability,
      actorUserId: context.var.actor.id,
      payload: { ...input, by: context.var.actor.email },
    });
    return context.json({ saved: input });
  });

  routes.put("/settings/:key", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const key = context.req.param("key") as keyof EnterpriseSettings;
    const schema = settingInputs[key];
    if (!schema) return context.json({ error: "Unknown setting." }, 400);
    const raw = (await context.req.json().catch(() => null)) as {
      value?: unknown;
    } | null;
    const parsed = schema.safeParse(raw?.value);
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid value." },
        400,
      );
    }
    // Requiring SSO with nothing to sign in through leaves only the break-glass addresses able to.
    if (
      key === "ssoRequired" &&
      parsed.data === true &&
      !(await hasIdentityProvider(controls.deps.database))
    )
      return context.json(
        {
          error:
            "Register an identity provider before requiring SSO, or nobody but the break-glass administrators can sign in.",
        },
        409,
      );
    const before = (await controls.store.settings())[key];
    await controls.store.setSetting(
      key,
      parsed.data as never,
      context.var.actor.email,
    );
    await controls.refresh();
    await recordAuditEvent(controls.deps.auditStore, {
      eventType: "enterprise.setting_changed",
      targetType: "enterprise_setting",
      targetId: key,
      actorUserId: context.var.actor.id,
      payload: {
        setting: key,
        before,
        after: parsed.data,
        by: context.var.actor.email,
      },
    });
    // Sign-in is checked only when a session is made, so turning SSO-required on must end the
    // sessions made before it, or everyone already signed in another way stays in. Every time it is
    // saved on, not only on the change: a failed attempt is then put right by saving again.
    if (key === "ssoRequired" && parsed.data === true) {
      const ended = await revokeSessionsWithoutSso(
        controls.deps.database,
        controls.deps.initialAdminEmails ?? [],
        context.var.actor.id,
      );
      await recordAuditEvent(controls.deps.auditStore, {
        eventType: "auth.sessions_revoked",
        targetType: "enterprise_setting",
        targetId: key,
        actorUserId: context.var.actor.id,
        payload: { reason: "sso_required", ended },
      });
    }
    return context.json({ key, value: parsed.data });
  });

  routes.put("/network", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const parsed = networkInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid policy." },
        400,
      );
    }
    const rules = parseEgressRules(parsed.data.rules);
    if (!rules.ok) return context.json({ error: rules.error }, 400);
    const input = {
      ...parsed.data,
      scopeId:
        parsed.data.scopeKind === "organization" ? "" : parsed.data.scopeId,
      rules: rules.rules,
    };
    if (input.scopeKind === "group" && !input.scopeId) {
      return context.json({ error: "Name the group." }, 400);
    }
    await controls.store.setNetworkPolicy(input, context.var.actor.email);
    await controls.refresh();
    void controls.pushNetworkPolicies();
    await recordAuditEvent(controls.deps.auditStore, {
      eventType: "network_policy.changed",
      targetType: "network_policy",
      targetId:
        input.scopeKind === "group" ? `group:${input.scopeId}` : "organization",
      actorUserId: context.var.actor.id,
      payload: {
        scopeKind: input.scopeKind,
        scopeId: input.scopeId,
        mode: input.mode,
        locked: input.locked,
        ruleCount: input.rules.length,
        rules: input.rules,
        by: context.var.actor.email,
      },
    });
    return context.json({ saved: input });
  });

  routes.delete("/network/:scopeKind", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const scopeKind = context.req.param("scopeKind");
    if (scopeKind !== "organization" && scopeKind !== "group") {
      return context.json({ error: "organization or group." }, 400);
    }
    const scopeId =
      scopeKind === "group" ? (context.req.query("group") ?? "") : "";
    const removed = await controls.store.removeNetworkPolicy(
      scopeKind,
      scopeId,
    );
    await controls.refresh();
    void controls.pushNetworkPolicies();
    await recordAuditEvent(controls.deps.auditStore, {
      eventType: "network_policy.removed",
      targetType: "network_policy",
      targetId: scopeKind === "group" ? `group:${scopeId}` : "organization",
      actorUserId: context.var.actor.id,
      payload: { scopeKind, scopeId, removed, by: context.var.actor.email },
    });
    return context.json({ removed });
  });

  routes.get("/models/usage", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const days = Math.min(
      Math.max(Number(context.req.query("days") ?? 30) || 30, 1),
      365,
    );
    const summary = await controls.store.modelUsageSummary(days);
    const recent = await controls.store.recentModelUsage(50);
    const emails = await controls.store.usersById([
      ...new Set(recent.flatMap((row) => (row.userId ? [row.userId] : []))),
    ]);
    return context.json({
      days,
      summary,
      recent: recent.map((row) => ({
        ...row,
        email: row.userId ? (emails.get(row.userId) ?? null) : null,
      })),
    });
  });

  routes.post("/model-gateway/check", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const gateway = modelGatewaySettings(
      controls.deps.env ?? process.env,
      controls.deps.builtInModel,
    );
    if (!gateway.baseUrl) {
      return context.json(
        {
          reachable: false,
          status: null,
          latencyMs: 0,
          error:
            "No internal gateway is configured; built-in Bots call the provider's public API.",
        },
        400,
      );
    }
    return context.json(await probeModelGateway(gateway.baseUrl));
  });

  routes.get("/actions", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const limit = Number(context.req.query("limit") ?? 100) || 100;
    return context.json({ actions: await controls.store.actions(limit) });
  });

  routes.post("/people/:userId/terminate-computers", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const result = await controls.terminateMemberComputers(
      context.req.param("userId"),
      {
        id: context.var.actor.id,
        email: context.var.actor.email,
      },
    );
    return context.json(result);
  });

  routes.post("/computers/terminate-inactive", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const result = await controls.terminateInactiveComputers();
    return context.json(
      result ?? {
        stopped: [],
        skipped: "another server is sweeping, or the sweep is off",
      },
    );
  });

  /* ------------------------------ Wave 4: governance ------------------------------ */

  const governanceUnavailable = (context: Context) =>
    context.json(
      {
        error: "Roster, policy and metering are not available on this server.",
      },
      503,
    );

  routes.get("/roster", async (context) => {
    if (!governanceStore) return governanceUnavailable(context);
    return context.json({ roster: await governanceStore.roster() });
  });

  routes.post("/roster", async (context) => {
    if (!governanceStore) return governanceUnavailable(context);
    const parsed = rosterInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid roster." },
        400,
      );
    }
    const added = await governanceStore.upsertRoster(
      parsed.data.entries,
      context.var.actor.email,
    );
    await auditGovernance(context, {
      eventType: "roster.updated",
      targetType: "roster",
      actorUserId: context.var.actor.id,
      payload: {
        added,
        emails: parsed.data.entries.map((entry) => entry.email.toLowerCase()),
        by: context.var.actor.email,
      },
    });
    return context.json({
      added,
      roster: await governanceStore.roster(),
    });
  });

  routes.delete("/roster/:email", async (context) => {
    if (!governanceStore) return governanceUnavailable(context);
    const email = decodeURIComponent(context.req.param("email"));
    const removed = await governanceStore.removeRoster(email);
    if (removed) {
      await auditGovernance(context, {
        eventType: "roster.removed",
        targetType: "roster",
        targetId: email.toLowerCase(),
        actorUserId: context.var.actor.id,
        payload: { email: email.toLowerCase(), by: context.var.actor.email },
      });
    }
    return context.json({ removed });
  });

  routes.put("/policy", async (context) => {
    if (!governanceStore) return governanceUnavailable(context);
    const parsed = policyInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid policy." },
        400,
      );
    }
    const saved = await governanceStore.setPolicy(
      parsed.data.version,
      parsed.data.body,
      context.var.actor.email,
    );
    await auditGovernance(context, {
      eventType: "policy.published",
      targetType: "policy",
      targetId: saved.version,
      actorUserId: context.var.actor.id,
      payload: { version: saved.version, by: context.var.actor.email },
    });
    return context.json({
      policy: { ...saved, updatedAt: new Date().toISOString() },
    });
  });

  routes.get("/policy/acceptances", async (context) => {
    if (!governanceStore) return governanceUnavailable(context);
    const current = await governanceStore.currentPolicy();
    if (!current.version) {
      return context.json({
        policy: current,
        accepted: [],
        pending: [],
      });
    }
    const report = await governanceStore.acceptanceReport(current.version);
    return context.json({ policy: current, ...report });
  });

  routes.get("/people/:userId/dsr", async (context) => {
    const controls = enterpriseControls();
    const database = controls?.deps.database;
    if (!database) return governanceUnavailable(context);
    try {
      const exported = await exportPersonData(
        database,
        context.req.param("userId"),
      );
      if (governanceStore) {
        await governanceStore
          .recordDsr({
            userId: exported.user.id,
            email: exported.user.email,
            kind: "export",
            requestedBy: context.var.actor.email,
            summary: exported.counts,
          })
          .catch(() => undefined);
      }
      await auditGovernance(context, {
        eventType: "person.dsr_exported",
        targetType: "person",
        targetId: exported.user.id,
        actorUserId: context.var.actor.id,
        payload: {
          email: exported.user.email,
          counts: exported.counts,
          by: context.var.actor.email,
        },
      });
      return context.json({ export: exported });
    } catch (error) {
      if (error instanceof DsrError) {
        return context.json({ error: error.message }, error.status);
      }
      throw error;
    }
  });

  routes.post("/people/:userId/dsr/erase", async (context) => {
    const controls = enterpriseControls();
    const database = controls?.deps.database;
    if (!database)
      return context.json(
        {
          error:
            "Data-subject erasure is not available on this server: enterprise controls are not running.",
          hint: "Send includeAccount: true to delete everything (owned rows, the user row and its cascades; audit trail kept); omit it to keep the account.",
        },
        503,
      );
    const body = (await context.req.json().catch(() => null)) as {
      confirmEmail?: unknown;
      includeAccount?: unknown;
    } | null;
    if (
      typeof body?.confirmEmail !== "string" ||
      (body.includeAccount !== undefined &&
        typeof body.includeAccount !== "boolean")
    ) {
      return context.json(
        {
          error:
            "confirmEmail (the person's address) is required; includeAccount must be a boolean.",
          hint: "Send includeAccount: true to delete everything: owned rows, the user row and everything that cascades from it (audit trail is kept). Omit it to delete owned rows only and keep the account.",
        },
        400,
      );
    }
    try {
      const result = await erasePersonData(
        database,
        controls?.deps.auditStore,
        {
          userId: context.req.param("userId"),
          confirmEmail: body.confirmEmail,
          requestedBy: context.var.actor.email,
          includeAccount: body.includeAccount === true,
        },
      );
      if (governanceStore) {
        await governanceStore
          .recordDsr({
            userId: result.userId,
            email: result.email,
            kind: "deletion",
            requestedBy: context.var.actor.email,
            summary: result.erased,
          })
          .catch(() => undefined);
      }
      return context.json({ erased: result });
    } catch (error) {
      if (error instanceof DsrError) {
        return context.json({ error: error.message }, error.status);
      }
      throw error;
    }
  });

  routes.get("/usage", async (context) => {
    if (!governanceStore) return governanceUnavailable(context);
    const days = Number(context.req.query("days") ?? 30) || 30;
    const userId = context.req.query("userId") || undefined;
    return context.json(await governanceStore.usageSummary({ days, userId }));
  });

  routes.get("/usage/prices", async (context) => {
    if (!governanceStore) return governanceUnavailable(context);
    return context.json({ prices: await governanceStore.prices() });
  });

  routes.put("/usage/prices", async (context) => {
    if (!governanceStore) return governanceUnavailable(context);
    const parsed = priceInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid price." },
        400,
      );
    }
    const price = await governanceStore.setPrice(
      parsed.data,
      context.var.actor.email,
    );
    await auditGovernance(context, {
      eventType: "usage.price_changed",
      targetType: "model_price",
      targetId: price.model,
      actorUserId: context.var.actor.id,
      payload: { ...price, by: context.var.actor.email },
    });
    return context.json({ price });
  });

  routes.post("/usage", async (context) => {
    if (!governanceStore) return governanceUnavailable(context);
    const parsed = usageInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid usage." },
        400,
      );
    }
    const recorded = await governanceStore.recordUsage(parsed.data);
    return context.json({ recorded });
  });

  // G37/G38: seats, spend caps, trials, org controls and service accounts, on the same admin guard.
  if (enterpriseSettings && governanceStore) {
    const auditStore =
      enterpriseExtras?.auditStore ?? enterpriseControls()?.deps.auditStore;
    const extras = createEnterpriseSettingsRoutes(
      {
        ...enterpriseExtras,
        settings: enterpriseSettings,
        governance: governanceStore,
        ...(auditStore ? { auditStore } : {}),
      },
      requireUser,
    );
    routes.route("/", extras);
  }

  return routes;
}

/** Put one governance change on the audit trail; never fatal, matching every other audit write. */
async function auditGovernance(
  _context: Context<{ Variables: AppVariables }>,
  event: Parameters<typeof recordAuditEvent>[1],
) {
  void _context;
  const store = enterpriseControls()?.deps.auditStore;
  if (!store) return;
  await recordAuditEvent(store, event).catch(() => undefined);
}
