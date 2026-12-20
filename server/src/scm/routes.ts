/**
 * `/api/scm` (G26): the repository allowlist, PR status polling, CODEOWNERS and the review
 * workflow draft. Mounted only where the deployment built an SCM service.
 *
 * Allowlist writes are administrator-only and audited. Reads (poll, codeowners, review draft) are
 * open to any signed-in person for allowlisted repos — they are reads of code the deployment
 * already allowed. A review comment is a governed write through `postReviewComment`, which asks
 * the approval gate.
 */
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import { requireAdmin } from "../auth/guards";
import { allowServiceAccount } from "../auth/service-account";
import { allowlistInputSchema, type ScmService } from "./service";

export function createScmRoutes(
  service: ScmService,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  /** G38: accept a scoped service-account token (read scope) as well as a signed-in person. */
  serviceAccounts?: {
    settings: import("../admin/enterprise-store").EnterpriseSettingsStore;
    auditStore?: import("../audit").AuditStore;
  },
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use(
    "*",
    serviceAccounts
      ? allowServiceAccount(
          serviceAccounts.settings,
          requireUser,
          "read",
          serviceAccounts.auditStore,
        )
      : requireUser,
  );

  const parseForge = (value: string) => {
    const allowed = [
      "github",
      "gitlab",
      "bitbucket",
      "bitbucket-server",
      "gitea",
    ] as const;
    return (allowed as readonly string[]).includes(value)
      ? (value as (typeof allowed)[number])
      : null;
  };

  routes.onError((error, context) => {
    if (
      error instanceof Error &&
      /allowlist|read-only|not connected|retried in|owner\/name/.test(
        error.message,
      )
    ) {
      return context.json({ error: error.message }, 403);
    }
    console.error(
      JSON.stringify({
        type: "scm-route-error",
        name: error.name,
        path: context.req.path,
      }),
    );
    return context.json({ error: "SCM is unavailable. Try again." }, 503);
  });

  /** The allowlist, and which forges this deployment has connected (a boolean, never a token). */
  routes.get("/", async (context) => {
    const rows = await service.listAllowlist();
    return context.json({
      allowlist: rows.map((row) => ({
        id: row.id,
        forge: row.forge,
        pattern: row.pattern,
        allowWrites: row.allowWrites,
        addedBy: row.addedBy,
        createdAt: row.createdAt,
      })),
    });
  });

  routes.post("/allowlist", async (context) => {
    const forbidden = requireAdmin(context);
    if (forbidden) return forbidden;
    const parsed = allowlistInputSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        {
          error:
            "Send a forge, a pattern (owner/name or owner/*) and allowWrites.",
        },
        400,
      );
    }
    try {
      const row = await service.addAllowlist({
        forge: parsed.data.forge,
        pattern: parsed.data.pattern,
        allowWrites: parsed.data.allowWrites === true,
        addedBy: context.var.actor.id,
      });
      return context.json({ row });
    } catch (error) {
      return context.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "That pattern is not valid.",
        },
        400,
      );
    }
  });

  routes.delete("/allowlist/:id", async (context) => {
    const forbidden = requireAdmin(context);
    if (forbidden) return forbidden;
    const removed = await service.removeAllowlist(
      context.req.param("id"),
      context.var.actor.id,
    );
    if (!removed)
      return context.json({ error: "That allowlist row was not found." }, 404);
    return context.json({ ok: true });
  });

  /** PRs whose source branch is `branch`, with checks polled for each. */
  routes.get("/pull-requests", async (context) => {
    const forge = parseForge(context.req.query("forge") ?? "");
    const repo = context.req.query("repo") ?? "";
    const branch = context.req.query("branch") ?? "";
    if (!forge || !repo || !branch)
      return context.json(
        { error: "forge, repo and branch are required." },
        400,
      );
    const entries = await service.pollBranch(forge, repo, branch);
    return context.json({ entries });
  });

  routes.get("/pull-requests/:number", async (context) => {
    const forge = parseForge(context.req.query("forge") ?? "");
    const repo = context.req.query("repo") ?? "";
    const number = Number(context.req.param("number"));
    if (!forge || !repo || !Number.isInteger(number) || number <= 0)
      return context.json(
        { error: "forge, repo and a PR number are required." },
        400,
      );
    return context.json({
      entry: await service.pollPullRequest(forge, repo, number),
    });
  });

  routes.get("/codeowners", async (context) => {
    const forge = parseForge(context.req.query("forge") ?? "");
    const repo = context.req.query("repo") ?? "";
    if (!forge || !repo)
      return context.json({ error: "forge and repo are required." }, 400);
    return context.json({ rules: await service.codeowners(forge, repo) });
  });

  routes.post("/review", async (context) => {
    const body = (await context.req.json().catch(() => null)) as {
      forge?: unknown;
      repo?: unknown;
      number?: unknown;
      changedFiles?: unknown;
    } | null;
    const forge = parseForge(typeof body?.forge === "string" ? body.forge : "");
    const repo = typeof body?.repo === "string" ? body.repo : "";
    const number = typeof body?.number === "number" ? body.number : NaN;
    if (!forge || !repo || !Number.isInteger(number) || number <= 0)
      return context.json(
        { error: "forge, repo and a PR number are required." },
        400,
      );
    const files = Array.isArray(body?.changedFiles)
      ? body.changedFiles
          .filter((item): item is string => typeof item === "string")
          .slice(0, 100)
      : [];
    return context.json({
      review: await service.review(forge, repo, number, files),
    });
  });

  return routes;
}
