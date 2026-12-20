/**
 * Space PDFs: upload → extract form values → filled copy → receipt (23 §2.2, §2.3).
 *
 * Bytes live in `attachments` (channel-less, staged rows are the existing sweeper's
 * business; `space_artifacts.attachment_id` cascades with the row) and metadata in
 * `space_artifacts`. Filling never mutates the source: `fill` always produces a new
 * row whose `parent_id` is the original. A retried fill with the same operation key
 * and the same sorted values returns the existing copy, so a double-submit cannot
 * mint two copies; changed values are a distinct copy.
 */
import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { attachments, spaceArtifacts, spaces } from "../db/schema";
import { PageError } from "./errors";
import {
  fillPdf,
  inspectPdf,
  MAX_PDF_BYTES,
  type PdfFieldValue,
  type PdfInspection,
} from "./pdf";

export type PdfValue = string | boolean;

export type ArtifactRecord = {
  id: string;
  spaceId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  pageCount: number;
  fields: PdfFieldValue[];
  source: string;
  parentId: string | null;
  /** G19: the channel attachment this PDF arrived in by email, when it did. */
  sourceAttachmentId: string | null;
  createdAt: Date;
};

export type ReceiptRecord = {
  artifactId: string;
  parentId: string | null;
  name: string;
  source: string;
  pageCount: number;
  filledFields: string[];
  createdAt: Date;
};

export type PdfStore = {
  upload: (
    ownerUserId: string,
    spaceId: string,
    name: string,
    bytes: Uint8Array,
  ) => Promise<ArtifactRecord>;
  /**
   * G19: adopt a channel attachment an email carried in as a Space PDF. Same validation
   * as upload; `sourceAttachmentId` records where it came from and `source` says so.
   */
  ingestAttachment: (input: {
    ownerUserId: string;
    spaceId: string;
    attachmentId: string;
    name?: string;
    bytes: Uint8Array;
  }) => Promise<ArtifactRecord>;
  list: (ownerUserId: string, spaceId: string) => Promise<ArtifactRecord[]>;
  get: (
    ownerUserId: string,
    spaceId: string,
    id: string,
  ) => Promise<ArtifactRecord>;
  content: (
    ownerUserId: string,
    spaceId: string,
    id: string,
  ) => Promise<{ artifact: ArtifactRecord; bytes: Uint8Array }>;
  fill: (
    ownerUserId: string,
    spaceId: string,
    id: string,
    values: Record<string, unknown>,
    operationKey?: string,
  ) => Promise<{ artifact: ArtifactRecord; receipt: ReceiptRecord }>;
  receipt: (
    ownerUserId: string,
    spaceId: string,
    id: string,
  ) => Promise<ReceiptRecord>;
};

export function sanitizeFileName(name: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? "document.pdf";
  // Slice code points, not UTF-16 units, so a surrogate pair is never split in half.
  const cleaned = Array.from(base)
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .slice(0, 180)
    .join("");
  return cleaned || "document.pdf";
}

/**
 * The same ID on every retry of one fill: a version-5-shaped UUID derived from the
 * owner, operation key, source id and sorted values (23 §2.3). Different values
 * produce a distinct copy; the same values retry into the same row.
 */
export function deterministicArtifactId(
  owner: string,
  operationKey: string,
  sourceId: string,
  values: Record<string, PdfValue>,
): string {
  const bytes = createHash("sha256")
    .update(
      JSON.stringify([
        owner,
        operationKey,
        sourceId,
        Object.keys(values)
          .sort()
          .map((name) => [name, values[name]]),
      ]),
    )
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isUuidShaped(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function toArtifact(row: typeof spaceArtifacts.$inferSelect): ArtifactRecord {
  const stored = row.fields as { values?: unknown } | null;
  return {
    id: row.id,
    spaceId: row.spaceId,
    name: row.name,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    pageCount: row.pageCount,
    fields: Array.isArray(stored?.values)
      ? (stored.values as PdfFieldValue[])
      : [],
    source: row.source,
    parentId: row.parentId ?? null,
    sourceAttachmentId: row.sourceAttachmentId ?? null,
    createdAt: row.createdAt,
  };
}

/** Validates the typed fill map before any PDF work; messages name the field. */
function parseFillValues(
  values: Record<string, unknown>,
): Record<string, PdfValue> {
  const parsed: Record<string, PdfValue> = {};
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== "string" && typeof value !== "boolean")
      throw new PageError(
        `PDF field requires a string or boolean: ${name}`,
        422,
      );
    parsed[name] = value;
  }
  return parsed;
}

export function createPdfStore(database: Database): PdfStore {
  async function requireSpace(ownerUserId: string, spaceId: string) {
    const [row] = await database
      .select({ id: spaces.id })
      .from(spaces)
      .where(and(eq(spaces.id, spaceId), eq(spaces.ownerUserId, ownerUserId)))
      .limit(1);
    if (!row) throw new PageError("Space not found.", 404);
  }

  async function get(
    ownerUserId: string,
    spaceId: string,
    id: string,
  ): Promise<ArtifactRecord> {
    await requireSpace(ownerUserId, spaceId);
    if (!isUuidShaped(id)) throw new PageError("File not found", 404);
    const [row] = await database
      .select()
      .from(spaceArtifacts)
      .where(
        and(eq(spaceArtifacts.id, id), eq(spaceArtifacts.spaceId, spaceId)),
      )
      .limit(1);
    if (!row) throw new PageError("File not found", 404);
    return toArtifact(row);
  }

  async function receipt(
    ownerUserId: string,
    spaceId: string,
    id: string,
  ): Promise<ReceiptRecord> {
    const artifact = await get(ownerUserId, spaceId, id);
    return {
      artifactId: artifact.id,
      parentId: artifact.parentId,
      name: artifact.name,
      source: artifact.source,
      pageCount: artifact.pageCount,
      filledFields: artifact.fields.map((field) => field.name),
      createdAt: artifact.createdAt,
    };
  }

  async function persist(
    ownerUserId: string,
    spaceId: string,
    input: {
      id?: string;
      name: string;
      bytes: Uint8Array;
      inspection: PdfInspection;
      source: string;
      parentId: string | null;
      sourceAttachmentId?: string | null;
    },
  ): Promise<ArtifactRecord> {
    const safeName = sanitizeFileName(input.name);
    return database.transaction(async (tx) => {
      const [attachment] = await tx
        .insert(attachments)
        .values({
          ...(input.id ? { id: input.id } : {}),
          channelId: null,
          uploadedBy: ownerUserId,
          name: safeName,
          mimeType: "application/pdf",
          sizeBytes: input.bytes.length,
          bytes: Buffer.from(input.bytes),
          // Spoken for, so the channel-attachment sweeper never reclaims a Space PDF.
          attachedAt: new Date(),
        })
        .returning({ id: attachments.id });
      if (!attachment) throw new PageError("File could not be saved.", 500);
      const [row] = await tx
        .insert(spaceArtifacts)
        .values({
          ...(input.id ? { id: input.id } : {}),
          spaceId,
          ownerUserId,
          name: safeName,
          mimeType: "application/pdf",
          sizeBytes: input.bytes.length,
          pageCount: input.inspection.pageCount,
          fields: { values: input.inspection.fields },
          source: input.source,
          parentId: input.parentId,
          attachmentId: attachment.id,
          sourceAttachmentId: input.sourceAttachmentId ?? null,
        })
        .returning();
      if (!row) throw new PageError("File could not be saved.", 500);
      return toArtifact(row);
    });
  }

  async function upload(
    ownerUserId: string,
    spaceId: string,
    name: string,
    bytes: Uint8Array,
  ): Promise<ArtifactRecord> {
    await requireSpace(ownerUserId, spaceId);
    if (bytes.length > MAX_PDF_BYTES)
      throw new PageError("PDFs must be 10 MB or smaller", 413);
    const inspection = await inspectPdf(bytes);
    if (inspection.pageCount > 500)
      throw new PageError("PDFs must have 500 pages or fewer", 422);
    return persist(ownerUserId, spaceId, {
      name,
      bytes,
      inspection,
      source: "Uploaded by you",
      parentId: null,
    });
  }

  return {
    upload,

    async ingestAttachment(input) {
      await requireSpace(input.ownerUserId, input.spaceId);
      if (input.bytes.length > MAX_PDF_BYTES)
        throw new PageError("PDFs must be 10 MB or smaller", 413);
      // A retried webhook must not mint a second copy of the same email attachment.
      const [existing] = await database
        .select()
        .from(spaceArtifacts)
        .where(
          and(
            eq(spaceArtifacts.sourceAttachmentId, input.attachmentId),
            eq(spaceArtifacts.spaceId, input.spaceId),
          ),
        )
        .limit(1);
      if (existing) return toArtifact(existing);
      const inspection = await inspectPdf(input.bytes);
      if (inspection.pageCount > 500)
        throw new PageError("PDFs must have 500 pages or fewer", 422);
      return persist(input.ownerUserId, input.spaceId, {
        name: input.name ?? "email-attachment.pdf",
        bytes: input.bytes,
        inspection,
        source: "Received by email",
        parentId: null,
        sourceAttachmentId: input.attachmentId,
      });
    },

    async list(ownerUserId, spaceId) {
      await requireSpace(ownerUserId, spaceId);
      const rows = await database
        .select()
        .from(spaceArtifacts)
        .where(eq(spaceArtifacts.spaceId, spaceId))
        .orderBy(desc(spaceArtifacts.createdAt));
      return rows.map(toArtifact);
    },

    get,

    async content(ownerUserId, spaceId, id) {
      const artifact = await get(ownerUserId, spaceId, id);
      const [row] = await database
        .select({ bytes: attachments.bytes })
        .from(attachments)
        .where(eq(attachments.id, artifact.id))
        .limit(1);
      if (!row) throw new PageError("File not found", 404);
      return { artifact, bytes: new Uint8Array(row.bytes) };
    },

    async fill(ownerUserId, spaceId, id, rawValues, operationKey) {
      const source = await get(ownerUserId, spaceId, id);
      const values = parseFillValues(rawValues);
      const { bytes } = await this.content(ownerUserId, spaceId, id);
      const output = await fillPdf(bytes, values);
      const inspection = await inspectPdf(output);
      return database.transaction(async (tx) => {
        if (operationKey !== undefined) {
          // Same operation key + same values returns the copy already made.
          const [match] = await tx
            .select()
            .from(spaceArtifacts)
            .where(
              and(
                eq(
                  spaceArtifacts.id,
                  deterministicArtifactId(
                    ownerUserId,
                    operationKey,
                    id,
                    values,
                  ),
                ),
                eq(spaceArtifacts.spaceId, spaceId),
              ),
            )
            .limit(1);
          if (match) {
            const artifact = toArtifact(match);
            return {
              artifact,
              receipt: {
                artifactId: artifact.id,
                parentId: artifact.parentId,
                name: artifact.name,
                source: artifact.source,
                pageCount: artifact.pageCount,
                filledFields: artifact.fields.map((field) => field.name),
                createdAt: artifact.createdAt,
              },
            };
          }
        }
        const artifact = await persist(ownerUserId, spaceId, {
          id:
            operationKey === undefined
              ? undefined
              : deterministicArtifactId(ownerUserId, operationKey, id, values),
          name: `${source.name.replace(/\.pdf$/i, "")} — filled.pdf`,
          bytes: output,
          inspection,
          source: `Filled from ${source.name}`,
          parentId: id,
        });
        return {
          artifact,
          receipt: {
            artifactId: artifact.id,
            parentId: artifact.parentId,
            name: artifact.name,
            source: artifact.source,
            pageCount: artifact.pageCount,
            filledFields: artifact.fields.map((field) => field.name),
            createdAt: artifact.createdAt,
          },
        };
      });
    },

    receipt,
  };
}
