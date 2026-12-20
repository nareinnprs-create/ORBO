/**
 * SCM/PR integration (G26): the per-forge adapters.
 *
 * Four REST dialects, one interface (`ForgeAdapter`). Each adapter only speaks HTTP through the
 * injected `ForgeRequest`; the allowlist and the governance live in `scm/service.ts`. The URL
 * shapes are the vendors' published REST APIs:
 *
 * - GitHub / GHE: `/repos/{owner}/{name}/pulls?head={owner}:{branch}&state=open`,
 *   `/pulls/{n}`, `/commits/{sha}/check-runs`, `/commits/{sha}/status`, `/contents/CODEOWNERS`.
 * - GitLab: `/projects/{url-encoded path}/merge_requests?source_branch=&state=opened`,
 *   `/merge_requests/{iid}`, `/merge_requests/{iid}/pipelines`, `/repository/files/CODEOWNERS/raw`.
 * - Bitbucket Cloud: `/repositories/{owner}/{name}/pullrequests?q=source.branch.name="…"`,
 *   `/pullrequests/{id}`, `/pullrequests/{id}/statuses`, `/src/{branch}/CODEOWNERS`.
 * - Bitbucket Server: `/rest/api/1.0/projects/{owner}/repos/{name}/pull-requests?at=refs/heads/…`,
 *   `/pull-requests/{id}`, `/pull-requests/{id}/merge` (statuses via `/commits/{sha}/builds`).
 */
import {
  defaultForgeFetch,
  type ForgeAdapter,
  type ForgeConfig,
  type ForgeKind,
  type ForgeRequest,
  normaliseCheckState,
  type PrCheck,
  type PullRequest,
  parseCodeowners,
  type RepoRef,
} from "./forges";

class ScmHttpError extends Error {
  override name = "ScmHttpError";
  constructor(
    readonly forge: ForgeKind,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function headersFor(config: ForgeConfig): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": "orbo-scm",
  };
  if (config.kind === "gitlab")
    headers.authorization = `Bearer ${config.token}`;
  else if (config.kind === "bitbucket" || config.kind === "bitbucket-server")
    headers.authorization = `Basic ${Buffer.from(`x-token-auth:${config.token}`).toString("base64")}`;
  else headers.authorization = `Bearer ${config.token}`;
  return headers;
}

function makeRequest(
  config: ForgeConfig,
  fetchImpl: ForgeRequest,
): ForgeRequest {
  return async (url, init) => {
    const response = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(20_000),
      headers: {
        ...headersFor(config),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (!response.ok && response.status !== 404) {
      throw new ScmHttpError(
        config.kind,
        response.status,
        `${config.kind} answered ${response.status}.`,
      );
    }
    return response;
  };
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/* ------------------------------------------------------------------ GitHub */

export function createGitHubAdapter(
  config: ForgeConfig,
  fetchImpl: ForgeRequest = defaultForgeFetch,
): ForgeAdapter {
  const request = makeRequest(config, fetchImpl);
  const base = config.apiUrl.replace(/\/+$/, "");
  const repoPath = (repo: RepoRef) =>
    `${base}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;

  const toPr = (raw: unknown): PullRequest => {
    const pr = asRecord(raw);
    const user = asRecord(pr.user);
    const head = asRecord(pr.head);
    const baseRef = asRecord(pr.base);
    return {
      id: String(num(pr.id) ?? num(pr.number) ?? ""),
      number: num(pr.number) ?? 0,
      title: str(pr.title) ?? "",
      state: pr.merged_at
        ? "merged"
        : pr.state === "closed"
          ? "closed"
          : "open",
      author: str(user.login),
      sourceBranch: str(head.ref) ?? "",
      targetBranch: str(baseRef.ref) ?? "",
      url: str(pr.html_url) ?? "",
      headSha: str(head.sha),
    };
  };

  const checkRunsFor = async (
    repo: RepoRef,
    sha: string,
  ): Promise<PrCheck[]> => {
    const [runs, statuses] = await Promise.all([
      request(
        `${repoPath(repo)}/commits/${encodeURIComponent(sha)}/check-runs`,
        { method: "GET" },
      ),
      request(`${repoPath(repo)}/commits/${encodeURIComponent(sha)}/status`, {
        method: "GET",
      }),
    ]);
    const out: PrCheck[] = [];
    if (runs.ok) {
      const list = asRecord(runs.json).check_runs;
      if (Array.isArray(list)) {
        for (const item of list) {
          const run = asRecord(item);
          out.push({
            name: str(run.name) ?? "check",
            state: normaliseCheckState(str(run.conclusion) ?? str(run.status)),
            url: str(run.html_url) ?? str(run.details_url),
            description:
              str(run.output ? asRecord(run.output).title : null) ??
              str(run.status),
          });
        }
      }
    }
    if (statuses.ok) {
      const list = asRecord(statuses.json).statuses;
      if (Array.isArray(list)) {
        for (const item of list) {
          const status = asRecord(item);
          out.push({
            name: str(status.context) ?? "status",
            state: normaliseCheckState(str(status.state)),
            url: str(status.target_url),
            description: str(status.description),
          });
        }
      }
    }
    return out;
  };

  return {
    kind: "github",
    async pullRequestsForBranch(repo, branch) {
      const response = await request(
        `${repoPath(repo)}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${branch}`)}`,
        { method: "GET" },
      );
      if (!response.ok) return [];
      return Array.isArray(response.json) ? response.json.map(toPr) : [];
    },
    async pullRequest(repo, number) {
      const response = await request(`${repoPath(repo)}/pulls/${number}`, {
        method: "GET",
      });
      if (!response.ok)
        throw new ScmHttpError(
          "github",
          response.status,
          `Pull request #${number} was not found.`,
        );
      return toPr(response.json);
    },
    async checksForPullRequest(repo, number) {
      const pr = await this.pullRequest(repo, number);
      return pr.headSha ? checkRunsFor(repo, pr.headSha) : [];
    },
    async codeowners(repo) {
      for (const path of [
        "CODEOWNERS",
        ".github/CODEOWNERS",
        "docs/CODEOWNERS",
      ]) {
        const response = await request(`${repoPath(repo)}/contents/${path}`, {
          method: "GET",
        });
        if (!response.ok) continue;
        const body = asRecord(response.json);
        const content = str(body.content);
        if (!content) continue;
        const text = Buffer.from(
          content.replace(/\s+/g, ""),
          "base64",
        ).toString("utf8");
        return parseCodeowners(text);
      }
      return [];
    },
    async branchStatus(repo, branch) {
      const response = await request(
        `${repoPath(repo)}/commits/${encodeURIComponent(branch)}/status`,
        { method: "GET" },
      );
      if (!response.ok) return [];
      const list = asRecord(response.json).statuses;
      if (!Array.isArray(list)) return [];
      return list.map((item) => {
        const status = asRecord(item);
        return {
          name: str(status.context) ?? "status",
          state: normaliseCheckState(str(status.state)),
          url: str(status.target_url),
          description: str(status.description),
        };
      });
    },
    async commentOnPullRequest(repo, number, body) {
      // Issue comments on a pull request are its conversation comments in GitHub's REST API.
      const response = await request(
        `${repoPath(repo)}/issues/${number}/comments`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body }),
        },
      );
      if (!response.ok)
        throw new ScmHttpError(
          "github",
          response.status,
          `GitHub refused the comment (${response.status}).`,
        );
      return { posted: true, url: str(asRecord(response.json).html_url) };
    },
  };
}

/* ------------------------------------------------------------------ GitLab */

export function createGitLabAdapter(
  config: ForgeConfig,
  fetchImpl: ForgeRequest = defaultForgeFetch,
): ForgeAdapter {
  const request = makeRequest(config, fetchImpl);
  const base = config.apiUrl.replace(/\/+$/, "");
  const projectPath = (repo: RepoRef) =>
    `${base}/projects/${encodeURIComponent(`${repo.owner}/${repo.name}`)}`;
  const toMr = (raw: unknown): PullRequest => {
    const mr = asRecord(raw);
    const author = asRecord(mr.author);
    return {
      id: String(num(mr.id) ?? num(mr.iid) ?? ""),
      number: num(mr.iid) ?? 0,
      title: str(mr.title) ?? "",
      state:
        mr.state === "merged"
          ? "merged"
          : mr.state === "closed"
            ? "closed"
            : "open",
      author: str(author.username),
      sourceBranch: str(mr.source_branch) ?? "",
      targetBranch: str(mr.target_branch) ?? "",
      url: str(mr.web_url) ?? "",
      headSha: str(mr.sha),
    };
  };
  const pipelineChecks = async (
    repo: RepoRef,
    iid: number,
  ): Promise<PrCheck[]> => {
    const response = await request(
      `${projectPath(repo)}/merge_requests/${iid}/pipelines`,
      { method: "GET" },
    );
    if (!response.ok || !Array.isArray(response.json)) return [];
    return response.json.map((item) => {
      const pipeline = asRecord(item);
      return {
        name: `pipeline #${num(pipeline.id) ?? ""}`,
        state: normaliseCheckState(str(pipeline.status)),
        url: str(pipeline.web_url),
        description: str(pipeline.status),
      };
    });
  };
  return {
    kind: "gitlab",
    async pullRequestsForBranch(repo, branch) {
      const response = await request(
        `${projectPath(repo)}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`,
        { method: "GET" },
      );
      if (!response.ok || !Array.isArray(response.json)) return [];
      return response.json.map(toMr);
    },
    async pullRequest(repo, number) {
      const response = await request(
        `${projectPath(repo)}/merge_requests/${number}`,
        {
          method: "GET",
        },
      );
      if (!response.ok)
        throw new ScmHttpError(
          "gitlab",
          response.status,
          `Merge request !${number} was not found.`,
        );
      return toMr(response.json);
    },
    async checksForPullRequest(repo, number) {
      return pipelineChecks(repo, number);
    },
    async codeowners(repo) {
      for (const path of [
        "CODEOWNERS",
        ".gitlab/CODEOWNERS",
        "docs/CODEOWNERS",
      ]) {
        const response = await request(
          `${projectPath(repo)}/repository/files/${encodeURIComponent(path)}/raw?ref=HEAD`,
          { method: "GET", headers: { accept: "text/plain" } },
        );
        if (response.ok && response.text.trim())
          return parseCodeowners(response.text);
      }
      return [];
    },
    async branchStatus(repo, branch) {
      const response = await request(
        `${projectPath(repo)}/pipelines?ref=${encodeURIComponent(branch)}&per_page=5`,
        { method: "GET" },
      );
      if (!response.ok || !Array.isArray(response.json)) return [];
      return response.json.map((item) => {
        const pipeline = asRecord(item);
        return {
          name: `pipeline #${num(pipeline.id) ?? ""}`,
          state: normaliseCheckState(str(pipeline.status)),
          url: str(pipeline.web_url),
          description: str(pipeline.status),
        };
      });
    },
    async commentOnPullRequest(repo, number, body) {
      const response = await request(
        `${projectPath(repo)}/merge_requests/${number}/notes`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body }),
        },
      );
      if (!response.ok)
        throw new ScmHttpError(
          "gitlab",
          response.status,
          `GitLab refused the comment (${response.status}).`,
        );
      return { posted: true, url: null };
    },
  };
}

/* -------------------------------------------------------- Bitbucket Cloud */

export function createBitbucketAdapter(
  config: ForgeConfig,
  fetchImpl: ForgeRequest = defaultForgeFetch,
): ForgeAdapter {
  const request = makeRequest(config, fetchImpl);
  const base = config.apiUrl.replace(/\/+$/, "");
  const repoPath = (repo: RepoRef) =>
    `${base}/repositories/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const toPr = (raw: unknown): PullRequest => {
    const pr = asRecord(raw);
    const author = asRecord(pr.author);
    const source = asRecord(pr.source);
    const sourceBranch = asRecord(source.branch);
    const destination = asRecord(pr.destination);
    const targetBranch = asRecord(destination.branch);
    const commit = asRecord(source.commit);
    return {
      id: String(num(pr.id) ?? ""),
      number: num(pr.id) ?? 0,
      title: str(pr.title) ?? "",
      state:
        pr.state === "MERGED"
          ? "merged"
          : pr.state === "DECLINED" || pr.state === "SUPERSEDED"
            ? "closed"
            : "open",
      author: str(author.display_name) ?? str(author.nickname),
      sourceBranch: str(sourceBranch.name) ?? "",
      targetBranch: str(targetBranch.name) ?? "",
      url:
        str(
          asRecord(pr.links).html
            ? asRecord(asRecord(pr.links).html).href
            : null,
        ) ?? "",
      headSha: str(commit.hash),
    };
  };
  const statuses = async (repo: RepoRef, sha: string): Promise<PrCheck[]> => {
    const response = await request(
      `${repoPath(repo)}/commit/${encodeURIComponent(sha)}/statuses`,
      { method: "GET" },
    );
    if (!response.ok) return [];
    const values = asRecord(response.json).values;
    if (!Array.isArray(values)) return [];
    return values.map((item) => {
      const status = asRecord(item);
      return {
        name: str(status.name) ?? str(status.key) ?? "status",
        state: normaliseCheckState(str(status.state)),
        url: str(status.url),
        description: str(status.description),
      };
    });
  };
  return {
    kind: "bitbucket",
    async pullRequestsForBranch(repo, branch) {
      const q = `state="OPEN" AND source.branch.name="${branch.replace(/"/g, "")}"`;
      const response = await request(
        `${repoPath(repo)}/pullrequests?q=${encodeURIComponent(q)}`,
        { method: "GET" },
      );
      if (!response.ok) return [];
      const values = asRecord(response.json).values;
      return Array.isArray(values) ? values.map(toPr) : [];
    },
    async pullRequest(repo, number) {
      const response = await request(
        `${repoPath(repo)}/pullrequests/${number}`,
        {
          method: "GET",
        },
      );
      if (!response.ok)
        throw new ScmHttpError(
          "bitbucket",
          response.status,
          `Pull request #${number} was not found.`,
        );
      return toPr(response.json);
    },
    async checksForPullRequest(repo, number) {
      const pr = await this.pullRequest(repo, number);
      return pr.headSha ? statuses(repo, pr.headSha) : [];
    },
    async codeowners(repo) {
      for (const path of [
        "CODEOWNERS",
        ".bitbucket/CODEOWNERS",
        "docs/CODEOWNERS",
      ]) {
        const response = await request(`${repoPath(repo)}/src/HEAD/${path}`, {
          method: "GET",
          headers: { accept: "text/plain" },
        });
        if (response.ok && response.text.trim())
          return parseCodeowners(response.text);
      }
      return [];
    },
    async branchStatus(repo, branch) {
      const response = await request(
        `${repoPath(repo)}/commit/${encodeURIComponent(branch)}/statuses`,
        { method: "GET" },
      );
      if (!response.ok) return [];
      const values = asRecord(response.json).values;
      if (!Array.isArray(values)) return [];
      return values.map((item) => {
        const status = asRecord(item);
        return {
          name: str(status.name) ?? str(status.key) ?? "status",
          state: normaliseCheckState(str(status.state)),
          url: str(status.url),
          description: str(status.description),
        };
      });
    },
    async commentOnPullRequest(repo, number, body) {
      const response = await request(
        `${repoPath(repo)}/pullrequests/${number}/comments`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: { raw: body } }),
        },
      );
      if (!response.ok)
        throw new ScmHttpError(
          "bitbucket",
          response.status,
          `Bitbucket refused the comment (${response.status}).`,
        );
      return {
        posted: true,
        url: str(
          asRecord(response.json).links
            ? asRecord(asRecord(asRecord(response.json).links).html).href
            : null,
        ),
      };
    },
  };
}

/* ------------------------------------------------------- Bitbucket Server */

export function createBitbucketServerAdapter(
  config: ForgeConfig,
  fetchImpl: ForgeRequest = defaultForgeFetch,
): ForgeAdapter {
  const request = makeRequest(config, fetchImpl);
  const base = config.apiUrl.replace(/\/+$/, "");
  const repoPath = (repo: RepoRef) =>
    `${base}/rest/api/1.0/projects/${encodeURIComponent(repo.owner)}/repos/${encodeURIComponent(repo.name)}`;
  const toPr = (raw: unknown): PullRequest => {
    const pr = asRecord(raw);
    const author = asRecord(pr.author);
    const user = asRecord(author.user);
    const fromRef = asRecord(pr.fromRef);
    const toRef = asRecord(pr.toRef);
    return {
      id: String(num(pr.id) ?? ""),
      number: num(pr.id) ?? 0,
      title: str(pr.title) ?? "",
      state:
        pr.state === "MERGED"
          ? "merged"
          : pr.state === "DECLINED"
            ? "closed"
            : "open",
      author: str(user.name) ?? str(user.displayName),
      sourceBranch: str(fromRef.displayId) ?? "",
      targetBranch: str(toRef.displayId) ?? "",
      url:
        str(
          asRecord(pr.links).self ? asRecord(asRecord(pr.links).self)[0] : null,
        ) ?? "",
      headSha: str(fromRef.latestCommit),
    };
  };
  return {
    kind: "bitbucket-server",
    async pullRequestsForBranch(repo, branch) {
      const response = await request(
        `${repoPath(repo)}/pull-requests?state=OPEN&at=refs/heads/${encodeURIComponent(branch)}`,
        { method: "GET" },
      );
      if (!response.ok) return [];
      const values = asRecord(response.json).values;
      return Array.isArray(values) ? values.map(toPr) : [];
    },
    async pullRequest(repo, number) {
      const response = await request(
        `${repoPath(repo)}/pull-requests/${number}`,
        {
          method: "GET",
        },
      );
      if (!response.ok)
        throw new ScmHttpError(
          "bitbucket-server",
          response.status,
          `Pull request #${number} was not found.`,
        );
      return toPr(response.json);
    },
    async checksForPullRequest(repo, number) {
      const pr = await this.pullRequest(repo, number);
      if (!pr.headSha) return [];
      const response = await request(
        `${repoPath(repo)}/commits/${encodeURIComponent(pr.headSha)}/builds`,
        { method: "GET" },
      );
      if (!response.ok) return [];
      const values = asRecord(response.json).values;
      if (!Array.isArray(values)) return [];
      return values.map((item) => {
        const build = asRecord(item);
        return {
          name: str(build.description) ?? str(build.key) ?? "build",
          state: normaliseCheckState(str(build.state)),
          url: str(build.url),
          description: str(build.state),
        };
      });
    },
    async codeowners(repo) {
      for (const path of [
        "CODEOWNERS",
        ".bitbucket/CODEOWNERS",
        "docs/CODEOWNERS",
      ]) {
        const response = await request(
          `${repoPath(repo)}/raw/${path}?at=refs/heads/default`,
          { method: "GET", headers: { accept: "text/plain" } },
        );
        if (response.ok && response.text.trim())
          return parseCodeowners(response.text);
      }
      return [];
    },
    async branchStatus(repo, branch) {
      const response = await request(
        `${repoPath(repo)}/commits/${encodeURIComponent(branch)}/builds`,
        { method: "GET" },
      );
      if (!response.ok) return [];
      const values = asRecord(response.json).values;
      if (!Array.isArray(values)) return [];
      return values.map((item) => {
        const build = asRecord(item);
        return {
          name: str(build.description) ?? str(build.key) ?? "build",
          state: normaliseCheckState(str(build.state)),
          url: str(build.url),
          description: str(build.state),
        };
      });
    },
    async commentOnPullRequest(repo, number, body) {
      const response = await request(
        `${repoPath(repo)}/pull-requests/${number}/comments`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: body }),
        },
      );
      if (!response.ok)
        throw new ScmHttpError(
          "bitbucket-server",
          response.status,
          `Bitbucket Server refused the comment (${response.status}).`,
        );
      return { posted: true, url: null };
    },
  };
}

/** The adapter for one forge configuration. */
export function adapterFor(
  config: ForgeConfig,
  fetchImpl: ForgeRequest = defaultForgeFetch,
): ForgeAdapter {
  switch (config.kind) {
    case "github":
      return createGitHubAdapter(config, fetchImpl);
    case "gitlab":
      return createGitLabAdapter(config, fetchImpl);
    case "bitbucket":
      return createBitbucketAdapter(config, fetchImpl);
    case "bitbucket-server":
      return createBitbucketServerAdapter(config, fetchImpl);
    case "gitea":
      // Gitea's API is GitHub-shaped; the adapter speaks it with Gitea's own base URL.
      return createGitHubAdapter(config, fetchImpl);
  }
}

export { ScmHttpError };
