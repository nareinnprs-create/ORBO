import { describe, expect, test } from "bun:test";
import {
  createBitbucketAdapter,
  createBitbucketServerAdapter,
  createGitHubAdapter,
  createGitLabAdapter,
} from "../src/scm/adapters";
import {
  type ForgeRequest,
  normaliseCheckState,
  ownersForPath,
  parseCodeowners,
  parseRepoRef,
  rollUp,
} from "../src/scm/forges";
import {
  allowlistMatches,
  createScmService,
  matchingRow,
  type ScmRepoRow,
  type ScmStore,
} from "../src/scm/service";

/**
 * G26 SCM/PR integration: forge adapters (injected fetch), CODEOWNERS parsing, the repo allowlist
 * and the governed review workflow (approval gate before a comment).
 */

function memoryStore(initial: ScmRepoRow[] = []): ScmStore {
  const rows = [...initial];
  return {
    async list() {
      return rows;
    },
    async add(input) {
      const row: ScmRepoRow = {
        id: `scm_${rows.length + 1}`,
        ...input,
        createdAt: new Date(),
      };
      rows.push(row);
      return row;
    },
    async remove(id) {
      const index = rows.findIndex((row) => row.id === id);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
  };
}

const repo = { owner: "acme", name: "app" };

describe("CODEOWNERS", () => {
  test("comments, blanks and the last-match-wins rule", () => {
    const rules = parseCodeowners(`
      # owners
      * @default-team
      /docs/ @docs-team @alice
      src/*.ts @ts-team
    `);
    expect(rules).toEqual([
      { pattern: "*", owners: ["@default-team"] },
      { pattern: "/docs/", owners: ["@docs-team", "@alice"] },
      { pattern: "src/*.ts", owners: ["@ts-team"] },
    ]);
    expect(ownersForPath(rules, "docs/readme.md")).toEqual([
      "@docs-team",
      "@alice",
    ]);
    expect(ownersForPath(rules, "src/a.ts")).toEqual(["@ts-team"]);
    expect(ownersForPath(rules, "README.md")).toEqual(["@default-team"]);
  });

  test("** spans directories and a bare name matches any depth", () => {
    const rules = parseCodeowners("apps/**/*.tsx @ui\npackage.json @release\n");
    expect(ownersForPath(rules, "apps/web/src/App.tsx")).toEqual(["@ui"]);
    expect(ownersForPath(rules, "packages/x/package.json")).toEqual([
      "@release",
    ]);
  });
});

describe("check states", () => {
  test("forge conclusions normalise and roll up failure > pending > success", () => {
    expect(normaliseCheckState("success")).toBe("success");
    expect(normaliseCheckState("SUCCESSFUL")).toBe("success");
    expect(normaliseCheckState("in_progress")).toBe("pending");
    expect(normaliseCheckState("timed_out")).toBe("failure");
    expect(
      rollUp([
        { name: "a", state: "success", url: null, description: null },
        { name: "b", state: "pending", url: null, description: null },
      ]),
    ).toBe("pending");
    expect(
      rollUp([
        { name: "a", state: "pending", url: null, description: null },
        { name: "b", state: "failure", url: null, description: null },
      ]),
    ).toBe("failure");
    expect(rollUp([])).toBe("neutral");
  });
});

describe("the GitHub adapter", () => {
  function github(handler: (url: string, init: RequestInit) => unknown): {
    seen: string[];
    adapter: ReturnType<typeof createGitHubAdapter>;
  } {
    const seen: string[] = [];
    const fetchImpl: ForgeRequest = async (url, init) => {
      seen.push(`${init.method ?? "GET"} ${url}`);
      const answer = handler(url, init);
      if (answer === undefined)
        return { ok: false, status: 404, json: null, text: "" };
      return { ok: true, status: 200, json: answer, text: "" };
    };
    return {
      seen,
      adapter: createGitHubAdapter(
        { kind: "github", apiUrl: "https://api.github.com", token: "t" },
        fetchImpl,
      ),
    };
  }

  test("PRs for a branch use the head filter and normalise the row", async () => {
    const { seen, adapter } = github((url) =>
      url.includes("/pulls?")
        ? [
            {
              id: 1,
              number: 7,
              title: "Fix",
              state: "open",
              user: { login: "alice" },
              head: { ref: "feature/x", sha: "abc123" },
              base: { ref: "main" },
              html_url: "https://github.com/acme/app/pull/7",
            },
          ]
        : undefined,
    );
    const prs = await adapter.pullRequestsForBranch(repo, "feature/x");
    expect(prs).toEqual([
      {
        id: "1",
        number: 7,
        title: "Fix",
        state: "open",
        author: "alice",
        sourceBranch: "feature/x",
        targetBranch: "main",
        url: "https://github.com/acme/app/pull/7",
        headSha: "abc123",
      },
    ]);
    expect(seen[0]).toContain(
      "/repos/acme/app/pulls?state=open&head=acme%3Afeature%2Fx",
    );
  });

  test("checks combine check-runs and commit statuses", async () => {
    const { adapter } = github((url) => {
      if (url.includes("/pulls/7")) {
        return {
          id: 1,
          number: 7,
          title: "Fix",
          state: "open",
          head: { ref: "x", sha: "abc123" },
          base: { ref: "main" },
        };
      }
      if (url.includes("/check-runs")) {
        return {
          check_runs: [
            { name: "build", status: "completed", conclusion: "success" },
            { name: "test", status: "in_progress", conclusion: null },
          ],
        };
      }
      if (url.includes("/status")) {
        return { statuses: [{ context: "ci/lint", state: "failure" }] };
      }
      return undefined;
    });
    const checks = await adapter.checksForPullRequest(repo, 7);
    expect(checks.map((check) => `${check.name}:${check.state}`)).toEqual([
      "build:success",
      "test:pending",
      "ci/lint:failure",
    ]);
  });

  test("CODEOWNERS is read from the first location that answers", async () => {
    const { adapter } = github((url) => {
      if (url.endsWith("/contents/.github/CODEOWNERS")) {
        return { content: Buffer.from("src/** @devs\n").toString("base64") };
      }
      return undefined;
    });
    expect(await adapter.codeowners(repo)).toEqual([
      { pattern: "src/**", owners: ["@devs"] },
    ]);
  });

  test("a comment posts to the issue-comments endpoint", async () => {
    const { seen, adapter } = github((url) =>
      url.endsWith("/issues/7/comments")
        ? { html_url: "https://x/1" }
        : undefined,
    );
    expect(await adapter.commentOnPullRequest(repo, 7, "LGTM")).toEqual({
      posted: true,
      url: "https://x/1",
    });
    expect(seen[0]).toBe(
      "POST https://api.github.com/repos/acme/app/issues/7/comments",
    );
  });
});

describe("the GitLab, Bitbucket and Bitbucket Server adapters", () => {
  test("GitLab uses the encoded project path and pipeline checks", async () => {
    const seen: string[] = [];
    const adapter = createGitLabAdapter(
      { kind: "gitlab", apiUrl: "https://gitlab.com/api/v4", token: "t" },
      async (url, init) => {
        seen.push(`${init.method} ${url}`);
        if (url.includes("/merge_requests?")) {
          return {
            ok: true,
            status: 200,
            json: [
              {
                id: 5,
                iid: 3,
                title: "MR",
                state: "opened",
                author: { username: "bob" },
                source_branch: "feat",
                target_branch: "main",
                web_url: "https://gitlab.com/acme/app/-/merge_requests/3",
                sha: "def",
              },
            ],
            text: "",
          };
        }
        if (url.includes("/merge_requests/3/pipelines")) {
          return {
            ok: true,
            status: 200,
            json: [{ id: 9, status: "success", web_url: "https://x/9" }],
            text: "",
          };
        }
        return { ok: false, status: 404, json: null, text: "" };
      },
    );
    const prs = await adapter.pullRequestsForBranch(repo, "feat");
    expect(prs[0]?.number).toBe(3);
    expect(seen[0]).toContain("/projects/acme%2Fapp/merge_requests?");
    const checks = await adapter.checksForPullRequest(repo, 3);
    expect(checks[0]?.state).toBe("success");
  });

  test("Bitbucket Cloud queries by source branch and reads commit statuses", async () => {
    const adapter = createBitbucketAdapter(
      {
        kind: "bitbucket",
        apiUrl: "https://api.bitbucket.org/2.0",
        token: "t",
      },
      async (url) => {
        if (url.includes("/pullrequests/11") && !url.includes("/statuses")) {
          return {
            ok: true,
            status: 200,
            json: {
              id: 11,
              title: "PR",
              state: "OPEN",
              author: { display_name: "Carol" },
              source: { branch: { name: "feat" }, commit: { hash: "cafe" } },
              destination: { branch: { name: "main" } },
              links: {
                html: {
                  href: "https://bitbucket.org/acme/app/pull-requests/11",
                },
              },
            },
            text: "",
          };
        }
        if (url.includes("/pullrequests?")) {
          return {
            ok: true,
            status: 200,
            json: {
              values: [
                {
                  id: 11,
                  title: "PR",
                  state: "OPEN",
                  author: { display_name: "Carol" },
                  source: {
                    branch: { name: "feat" },
                    commit: { hash: "cafe" },
                  },
                  destination: { branch: { name: "main" } },
                  links: {
                    html: {
                      href: "https://bitbucket.org/acme/app/pull-requests/11",
                    },
                  },
                },
              ],
            },
            text: "",
          };
        }
        if (url.includes("/commit/cafe/statuses")) {
          return {
            ok: true,
            status: 200,
            json: {
              values: [{ key: "pipeline", name: "pipeline", state: "FAILED" }],
            },
            text: "",
          };
        }
        return { ok: false, status: 404, json: null, text: "" };
      },
    );
    const prs = await adapter.pullRequestsForBranch(repo, "feat");
    expect(prs[0]?.number).toBe(11);
    const checks = await adapter.checksForPullRequest(repo, 11);
    expect(checks[0]?.state).toBe("failure");
  });

  test("Bitbucket Server reads pull-requests at the branch ref and builds", async () => {
    const adapter = createBitbucketServerAdapter(
      { kind: "bitbucket-server", apiUrl: "https://bb.acme.test", token: "t" },
      async (url) => {
        if (url.includes("/pull-requests/4")) {
          return {
            ok: true,
            status: 200,
            json: {
              id: 4,
              title: "PR",
              state: "OPEN",
              author: { user: { name: "dan" } },
              fromRef: { displayId: "feat", latestCommit: "beef" },
              toRef: { displayId: "main" },
            },
            text: "",
          };
        }
        if (url.includes("/pull-requests?")) {
          return {
            ok: true,
            status: 200,
            json: {
              values: [
                {
                  id: 4,
                  title: "PR",
                  state: "OPEN",
                  author: { user: { name: "dan" } },
                  fromRef: { displayId: "feat", latestCommit: "beef" },
                  toRef: { displayId: "main" },
                },
              ],
            },
            text: "",
          };
        }
        if (url.includes("/commits/beef/builds")) {
          return {
            ok: true,
            status: 200,
            json: {
              values: [{ key: "k", description: "build", state: "SUCCESSFUL" }],
            },
            text: "",
          };
        }
        return { ok: false, status: 404, json: null, text: "" };
      },
    );
    const prs = await adapter.pullRequestsForBranch(repo, "feat");
    expect(prs[0]?.number).toBe(4);
    const checks = await adapter.checksForPullRequest(repo, 4);
    expect(checks[0]?.state).toBe("success");
  });
});

describe("the repo allowlist", () => {
  const rows: ScmRepoRow[] = [
    {
      id: "1",
      forge: "github",
      pattern: "acme/*",
      allowWrites: false,
      addedBy: "a",
      createdAt: new Date(),
    },
    {
      id: "2",
      forge: "github",
      pattern: "acme/app",
      allowWrites: true,
      addedBy: "a",
      createdAt: new Date(),
    },
  ];
  test("owner/* matches any repo in the owner; exact beats the wildcard", () => {
    expect(allowlistMatches("acme/*", "acme/other")).toBe(true);
    expect(allowlistMatches("acme/*", "other/app")).toBe(false);
    expect(matchingRow(rows, "github", "acme/app")?.id).toBe("2");
    expect(matchingRow(rows, "github", "acme/other")?.id).toBe("1");
    expect(matchingRow(rows, "gitlab", "acme/app")).toBeNull();
  });

  test("parseRepoRef accepts owner/name and rejects bare names", () => {
    expect(parseRepoRef("acme/app")).toEqual({ owner: "acme", name: "app" });
    expect(parseRepoRef("acme")).toBeNull();
    expect(parseRepoRef("a/b/c")).toEqual({ owner: "a/b", name: "c" });
  });
});

describe("the governed SCM service", () => {
  const forgeConfig = {
    kind: "github" as const,
    apiUrl: "https://api.github.com",
    token: "t",
  };

  function service(overrides: Record<string, unknown> = {}) {
    const store = memoryStore([
      {
        id: "1",
        forge: "github",
        pattern: "acme/app",
        allowWrites: false,
        addedBy: "a",
        createdAt: new Date(),
      },
    ]);
    const audits: { eventType: string; payload: Record<string, unknown> }[] =
      [];
    const gateCalls: Record<string, unknown>[] = [];
    const svc = createScmService({
      store,
      forges: {
        get: (forge) => (forge === "github" ? forgeConfig : null),
        set: () => {},
      },
      fetch: async (url: string) => {
        if (url.includes("/pulls/7")) {
          return {
            ok: true,
            status: 200,
            json: {
              id: 1,
              number: 7,
              title: "Fix",
              state: "open",
              head: { ref: "x", sha: "abc" },
              base: { ref: "main" },
            },
            text: "",
          };
        }
        if (url.includes("/check-runs")) {
          return { ok: true, status: 200, json: { check_runs: [] }, text: "" };
        }
        if (url.includes("/status")) {
          return { ok: true, status: 200, json: { statuses: [] }, text: "" };
        }
        if (url.includes("/issues/7/comments")) {
          return {
            ok: true,
            status: 200,
            json: { html_url: "https://x/1" },
            text: "",
          };
        }
        return { ok: false, status: 404, json: null, text: "" };
      },
      auditStore: {
        insert: async (event: {
          eventType: string;
          payload: Record<string, unknown>;
        }) => {
          audits.push(event);
        },
      },
      approvalGate: async (candidate: Record<string, unknown>) => {
        gateCalls.push(candidate);
        return undefined;
      },
      now: () => new Date(1_000_000),
      ...overrides,
    });
    return { svc, store, audits, gateCalls };
  }

  test("a repo outside the allowlist is refused before the forge", async () => {
    const { svc } = service();
    await expect(
      svc.pollPullRequest("github", "acme/other", 7),
    ).rejects.toThrow(/allowlist/);
  });

  test("polling caches for the TTL", async () => {
    let calls = 0;
    const { svc } = service({
      fetch: async (url: string) => {
        calls += 1;
        if (url.includes("/pulls/7")) {
          return {
            ok: true,
            status: 200,
            json: {
              id: 1,
              number: 7,
              title: "Fix",
              state: "open",
              head: { sha: "abc" },
            },
            text: "",
          };
        }
        return {
          ok: true,
          status: 200,
          json: { check_runs: [], statuses: [] },
          text: "",
        };
      },
    });
    await svc.pollPullRequest("github", "acme/app", 7);
    const afterFirst = calls;
    await svc.pollPullRequest("github", "acme/app", 7);
    expect(calls).toBe(afterFirst);
  });

  test("a read-only repo refuses a review comment before the gate", async () => {
    const { svc, gateCalls } = service();
    await expect(
      svc.postReviewComment({
        forge: "github",
        repo: "acme/app",
        number: 7,
        body: "LGTM",
        actorId: "p",
        botId: "b",
      }),
    ).rejects.toThrow(/read-only/);
    expect(gateCalls).toEqual([]);
  });

  test("a writable repo asks the gate, posts, and audits", async () => {
    const store = memoryStore([
      {
        id: "1",
        forge: "github",
        pattern: "acme/app",
        allowWrites: true,
        addedBy: "a",
        createdAt: new Date(),
      },
    ]);
    const { svc, audits, gateCalls } = service({ store });
    const result = await svc.postReviewComment({
      forge: "github",
      repo: "acme/app",
      number: 7,
      body: "LGTM",
      actorId: "p",
      botId: "b",
    });
    expect(result).toEqual({ posted: true, url: "https://x/1" });
    expect(gateCalls[0]).toMatchObject({
      toolRef: "scm/review_comment",
      scope: "github:acme/app",
    });
    expect(audits.some((row) => row.eventType === "scm.review_comment")).toBe(
      true,
    );
  });

  test("review drafts the checklist and CODEOWNERS owners", async () => {
    const { svc } = service();
    const review = await svc.review("github", "acme/app", 7, ["src/a.ts"]);
    expect(review.checklist.length).toBe(3);
    expect(review.owners).toEqual([]);
  });
});
