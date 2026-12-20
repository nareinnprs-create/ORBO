/**
 * Cloud file sync (G27): export pages and notes to S3, OneDrive and Google Drive, and keep a
 * project's notes synced through the unified task ledger.
 *
 * ONE JOB, THREE SINKS. A sync job names a source (a page, or every page in a space) and a sink
 * (`s3`, `onedrive`, `google-drive`). The job rides the same ledger as every other piece of Work
 * (`tasks` / `task_runs` / `task_events`): offered under a unique key, one run row, one receipt.
 * A replay of the same key returns the existing rows without uploading again.
 *
 * THE SINKS ARE INTERFACES, NOT SDKs. S3 is a signed `PUT` built with the same SigV4 signer the SES
 * sender uses (`sends/email.ts: sigV4Authorization`); OneDrive is a Graph `PUT /me/drive/root:/…/
 * content`; Google Drive is a multipart upload to `upload/drive/v3/files`. Each takes an injected
 * fetch, so the request shapes are pinned in tests without a network or a bucket.
 *
 * PROJECT NOTES. A project is a space id. `syncProjectNotes` exports the space's pages as
 * Markdown files under `<prefix>/<space>/<page>.md`; `listSyncedNotes` reads the ledger's receipts
 * back so the UI can show what was last synced and when.
 */
import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/client";
import { tasks } from "../db/schema/work";
import { sigV4Authorization } from "../sends/email";
import type { Task, TaskLedger, TaskReceipt, TaskRun } from "./tasks";

export const CLOUD_SYNC_PRODUCER_KIND = "cloud_sync" as const;
export const CLOUD_SYNC_PRODUCER_ID = "cloud-sync" as const;
export const CLOUD_SYNC_QUEUE_KIND = "cloud_sync" as const;

export type CloudSinkKind = "s3" | "onedrive" | "google-drive";

/** One file to write to a sink. */
export type SyncFile = {
  /** Path within the sink, e.g. `orbo/space-1/welcome.md`. */
  path: string;
  content: string;
  contentType?: string;
};

export type S3Config = {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Optional key prefix inside the bucket. */
  prefix?: string;
  /** Optional custom endpoint (MinIO, R2); default `https://s3.<region>.amazonaws.com`. */
  endpoint?: string;
};

export function s3ConfigFromEnv(
  env: Record<string, string | undefined>,
): S3Config | null {
  const bucket = env.ORBO_S3_BUCKET?.trim() ?? "";
  const region = env.ORBO_S3_REGION?.trim() ?? "";
  const accessKeyId = env.ORBO_S3_ACCESS_KEY_ID?.trim() ?? "";
  const secretAccessKey = env.ORBO_S3_SECRET_ACCESS_KEY?.trim() ?? "";
  if (!bucket || !region || !accessKeyId || !secretAccessKey) return null;
  return {
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    ...(env.ORBO_S3_PREFIX?.trim()
      ? { prefix: env.ORBO_S3_PREFIX.trim() }
      : {}),
    ...(env.ORBO_S3_ENDPOINT?.trim()
      ? { endpoint: env.ORBO_S3_ENDPOINT.trim() }
      : {}),
  };
}

export type CloudSink = {
  kind: CloudSinkKind;
  /** Write one file; returns the sink's identifier for it (object key, drive item id, web URL). */
  put(file: SyncFile): Promise<{ id: string; url?: string }>;
};

export class CloudSyncError extends Error {
  override name = "CloudSyncError";
  constructor(
    readonly sink: CloudSinkKind,
    message: string,
  ) {
    super(message);
  }
}

const sha256Hex = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

export type SyncFetch = (
  url: string,
  init: RequestInit,
) => Promise<{ ok: boolean; status: number; json: unknown; text: string }>;

export const defaultSyncFetch: SyncFetch = async (url, init) => {
  const response = await fetch(url, init);
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON; the text is kept for callers that need it.
  }
  return { ok: response.ok, status: response.status, json, text };
};

/** The S3 sink: one signed PUT per file. `now` is injectable so a test can pin the signature. */
export function createS3Sink(
  config: S3Config,
  fetchImpl: SyncFetch = defaultSyncFetch,
  now: () => Date = () => new Date(),
): CloudSink {
  const endpoint =
    config.endpoint?.replace(/\/+$/, "") ??
    `https://s3.${config.region}.amazonaws.com`;
  const prefix = config.prefix ? `${config.prefix.replace(/\/+$/, "")}/` : "";
  return {
    kind: "s3",
    async put(file) {
      const key = `${prefix}${file.path.replace(/^\/+/, "")}`;
      const url = new URL(
        `${endpoint}/${encodeURIComponent(config.bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`,
      );
      const contentType = file.contentType ?? "text/markdown; charset=utf-8";
      const body = file.content;
      const amzDate = now()
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}/, "");
      const authorization = sigV4Authorization({
        method: "PUT",
        url,
        region: config.region,
        service: "s3",
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        payload: body,
        amzDate,
        headers: { "content-type": contentType },
      });
      const response = await fetchImpl(url.toString(), {
        method: "PUT",
        signal: AbortSignal.timeout(30_000),
        headers: {
          "content-type": contentType,
          "x-amz-date": amzDate,
          "x-amz-content-sha256": sha256Hex(body),
          authorization,
        },
        body,
      });
      if (!response.ok)
        throw new CloudSyncError(
          "s3",
          `S3 refused the upload (HTTP ${response.status}).`,
        );
      return { id: key, url: url.toString() };
    },
  };
}

/** OneDrive sink: Microsoft Graph `PUT /me/drive/root:/<path>:/content`. */
export function createOneDriveSink(
  accessToken: string,
  fetchImpl: SyncFetch = defaultSyncFetch,
  basePath = "ORBO",
): CloudSink {
  return {
    kind: "onedrive",
    async put(file) {
      const path = `${basePath.replace(/\/+$/, "")}/${file.path.replace(/^\/+/, "")}`;
      const url = `https://graph.microsoft.com/v1.0/me/drive/root:/${path
        .split("/")
        .map(encodeURIComponent)
        .join("/")}:/content`;
      const response = await fetchImpl(url, {
        method: "PUT",
        signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": file.contentType ?? "text/markdown; charset=utf-8",
        },
        body: file.content,
      });
      if (!response.ok)
        throw new CloudSyncError(
          "onedrive",
          `OneDrive refused the upload (HTTP ${response.status}).`,
        );
      const json = (response.json ?? {}) as { id?: unknown; webUrl?: unknown };
      return {
        id: typeof json.id === "string" ? json.id : path,
        ...(typeof json.webUrl === "string" ? { url: json.webUrl } : {}),
      };
    },
  };
}

/**
 * Google Drive sink: multipart upload (`upload/drive/v3/files?uploadType=multipart`). A fixed
 * folder name is accepted as `folderId`; without one the file lands in My Drive.
 */
export function createGoogleDriveSink(
  accessToken: string,
  fetchImpl: SyncFetch = defaultSyncFetch,
  folderId?: string,
): CloudSink {
  return {
    kind: "google-drive",
    async put(file) {
      const boundary = `orbo_${crypto.randomUUID().replace(/-/g, "")}`;
      const metadata: Record<string, unknown> = {
        name: file.path.split("/").pop() ?? file.path,
        mimeType: file.contentType ?? "text/markdown",
      };
      if (folderId) metadata.parents = [folderId];
      const body =
        `--${boundary}\r\n` +
        "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
        JSON.stringify(metadata) +
        `\r\n--${boundary}\r\n` +
        `Content-Type: ${file.contentType ?? "text/markdown; charset=utf-8"}\r\n\r\n` +
        file.content +
        `\r\n--${boundary}--\r\n`;
      const response = await fetchImpl(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink",
        {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": `multipart/related; boundary=${boundary}`,
          },
          body,
        },
      );
      if (!response.ok)
        throw new CloudSyncError(
          "google-drive",
          `Google Drive refused the upload (HTTP ${response.status}).`,
        );
      const json = (response.json ?? {}) as {
        id?: unknown;
        webViewLink?: unknown;
      };
      return {
        id: typeof json.id === "string" ? json.id : file.path,
        ...(typeof json.webViewLink === "string"
          ? { url: json.webViewLink }
          : {}),
      };
    },
  };
}

/** What one sync job is asked to do. */
export const cloudSyncPayloadSchema = z.object({
  sink: z.enum(["s3", "onedrive", "google-drive"]),
  /** `pages` exports one page; `project` exports every page in a space. */
  scope: z.enum(["pages", "project"]),
  /** The page id (pages) or space id (project). */
  sourceId: z.string().min(1),
  /** Optional destination prefix override (default: the sink's own). */
  pathPrefix: z.string().max(200).optional(),
  /** The actor the job runs as, for scoping and audit. */
  actorId: z.string().min(1),
});

export type CloudSyncPayload = z.infer<typeof cloudSyncPayloadSchema>;

/** A page as the exporter reads it: the small part of the page store this job needs. */
export type ExportablePage = {
  id: string;
  title: string;
  slug: string;
  body: string;
};

export type CloudSyncSources = {
  /** The pages in a space (or one page) as exportable rows. */
  pages(input: {
    scope: "pages" | "project";
    sourceId: string;
    actorId: string;
  }): Promise<ExportablePage[]>;
};

export type CloudSyncResult = {
  sink: CloudSinkKind;
  scope: "pages" | "project";
  sourceId: string;
  files: { path: string; id: string; url?: string }[];
};

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "page"
  );
}

/** The Markdown one page becomes. */
export function pageToMarkdown(page: ExportablePage): string {
  return `# ${page.title}\n\n${page.body.trim()}\n`;
}

/** Run the uploads for one job and return what was written. */
export async function exportToSink(input: {
  sink: CloudSink;
  payload: CloudSyncPayload;
  sources: CloudSyncSources;
}): Promise<CloudSyncResult> {
  const pages = await input.sources.pages({
    scope: input.payload.scope,
    sourceId: input.payload.sourceId,
    actorId: input.payload.actorId,
  });
  const prefix = input.payload.pathPrefix?.replace(/\/+$/, "") ?? "";
  const files: CloudSyncResult["files"] = [];
  for (const page of pages) {
    const path = `${prefix ? `${prefix}/` : ""}${input.payload.sourceId}/${slugify(page.slug || page.title)}.md`;
    const written = await input.sink.put({
      path,
      content: pageToMarkdown(page),
    });
    files.push({
      path,
      id: written.id,
      ...(written.url ? { url: written.url } : {}),
    });
  }
  return {
    sink: input.sink.kind,
    scope: input.payload.scope,
    sourceId: input.payload.sourceId,
    files,
  };
}

export type CloudSyncRunResult = {
  task: Task;
  run: TaskRun;
  receipt: TaskReceipt;
  result: CloudSyncResult | null;
  offered: boolean;
};

/**
 * Run one sync job through the unified task ledger: offer → start → export → receipt. Failures
 * are recorded as failed runs with a receipt, never thrown; only ledger misuse throws. A replay
 * of the same key returns the existing rows and uploads nothing.
 */
export async function runCloudSyncTask(input: {
  ledger: TaskLedger;
  key: string;
  payload: CloudSyncPayload;
  sink: CloudSink;
  sources: CloudSyncSources;
  scheduledFor?: Date;
}): Promise<CloudSyncRunResult> {
  const { task, offered } = await input.ledger.offer({
    key: input.key,
    producer: { kind: CLOUD_SYNC_PRODUCER_KIND, id: CLOUD_SYNC_PRODUCER_ID },
    scheduledFor: input.scheduledFor ?? new Date(),
  });
  if (!offered) {
    const run = await input.ledger.runForTask(task.id);
    const receipt = run ? await input.ledger.receiptForRun(run.id) : null;
    if (!run || !receipt)
      throw new Error("an offered cloud sync task has no run row or receipt");
    return { task, run, receipt, result: null, offered };
  }
  const run = await input.ledger.startRun(task.id);
  try {
    const result = await exportToSink({
      sink: input.sink,
      payload: input.payload,
      sources: input.sources,
    });
    const finished = await input.ledger.finishRun(run.id, "succeeded");
    const receipt = await input.ledger.recordReceipt(run.id, {
      title: "Cloud sync complete",
      detail: `Wrote ${result.files.length} file(s) to ${result.sink} for ${result.sourceId}.`,
    });
    return {
      task: { ...task, status: finished.status },
      run: finished,
      receipt,
      result,
      offered,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const finished = await input.ledger.finishRun(run.id, "failed", reason);
    const receipt = await input.ledger.recordReceipt(run.id, {
      title: "Cloud sync failed",
      detail: `The sync to ${input.payload.sink} failed: ${reason}`,
    });
    return {
      task: { ...task, status: finished.status },
      run: finished,
      receipt,
      result: null,
      offered,
    };
  }
}

/** The ledger task list for one actor's cloud sync jobs, newest first. */
export async function listCloudSyncTasks(
  database: Database,
  actorId: string,
): Promise<Task[]> {
  const prefix = `cloud-sync:${actorId}:`;
  const rows = await database
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.producerKind, CLOUD_SYNC_PRODUCER_KIND),
        sql`substr(${tasks.key}, 1, ${prefix.length}) = ${prefix}`,
      ),
    )
    .orderBy(desc(tasks.createdAt))
    .limit(25);
  return rows.map((row) => ({
    id: row.id,
    key: row.key,
    producer: { kind: row.producerKind, id: row.producerId },
    scheduledFor: row.scheduledFor,
    status: row.status,
    createdAt: row.createdAt,
  }));
}
