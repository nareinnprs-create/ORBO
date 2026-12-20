import { describe, expect, test } from "bun:test";
import {
  type CloudSink,
  type CloudSyncSources,
  createGoogleDriveSink,
  createOneDriveSink,
  createS3Sink,
  exportToSink,
  pageToMarkdown,
  runCloudSyncTask,
  s3ConfigFromEnv,
} from "../src/work/cloud-sync";
import type { Task, TaskLedger, TaskReceipt, TaskRun } from "../src/work/tasks";

/**
 * G27 cloud file sync: the three sinks (injected fetch, no network), the page-to-Markdown export,
 * and the unified-ledger job (offer → start → export → receipt, replay uploads nothing).
 */

const s3Config = {
  bucket: "orbo-bucket",
  region: "eu-west-1",
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "secret",
  prefix: "exports",
};

describe("sink configuration", () => {
  test("S3 needs all four values", () => {
    expect(s3ConfigFromEnv({})).toBeNull();
    expect(
      s3ConfigFromEnv({
        ORBO_S3_BUCKET: "b",
        ORBO_S3_REGION: "eu-west-1",
        ORBO_S3_ACCESS_KEY_ID: "k",
      }),
    ).toBeNull();
    expect(
      s3ConfigFromEnv({
        ORBO_S3_BUCKET: "b",
        ORBO_S3_REGION: "eu-west-1",
        ORBO_S3_ACCESS_KEY_ID: "k",
        ORBO_S3_SECRET_ACCESS_KEY: "s",
      }),
    ).not.toBeNull();
  });
});

describe("the S3 sink", () => {
  test("a signed PUT to the bucket/key with the content hashed", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const sink = createS3Sink(
      s3Config,
      async (url, init) => {
        seen.push({ url: String(url), init });
        return { ok: true, status: 200, json: null, text: "" };
      },
      () => new Date("2026-06-12T00:00:00Z"),
    );
    const result = await sink.put({
      path: "space-1/note.md",
      content: "# Hi\n",
    });
    expect(result.id).toBe("exports/space-1/note.md");
    expect(seen[0]?.url).toBe(
      "https://s3.eu-west-1.amazonaws.com/orbo-bucket/exports/space-1/note.md",
    );
    const headers = seen[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toStartWith(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20260612/eu-west-1/s3/aws4_request",
    );
    expect(headers["x-amz-date"]).toBe("20260612T000000Z");
    expect(headers["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a non-2xx answer is a CloudSyncError naming S3", async () => {
    const sink = createS3Sink(s3Config, async () => ({
      ok: false,
      status: 403,
      json: null,
      text: "",
    }));
    await expect(sink.put({ path: "a.md", content: "x" })).rejects.toThrow(
      /S3 refused the upload \(HTTP 403\)/,
    );
  });
});

describe("the OneDrive and Google Drive sinks", () => {
  test("OneDrive PUTs to the Graph content path with a bearer token", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const sink = createOneDriveSink(
      "graph-token",
      async (url, init) => {
        seen.push({ url: String(url), init });
        return {
          ok: true,
          status: 201,
          json: { id: "item-1", webUrl: "https://onedrive/1" },
          text: "",
        };
      },
      "ORBO",
    );
    const result = await sink.put({ path: "space-1/note.md", content: "# Hi" });
    expect(result).toEqual({ id: "item-1", url: "https://onedrive/1" });
    expect(seen[0]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/drive/root:/ORBO/space-1/note.md:/content",
    );
    expect(
      (seen[0]?.init.headers as Record<string, string> | undefined)
        ?.authorization,
    ).toBe("Bearer graph-token");
  });

  test("Google Drive multipart uploads with metadata and content", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const sink = createGoogleDriveSink(
      "g-token",
      async (url, init) => {
        seen.push({ url: String(url), init });
        return {
          ok: true,
          status: 200,
          json: { id: "file-1", webViewLink: "https://drive/1" },
          text: "",
        };
      },
      "folder-9",
    );
    const result = await sink.put({ path: "space-1/note.md", content: "# Hi" });
    expect(result).toEqual({ id: "file-1", url: "https://drive/1" });
    expect(seen[0]?.url).toBe(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink",
    );
    const body = String(seen[0]?.init.body);
    expect(body).toContain('"parents":["folder-9"]');
    expect(body).toContain('"name":"note.md"');
    expect(body).toContain("# Hi");
  });
});

describe("the export and the ledger job", () => {
  const sources: CloudSyncSources = {
    async pages({ sourceId }) {
      return [
        {
          id: `${sourceId}-1`,
          title: "Welcome",
          slug: "welcome",
          body: "Hello",
        },
        { id: `${sourceId}-2`, title: "Second", slug: "second", body: "World" },
      ];
    },
  };

  test("pages become Markdown files under the source id", async () => {
    expect(
      pageToMarkdown({ id: "p", title: "T", slug: "t", body: " B " }),
    ).toBe("# T\n\nB\n");
    const written: string[] = [];
    const sink: CloudSink = {
      kind: "s3",
      async put(file) {
        written.push(file.path);
        return { id: file.path };
      },
    };
    const result = await exportToSink({
      sink,
      payload: {
        sink: "s3",
        scope: "project",
        sourceId: "space-1",
        actorId: "u1",
        pathPrefix: "proj",
      },
      sources,
    });
    expect(result.files.map((file) => file.path)).toEqual([
      "proj/space-1/welcome.md",
      "proj/space-1/second.md",
    ]);
    expect(written).toHaveLength(2);
  });

  test("the job rides the ledger; a replay returns the rows and uploads nothing", async () => {
    const tasks = new Map<string, Task>();
    const runs = new Map<string, TaskRun>();
    const receipts = new Map<string, TaskReceipt>();
    const ledger: TaskLedger = {
      async offer({ key, producer, scheduledFor }) {
        const existing = [...tasks.values()].find((task) => task.key === key);
        if (existing) return { task: existing, offered: false };
        const task: Task = {
          id: `task_${tasks.size + 1}`,
          key,
          producer,
          scheduledFor,
          status: "open",
          createdAt: new Date(),
        };
        tasks.set(task.id, task);
        return { task, offered: true };
      },
      async startRun(taskId) {
        const run: TaskRun = {
          id: `run_${runs.size + 1}`,
          taskId,
          status: "running",
          startedAt: new Date(),
          finishedAt: null,
          error: null,
        };
        runs.set(run.id, run);
        return run;
      },
      async finishRun(runId, status, error) {
        const run = runs.get(runId)!;
        run.status = status;
        run.finishedAt = new Date();
        run.error = error ?? null;
        return run;
      },
      async recordReceipt(runId, input) {
        const receipt: TaskReceipt = {
          id: `receipt_${receipts.size + 1}`,
          taskId: runs.get(runId)!.taskId,
          runId,
          kind: "receipt",
          title: input.title,
          detail: input.detail,
          at: new Date(),
        };
        receipts.set(receipt.id, receipt);
        return receipt;
      },
      async runForTask(taskId) {
        return [...runs.values()].find((run) => run.taskId === taskId) ?? null;
      },
      async receiptForRun(runId) {
        return (
          [...receipts.values()].find((receipt) => receipt.runId === runId) ??
          null
        );
      },
      async findByKey(key) {
        return [...tasks.values()].find((task) => task.key === key) ?? null;
      },
      async counts() {
        return { tasks: tasks.size, runs: runs.size, receipts: receipts.size };
      },
    };
    let uploads = 0;
    const sink: CloudSink = {
      kind: "s3",
      async put(file) {
        uploads += 1;
        return { id: file.path };
      },
    };
    const first = await runCloudSyncTask({
      ledger,
      key: "cloud-sync:u1:job-1",
      payload: {
        sink: "s3",
        scope: "project",
        sourceId: "space-1",
        actorId: "u1",
      },
      sink,
      sources,
    });
    expect(first.offered).toBe(true);
    expect(first.run.status).toBe("succeeded");
    expect(first.receipt.title).toBe("Cloud sync complete");
    expect(uploads).toBe(2);

    const replay = await runCloudSyncTask({
      ledger,
      key: "cloud-sync:u1:job-1",
      payload: {
        sink: "s3",
        scope: "project",
        sourceId: "space-1",
        actorId: "u1",
      },
      sink,
      sources,
    });
    expect(replay.offered).toBe(false);
    expect(replay.result).toBeNull();
    expect(uploads).toBe(2);
  });

  test("a sink failure is a failed run with a receipt, not a throw", async () => {
    const tasks: Task[] = [];
    const runs: TaskRun[] = [];
    const receipts: TaskReceipt[] = [];
    const ledger: TaskLedger = {
      async offer({ key, producer, scheduledFor }) {
        const task: Task = {
          id: "t1",
          key,
          producer,
          scheduledFor,
          status: "open",
          createdAt: new Date(),
        };
        tasks.push(task);
        return { task, offered: true };
      },
      async startRun(taskId) {
        const run: TaskRun = {
          id: "r1",
          taskId,
          status: "running",
          startedAt: new Date(),
          finishedAt: null,
          error: null,
        };
        runs.push(run);
        return run;
      },
      async finishRun(runId, status, error) {
        const run = runs.find((r) => r.id === runId)!;
        run.status = status;
        run.error = error ?? null;
        return run;
      },
      async recordReceipt(runId, input) {
        const receipt: TaskReceipt = {
          id: "e1",
          taskId: "t1",
          runId,
          kind: "receipt",
          title: input.title,
          detail: input.detail,
          at: new Date(),
        };
        receipts.push(receipt);
        return receipt;
      },
      async runForTask() {
        return null;
      },
      async receiptForRun() {
        return null;
      },
      async findByKey() {
        return null;
      },
      async counts() {
        return { tasks: 0, runs: 0, receipts: 0 };
      },
    };
    const result = await runCloudSyncTask({
      ledger,
      key: "cloud-sync:u1:job-2",
      payload: {
        sink: "onedrive",
        scope: "project",
        sourceId: "space-1",
        actorId: "u1",
      },
      sink: {
        kind: "onedrive",
        async put() {
          throw new Error("OneDrive refused the upload (HTTP 401).");
        },
      },
      sources,
    });
    expect(result.run.status).toBe("failed");
    expect(result.result).toBeNull();
    expect(result.receipt.title).toBe("Cloud sync failed");
  });
});
