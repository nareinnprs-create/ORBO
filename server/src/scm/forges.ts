/**
 * SCM/PR integration (G26): the forge vocabulary and the pure parsers.
 *
 * Four forges are supported: GitHub (github.com and GitHub Enterprise Server), GitLab
 * (gitlab.com and self-managed), Bitbucket Cloud and Bitbucket Server. Each has its own REST shape
 * for "pull request checks / statuses", its own CODEOWNERS lookup and its own PR-for-branch query,
 * so each forge gets a small adapter (`forgeFor`) with the same four operations. Nothing here
 * dials the network directly: every adapter takes an injected fetch so tests pin the request.
 *
 * GOVERNANCE. A repo allowlist (`scm_repo_allowlist` rows, `scm/repos.ts`) gates every read and
 * write: a repo not on the list is refused before any forge is called. PR writes (review, comment,
 * merge) are not performed here; review workflows are read + draft + approval-gated comment through
 * the ordinary governed path (`scm/review.ts`).
 */

export type ForgeKind =
  | "github"
  | "gitlab"
  | "bitbucket"
  | "bitbucket-server"
  | "gitea";

export type ForgeConfig = {
  kind: ForgeKind;
  /** API base: `https://api.github.com`, `https://ghe.example.com/api/v3`, `https://gitlab.com/api/v4`, ... */
  apiUrl: string;
  /** The token presented as bearer (GitHub/GitLab) or Basic (Bitbucket). */
  token: string;
  /** GitHub Enterprise / Bitbucket Server / self-managed GitLab: the host the API lives on. */
  webUrl?: string;
};

/** One repository, as `owner/name` (GitHub, Bitbucket) or `group/project` (GitLab). */
export type RepoRef = { owner: string; name: string };

export function parseRepoRef(raw: string): RepoRef | null {
  const value = raw.trim();
  const match =
    /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)\/([A-Za-z0-9_.-]+)$/.exec(value);
  if (!match) return null;
  return { owner: match[1] as string, name: match[2] as string };
}

export function repoKey(ref: RepoRef): string {
  return `${ref.owner}/${ref.name}`;
}

/** The check states every forge's statuses are normalised to. */
export type CheckState = "success" | "failure" | "pending" | "neutral";

export type PrCheck = {
  name: string;
  state: CheckState;
  url: string | null;
  description: string | null;
};

/** A pull/merge request summary. */
export type PullRequest = {
  id: string;
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  author: string | null;
  sourceBranch: string;
  targetBranch: string;
  url: string;
  /** The head commit the checks belong to. */
  headSha: string | null;
};

export type PullRequestStatus = {
  pullRequest: PullRequest;
  checks: PrCheck[];
  /** The roll-up: failure if any check failed, pending if any is still running, else success. */
  state: CheckState;
  /** Whether the pull request is mergeable, when the forge says so. Null when unknown. */
  mergeable: boolean | null;
};

/** Normalise a forge-specific conclusion into the four states. */
export function normaliseCheckState(
  raw: string | null | undefined,
): CheckState {
  const value = (raw ?? "").toLowerCase();
  if (
    [
      "success",
      "successful",
      "passed",
      "pass",
      "ok",
      "neutral",
      "skipped",
    ].includes(value)
  )
    return value === "neutral" || value === "skipped" ? "neutral" : "success";
  if (
    [
      "failure",
      "failed",
      "fail",
      "error",
      "errored",
      "cancelled",
      "canceled",
      "timed_out",
      "timedout",
      "action_required",
      "startup_failure",
    ].includes(value)
  )
    return "failure";
  if (
    [
      "pending",
      "queued",
      "in_progress",
      "running",
      "expected",
      "waiting",
      "created",
    ].includes(value)
  )
    return "pending";
  return "neutral";
}

/** Roll a list of checks into one state. */
export function rollUp(checks: readonly PrCheck[]): CheckState {
  if (checks.some((check) => check.state === "failure")) return "failure";
  if (checks.some((check) => check.state === "pending")) return "pending";
  if (checks.length === 0) return "neutral";
  return "success";
}

/**
 * CODEOWNERS rules, parsed: `pattern owners…`, with `#` comments and blank lines dropped. The
 * patterns follow CODEOWNERS' gitignore-like syntax; the last matching rule wins, which is the
 * documented GitHub/GitLab behaviour.
 */
export type CodeOwnerRule = { pattern: string; owners: string[] };

export function parseCodeowners(text: string): CodeOwnerRule[] {
  const rules: CodeOwnerRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    if (!pattern || owners.length === 0) continue;
    rules.push({ pattern, owners });
  }
  return rules;
}

/** Convert one CODEOWNERS pattern to a regexp over a repo-relative POSIX path. */
function patternToRegExp(pattern: string): RegExp {
  let source = "";
  let i = 0;
  if (pattern.startsWith("/")) i = 1;
  const anchored = pattern.startsWith("/") || pattern.includes("/");
  const body = pattern.slice(i);
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string;
    if (char === "*") {
      if (body[index + 1] === "*") {
        source += ".*";
        index += 1;
      } else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else if (
      char === "." ||
      char === "+" ||
      char === "(" ||
      char === ")" ||
      char === "|" ||
      char === "^" ||
      char === "$" ||
      char === "{" ||
      char === "}" ||
      char === "[" ||
      char === "]" ||
      char === "\\"
    ) {
      source += `\\${char}`;
    } else source += char;
  }
  return new RegExp(
    `${anchored ? "^" : "(^|/)"}${source}${body.endsWith("/") ? "" : "(/|$)"}`,
  );
}

/** The owners of one repo-relative path: the last matching rule, or an empty list. */
export function ownersForPath(
  rules: readonly CodeOwnerRule[],
  path: string,
): string[] {
  const normalised = path.replace(/^\/+/, "");
  let owners: string[] = [];
  for (const rule of rules) {
    if (patternToRegExp(rule.pattern).test(normalised)) owners = rule.owners;
  }
  return owners;
}

/** How one forge is reached, from the deployment's SCM configuration (see `scm/config.ts`). */
export type ForgeRequest = (
  url: string,
  init: RequestInit,
) => Promise<{ ok: boolean; status: number; json: unknown; text: string }>;

export const defaultForgeFetch: ForgeRequest = async (url, init) => {
  const response = await fetch(url, init);
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON; callers that need a body use `text`.
  }
  return { ok: response.ok, status: response.status, json, text };
};

export type ForgeAdapter = {
  kind: ForgeKind;
  /** All open pull requests whose source branch is `branch` (PR-for-branch query). */
  pullRequestsForBranch(repo: RepoRef, branch: string): Promise<PullRequest[]>;
  /** One pull request by number. */
  pullRequest(repo: RepoRef, number: number): Promise<PullRequest>;
  /** The checks for a pull request, by its number. */
  checksForPullRequest(repo: RepoRef, number: number): Promise<PrCheck[]>;
  /** The CODEOWNERS file for the default branch, parsed; empty when the repo has none. */
  codeowners(repo: RepoRef): Promise<CodeOwnerRule[]>;
  /** The head commit's statuses for a branch (the branch status endpoint). */
  branchStatus(repo: RepoRef, branch: string): Promise<PrCheck[]>;
  /** Post one comment on a pull request (G26 review workflow). */
  commentOnPullRequest(
    repo: RepoRef,
    number: number,
    body: string,
  ): Promise<{ posted: boolean; url: string | null }>;
};

export class ForgeError extends Error {
  override name = "ForgeError";
  constructor(
    readonly forge: ForgeKind,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
