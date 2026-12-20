/**
 * SCM/PR integration (G26): the governed service behind `/api/scm` and the Bot tools.
 *
 * Three things, each a decision rather than plumbing:
 *
 * 1. THE REPO ALLOWLIST. Every read and write names a repo and a forge; the service checks the
 *    deployment's allowlist (`scm_repo_allowlist`) first. An empty allowlist allows nothing, so a
 *    deployment that has not named its repos cannot reach any. A write (comment, review draft)
 *    additionally needs `allowWrites` on the matching row.
 *
 * 2. PR STATUS POLLING WITH CACHES AND BACKOFFS. A poll asks each allowed open PR for its checks;
 *    answers are cached for a short TTL (default 30 s) so a page or a Bot asking twice in a minute
 *    costs one forge call, and a forge that just failed is backed off exponentially (1 s, 2 s, 4 s
 *    … capped at 60 s) rather than hammered. `poll` returns each PR's rolled-up state.
 *
 * 3. PR REVIEW WORKFLOW. `review` produces a draft review (summary, check state, CODEOWNERS for the
 *    changed files when given, and a checklist). Posting it as a comment goes through the approval
 *    gate first and is refused for read-only repos — the gate decides, this module only asks.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { ApprovalGate } from "../approvals/types";
import {
  ApprovalRefusedError,
  currentApprovalContext,
} from "../approvals/types";
import {
  type AuditEventType,
  type AuditInitiator,
  type AuditStore,
  recordAuditEvent,
} from "../audit";
import type { Database } from "../db/client";
import { scmRepoAllowlist } from "../db/schema/sends";
import { adapterFor } from "./adapters";
import {
  type ForgeConfig,
  type ForgeKind,
  ownersForPath,
  parseRepoRef,
  repoKey,
  rollUp,
} from "./forges";

export const SCM_FORGES = [
  "github",
  "gitlab",
  "bitbucket",
  "bitbucket-server",
  "gitea",
] as const;

export type ScmRepoRow = {
  id: string;
  forge: ForgeKind;
  pattern: string;
  allowWrites: boolean;
  addedBy: string;
  createdAt: Date;
};

/** `owner/name` or `owner/*`; case-insensitive, owner exact. */
export function allowlistMatches(pattern: string, repo: string): boolean {
  const [patOwner, patName] = pattern.toLowerCase().split("/");
  const [repoOwner, repoName] = repo.toLowerCase().split("/");
  if (!patOwner || !patName || !repoOwner || !repoName) return false;
  if (patOwner !== repoOwner) return false;
  return patName === "*" || patName === repoName;
}

/** The matching row for a repo: the most specific one (exact name beats `owner/*`). */
export function matchingRow(
  rows: readonly ScmRepoRow[],
  forge: ForgeKind,
  repo: string,
): ScmRepoRow | null {
  const candidates = rows.filter(
    (row) => row.forge === forge && allowlistMatches(row.pattern, repo),
  );
  if (candidates.length === 0) return null;
  return (
    candidates.find((row) => !row.pattern.endsWith("/*")) ??
    candidates[0] ??
    null
  );
}

export type ScmStore = {
  list(): Promise<ScmRepoRow[]>;
  add(input: {
    forge: ForgeKind;
    pattern: string;
    allowWrites: boolean;
    addedBy: string;
  }): Promise<ScmRepoRow>;
  remove(id: string): Promise<boolean>;
};

export function createScmStore(database: Database): ScmStore {
  return {
    async list() {
      const rows = await database
        .select()
        .from(scmRepoAllowlist)
        .orderBy(scmRepoAllowlist.forge, scmRepoAllowlist.pattern);
      return rows.map((row) => ({
        id: row.id,
        forge: row.forge as ForgeKind,
        pattern: row.pattern,
        allowWrites: row.allowWrites,
        addedBy: row.addedBy,
        createdAt: row.createdAt,
      }));
    },
    async add(input) {
      const id = `scm_${crypto.randomUUID()}`;
      const [row] = await database
        .insert(scmRepoAllowlist)
        .values({
          id,
          forge: input.forge,
          pattern: input.pattern,
          allowWrites: input.allowWrites,
          addedBy: input.addedBy,
        })
        .onConflictDoUpdate({
          target: [scmRepoAllowlist.forge, scmRepoAllowlist.pattern],
          set: { allowWrites: input.allowWrites },
        })
        .returning();
      if (!row)
        throw new Error("The repository allowlist row could not be saved.");
      return {
        id: row.id,
        forge: row.forge as ForgeKind,
        pattern: row.pattern,
        allowWrites: row.allowWrites,
        addedBy: row.addedBy,
        createdAt: row.createdAt,
      };
    },
    async remove(id) {
      const deleted = await database
        .delete(scmRepoAllowlist)
        .where(eq(scmRepoAllowlist.id, id))
        .returning({ id: scmRepoAllowlist.id });
      return deleted.length > 0;
    },
  };
}

/** The forge connections, keyed by forge: from env at boot, or set by the admin route. */
export type ScmForgeRegistry = {
  get(forge: ForgeKind): ForgeConfig | null;
  set(forge: ForgeKind, config: ForgeConfig | null): void;
};

/**
 * Forge credentials from the environment, all-or-nothing per forge:
 * `ORBO_SCM_<FORGE>_TOKEN` plus `ORBO_SCM_<FORGE>_API_URL` (defaults to the public API).
 */
export function scmForgeRegistryFromEnv(
  env: Record<string, string | undefined>,
): ScmForgeRegistry {
  const configs = new Map<ForgeKind, ForgeConfig>();
  const defaults: Record<ForgeKind, string> = {
    github: "https://api.github.com",
    gitlab: "https://gitlab.com/api/v4",
    bitbucket: "https://api.bitbucket.org/2.0",
    "bitbucket-server": "",
    gitea: "",
  };
  const names: Record<ForgeKind, string> = {
    github: "GITHUB",
    gitlab: "GITLAB",
    bitbucket: "BITBUCKET",
    "bitbucket-server": "BITBUCKET_SERVER",
    gitea: "GITEA",
  };
  for (const forge of SCM_FORGES) {
    const token = env[`ORBO_SCM_${names[forge]}_TOKEN`]?.trim() ?? "";
    const apiUrl =
      env[`ORBO_SCM_${names[forge]}_API_URL`]?.trim() || defaults[forge];
    if (token && apiUrl) {
      configs.set(forge, {
        kind: forge,
        apiUrl,
        token,
        ...(env[`ORBO_SCM_${names[forge]}_WEB_URL`]?.trim()
          ? { webUrl: env[`ORBO_SCM_${names[forge]}_WEB_URL`]?.trim() }
          : {}),
      });
    }
  }
  return {
    get: (forge) => configs.get(forge) ?? null,
    set: (forge, config) => {
      if (config) configs.set(forge, config);
      else configs.delete(forge);
    },
  };
}

export type ScmServiceOptions = {
  store: ScmStore;
  forges: ScmForgeRegistry;
  /** Injected for tests; production uses global fetch. */
  fetch?: Parameters<typeof adapterFor>[1];
  approvalGate?: ApprovalGate;
  auditStore?: AuditStore;
  /** Cache TTL for poll answers, ms (default 30 s). */
  cacheTtlMs?: number;
  now?: () => Date;
};

export type PrPollEntry = {
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "success" | "failure" | "pending" | "neutral";
  checks: { name: string; state: string; url: string | null }[];
};

export type ScmService = ReturnType<typeof createScmService>;

export function createScmService(options: ScmServiceOptions) {
  const now = options.now ?? (() => new Date());
  const ttl = options.cacheTtlMs ?? 30_000;
  /** Poll cache: key `${forge}:${repo}#${number}` → answer and expiry. */
  const pollCache = new Map<string, { at: number; entry: PrPollEntry }>();
  /** Per-forge backoff: consecutive failures and the next time the forge may be asked. */
  const backoff = new Map<ForgeKind, { failures: number; until: number }>();

  const adapterForForge = (forge: ForgeKind) => {
    const config = options.forges.get(forge);
    if (!config) return null;
    return { config, adapter: adapterFor(config, options.fetch) };
  };

  /** Throws a plain refusal string when the forge is unconfigured or backing off. */
  function forgeReady(forge: ForgeKind): string | null {
    if (!options.forges.get(forge))
      return `${forge} is not connected on this deployment. An administrator can set its token.`;
    const state = backoff.get(forge);
    if (state && state.until > now().getTime())
      return `${forge} is answering slowly and is being retried in ${Math.ceil((state.until - now().getTime()) / 1000)}s.`;
    return null;
  }

  function noteForgeFailure(forge: ForgeKind) {
    const state = backoff.get(forge) ?? { failures: 0, until: 0 };
    const failures = state.failures + 1;
    // Exponential backoff: 1 s, 2 s, 4 s … capped at 60 s.
    const delay = Math.min(60_000, 1_000 * 2 ** (failures - 1));
    backoff.set(forge, { failures, until: now().getTime() + delay });
  }
  function noteForgeSuccess(forge: ForgeKind) {
    backoff.delete(forge);
  }

  async function allowed(
    forge: ForgeKind,
    repo: string,
    needWrites: boolean,
  ): Promise<ScmRepoRow> {
    const rows = await options.store.list();
    const row = matchingRow(rows, forge, repo);
    if (!row) {
      throw new Error(
        `${repo} is not on this deployment's ${forge} repository allowlist. An administrator adds repositories under SCM.`,
      );
    }
    if (needWrites && !row.allowWrites) {
      throw new Error(
        `${repo} is read-only on this deployment's allowlist, so writes are refused.`,
      );
    }
    return row;
  }

  return {
    async listAllowlist(): Promise<ScmRepoRow[]> {
      return options.store.list();
    },
    async addAllowlist(input: {
      forge: ForgeKind;
      pattern: string;
      allowWrites: boolean;
      addedBy: string;
    }): Promise<ScmRepoRow> {
      const pattern = input.pattern.trim();
      const match =
        /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)\/([A-Za-z0-9_.-]+|\*)$/.exec(
          pattern,
        );
      if (!match) {
        throw new Error("A repository pattern is `owner/name` or `owner/*`.");
      }
      const row = await options.store.add({ ...input, pattern });
      if (options.auditStore) {
        await recordAuditEvent(options.auditStore, {
          eventType: "configuration.changed",
          targetType: "scm_repo",
          targetId: row.id,
          payload: {
            actor: input.addedBy,
            change: "scm_repo_allowed",
            forge: row.forge,
            pattern: row.pattern,
            allowWrites: row.allowWrites,
          },
        });
      }
      return row;
    },
    async removeAllowlist(id: string, by: string): Promise<boolean> {
      const removed = await options.store.remove(id);
      if (removed && options.auditStore) {
        await recordAuditEvent(options.auditStore, {
          eventType: "configuration.changed",
          targetType: "scm_repo",
          targetId: id,
          payload: { actor: by, change: "scm_repo_removed" },
        });
      }
      return removed;
    },

    /** Open pull requests whose source branch is `branch`, for an allowlisted repo. */
    async pullRequestsForBranch(
      forge: ForgeKind,
      repoRaw: string,
      branch: string,
    ) {
      const repo = parseRepoRef(repoRaw);
      if (!repo) throw new Error("A repository is `owner/name`.");
      await allowed(forge, repoKey(repo), false);
      const refusal = forgeReady(forge);
      if (refusal) throw new Error(refusal);
      const built = adapterForForge(forge);
      if (!built)
        throw new Error(`${forge} is not connected on this deployment.`);
      try {
        const result = await built.adapter.pullRequestsForBranch(repo, branch);
        noteForgeSuccess(forge);
        return result;
      } catch (error) {
        noteForgeFailure(forge);
        throw error;
      }
    },

    /** Poll one PR's checks (cached; backoff on forge failures). */
    async pollPullRequest(
      forge: ForgeKind,
      repoRaw: string,
      number: number,
    ): Promise<PrPollEntry> {
      const repo = parseRepoRef(repoRaw);
      if (!repo) throw new Error("A repository is `owner/name`.");
      const key = `${forge}:${repoKey(repo)}#${number}`;
      const cached = pollCache.get(key);
      if (cached && cached.at + ttl > now().getTime()) return cached.entry;
      await allowed(forge, repoKey(repo), false);
      const refusal = forgeReady(forge);
      if (refusal) throw new Error(refusal);
      const built = adapterForForge(forge);
      if (!built)
        throw new Error(`${forge} is not connected on this deployment.`);
      try {
        const pr = await built.adapter.pullRequest(repo, number);
        const checks = await built.adapter.checksForPullRequest(repo, number);
        noteForgeSuccess(forge);
        const entry: PrPollEntry = {
          repo: repoKey(repo),
          number: pr.number,
          title: pr.title,
          url: pr.url,
          state: rollUp(checks),
          checks: checks.map((check) => ({
            name: check.name,
            state: check.state,
            url: check.url,
          })),
        };
        pollCache.set(key, { at: now().getTime(), entry });
        return entry;
      } catch (error) {
        noteForgeFailure(forge);
        throw error;
      }
    },

    /** Poll every open PR for a branch, for an allowlisted repo. */
    async pollBranch(
      forge: ForgeKind,
      repoRaw: string,
      branch: string,
    ): Promise<PrPollEntry[]> {
      const prs = await this.pullRequestsForBranch(forge, repoRaw, branch);
      const out: PrPollEntry[] = [];
      for (const pr of prs) {
        out.push(await this.pollPullRequest(forge, repoRaw, pr.number));
      }
      return out;
    },

    /** CODEOWNERS rules for an allowlisted repo (cached with the poll TTL). */
    async codeowners(forge: ForgeKind, repoRaw: string) {
      const repo = parseRepoRef(repoRaw);
      if (!repo) throw new Error("A repository is `owner/name`.");
      await allowed(forge, repoKey(repo), false);
      const refusal = forgeReady(forge);
      if (refusal) throw new Error(refusal);
      const built = adapterForForge(forge);
      if (!built)
        throw new Error(`${forge} is not connected on this deployment.`);
      try {
        const rules = await built.adapter.codeowners(repo);
        noteForgeSuccess(forge);
        return rules;
      } catch (error) {
        noteForgeFailure(forge);
        throw error;
      }
    },

    /**
     * Draft a PR review: the PR, its checks, the owners for the changed files named, and a short
     * checklist. Posting the draft as a comment is a governed write (`postReviewComment`).
     */
    async review(
      forge: ForgeKind,
      repoRaw: string,
      number: number,
      changedFiles: readonly string[] = [],
    ) {
      const entry = await this.pollPullRequest(forge, repoRaw, number);
      const rules = await this.codeowners(forge, repoRaw);
      const owners = [
        ...new Set(changedFiles.flatMap((path) => ownersForPath(rules, path))),
      ];
      const checklist = [
        entry.state === "failure"
          ? "Checks are failing: resolve the failing checks before merging."
          : entry.state === "pending"
            ? "Checks are still running: wait for them before merging."
            : "Checks are green.",
        owners.length > 0
          ? `Request review from: ${owners.join(", ")}.`
          : "No CODEOWNERS match for the files named; pick reviewers from the diff.",
        "Read the diff for correctness, security and tests before approving.",
      ];
      return {
        ...entry,
        changedFiles: [...changedFiles],
        owners,
        checklist,
      };
    },

    /**
     * Post a review comment: allowlist (with writes) → approval gate → forge. The same order as
     * every other governed write: a refusal is audited, a waiting approval suspends the run.
     */
    async postReviewComment(input: {
      forge: ForgeKind;
      repo: string;
      number: number;
      body: string;
      actorId: string;
      botId: string;
      initiator?: AuditInitiator;
    }): Promise<{ posted: boolean; url: string | null }> {
      const repo = parseRepoRef(input.repo);
      if (!repo) throw new Error("A repository is `owner/name`.");
      const key = repoKey(repo);
      await allowed(input.forge, key, true);
      const refusal = forgeReady(input.forge);
      if (refusal) throw new Error(refusal);
      const built = adapterForForge(input.forge);
      if (!built)
        throw new Error(`${input.forge} is not connected on this deployment.`);
      const body = input.body.trim();
      if (!body) throw new Error("A review comment cannot be empty.");
      const audit = async (
        eventType: AuditEventType,
        payload: Record<string, unknown>,
      ) => {
        if (!options.auditStore) return;
        await recordAuditEvent(options.auditStore, {
          eventType,
          targetType: "scm_pr",
          targetId: `${input.forge}:${key}#${input.number}`,
          actorUserId: input.actorId,
          ...(input.initiator ? { initiator: input.initiator } : {}),
          payload,
        });
      };
      if (options.approvalGate) {
        const approval = await options.approvalGate({
          actorId: input.actorId,
          botId: input.botId,
          toolRef: "scm/review_comment",
          effect: "write",
          scope: `${input.forge}:${key}`,
          args: { number: input.number, body },
          target: {
            kind: "scm_pr",
            forge: input.forge,
            repo: key,
            number: input.number,
          },
          continuation: currentApprovalContext(),
        });
        if (approval && "replay" in approval)
          return { posted: false, url: null };
      }
      try {
        const posted = await built.adapter.commentOnPullRequest(
          repo,
          input.number,
          body,
        );
        noteForgeSuccess(input.forge);
        await audit("scm.review_comment", {
          actor: input.actorId,
          bot: input.botId,
          forge: input.forge,
          repo: key,
          number: input.number,
          url: posted.url,
        });
        return posted;
      } catch (error) {
        noteForgeFailure(input.forge);
        await audit("scm.review_comment_refused", {
          actor: input.actorId,
          bot: input.botId,
          forge: input.forge,
          repo: key,
          number: input.number,
          refusal:
            error instanceof ApprovalRefusedError ? "policy" : "forge_error",
          failure: (error instanceof Error
            ? error.message
            : String(error)
          ).slice(0, 400),
        });
        throw error;
      }
    },
  };
}

/** The zod schema the route uses for a new allowlist row. */
export const allowlistInputSchema = z.object({
  forge: z.enum(SCM_FORGES),
  pattern: z.string().trim().min(3).max(200),
  allowWrites: z.boolean().optional(),
});
