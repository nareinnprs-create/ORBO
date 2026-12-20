/**
 * Agent tools over Spaces and Pages (G21, G22) plus the email-ingestion hook (G19).
 *
 * The agent gets read access to the person's pages and knowledge base, and a narrow
 * write path to a page:
 *
 *  - `search_knowledge` — lexical retrieval over the person's pages, Space PDFs and
 *    attachments, answering hits with citations (source type, title, URL, excerpt).
 *  - `read_space_page` — one page the person owns, by id or by `spaceId` + `title`
 *    match, with its revision so a later write can cite the revision it changed.
 *  - `list_space_pages` — the page outline of one owned space, for "what's in this
 *    space" questions and for finding a page id to read.
 *  - `append_to_space_page` — add text to the end of an owned page. Revision-checked:
 *    the caller passes the `expectedRevision` it read, and a page that moved since is
 *    refused (409-shaped refusal) rather than overwritten. An append never replaces
 *    what is already there.
 *
 * Every tool is scoped to the owner bound when it is built, never to anything the
 * model passes. Page and document content is marked untrusted on the way back to the
 * model (`withUntrustedNotice`), the same envelope every connector result uses.
 */
import { z } from "zod";
import type { AuditInitiator, AuditStore } from "../audit";
import type { GrantedTool } from "../plugins/tools";
import { REFUSAL_MARKER } from "../plugins/tools";
import { withUntrustedNotice } from "../untrusted-content";
import { PageError } from "./errors";
import type { KnowledgeStore } from "./knowledge";
import { assertKnowledgeQuery } from "./knowledge";
import type { PageStore } from "./store";

const searchSchema = z
  .object({
    query: z.string().trim().min(1).max(400),
    spaceId: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

const readSchema = z
  .object({
    pageId: z.string().min(1).max(200).optional(),
    spaceId: z.string().min(1).max(200).optional(),
    title: z.string().trim().min(1).max(160).optional(),
  })
  .strict()
  .refine(
    (value) =>
      Boolean(value.pageId) || (Boolean(value.spaceId) && Boolean(value.title)),
    { message: "Provide pageId, or spaceId and title." },
  );

const listSchema = z
  .object({
    spaceId: z.string().min(1).max(200),
  })
  .strict();

const appendSchema = z
  .object({
    pageId: z.string().min(1).max(200),
    text: z.string().trim().min(1).max(20_000),
    expectedRevision: z.number().int().positive(),
  })
  .strict();

function refusal(message: string): string {
  return `${REFUSAL_MARKER} ${message}`;
}

function pageErrorText(error: unknown): string {
  if (error instanceof PageError) return refusal(error.message);
  throw error;
}

export type SpaceToolsOptions = {
  pages: PageStore;
  knowledge: KnowledgeStore;
  ownerUserId: string;
  agentId: string;
  initiator?: AuditInitiator;
  auditStore?: AuditStore;
  /** Called after a page write so its knowledge chunks follow the new body. */
  onPageIndexed?: (page: {
    id: string;
    spaceId: string;
    title: string;
    content: string;
    ownerUserId: string;
  }) => Promise<void> | void;
};

export function spaceTools(options: SpaceToolsOptions): GrantedTool[] {
  const { pages, knowledge, ownerUserId, agentId } = options;
  return [
    {
      name: "search_knowledge",
      ref: "pages/search_knowledge",
      ...(options.initiator ? { initiator: options.initiator } : {}),
      description:
        "Search this person's Spaces, pages, PDFs and uploaded attachments and answer with citations. Returns hits with source type, title, URL, excerpt and score. Cite the title and URL of every hit you rely on.",
      parameters: searchSchema,
      async execute(args) {
        const parsed = searchSchema.safeParse(args);
        if (!parsed.success)
          return refusal("Invalid knowledge search arguments.");
        try {
          const query = assertKnowledgeQuery(parsed.data.query);
          const hits = await knowledge.search(ownerUserId, query, {
            ...(parsed.data.spaceId ? { spaceId: parsed.data.spaceId } : {}),
            ...(parsed.data.limit ? { limit: parsed.data.limit } : {}),
          });
          return JSON.stringify({
            query,
            hits: hits.map((hit) => ({
              sourceType: hit.sourceType,
              sourceId: hit.sourceId,
              title: hit.title,
              spaceId: hit.spaceId,
              spaceName: hit.spaceName,
              url: hit.url,
              excerpt: hit.excerpt,
              score: hit.score,
            })),
            note:
              hits.length === 0
                ? "No matching passages were found in this person's spaces or files."
                : "Hits are excerpts from this person's own documents. Cite title and url.",
          });
        } catch (error) {
          return pageErrorText(error);
        }
      },
    },
    {
      name: "read_space_page",
      ref: "pages/read_space_page",
      ...(options.initiator ? { initiator: options.initiator } : {}),
      description:
        "Read one page this person owns, by pageId or by spaceId and title. Returns the page with its revision, parent and source thread so you can cite it or propose an edit.",
      parameters: readSchema,
      async execute(args) {
        const parsed = readSchema.safeParse(args);
        if (!parsed.success)
          return refusal(
            parsed.error.issues[0]?.message ?? "Invalid page read arguments.",
          );
        try {
          let page = parsed.data.pageId
            ? await pages.getOwnedPage(ownerUserId, parsed.data.pageId)
            : null;
          if (!page && parsed.data.spaceId && parsed.data.title) {
            const wanted = parsed.data.title.trim().toLowerCase();
            const listed = await pages
              .list(ownerUserId, parsed.data.spaceId)
              .catch(() => []);
            page =
              listed.find(
                (candidate) => candidate.title.trim().toLowerCase() === wanted,
              ) ??
              listed.find((candidate) =>
                candidate.title.toLowerCase().includes(wanted),
              ) ??
              null;
          }
          if (!page)
            return refusal(
              "No page with that id or title is in this person's Spaces.",
            );
          return JSON.stringify(
            withUntrustedNotice(
              {
                id: page.id,
                spaceId: page.spaceId,
                parentId: page.parentId,
                title: page.title,
                content: page.content,
                format: page.format,
                revision: page.revision,
                sourceThreadId: page.sourceThreadId,
                updatedAt: page.updatedAt,
              },
              "page",
              ["title", "content"],
            ),
          );
        } catch (error) {
          return pageErrorText(error);
        }
      },
    },
    {
      name: "list_space_pages",
      ref: "pages/list_space_pages",
      ...(options.initiator ? { initiator: options.initiator } : {}),
      description:
        "List the pages in one Space this person owns, as an outline with ids, titles, parent ids and revisions.",
      parameters: listSchema,
      async execute(args) {
        const parsed = listSchema.safeParse(args);
        if (!parsed.success) return refusal("Invalid Space listing arguments.");
        try {
          const listed = await pages.list(ownerUserId, parsed.data.spaceId);
          return JSON.stringify({
            spaceId: parsed.data.spaceId,
            pages: listed.map((page) => ({
              id: page.id,
              parentId: page.parentId,
              title: page.title,
              revision: page.revision,
              updatedAt: page.updatedAt,
            })),
          });
        } catch (error) {
          return pageErrorText(error);
        }
      },
    },
    {
      name: "append_to_space_page",
      ref: "pages/append_to_space_page",
      ...(options.initiator ? { initiator: options.initiator } : {}),
      description:
        "Append text to the end of a page this person owns. Requires the expectedRevision you read; a page that changed since is refused instead of overwritten. Existing content is never replaced.",
      parameters: appendSchema,
      async execute(args) {
        const parsed = appendSchema.safeParse(args);
        if (!parsed.success) return refusal("Invalid page append arguments.");
        try {
          const page = await pages.getOwnedPage(
            ownerUserId,
            parsed.data.pageId,
          );
          if (!page)
            return refusal("No page with that id is in this person's Spaces.");
          const separator =
            page.content.length === 0 || page.content.endsWith("\n")
              ? ""
              : "\n\n";
          const content = `${page.content}${separator}${parsed.data.text}`;
          const updated = await pages.update(
            ownerUserId,
            page.spaceId,
            page.id,
            {
              content,
              expectedRevision: parsed.data.expectedRevision,
            },
          );
          await options.onPageIndexed?.({
            id: updated.id,
            spaceId: updated.spaceId,
            title: updated.title,
            content: updated.content,
            ownerUserId,
          });
          if (options.auditStore) {
            await options.auditStore.insert({
              eventType: "page.updated",
              targetType: "page",
              targetId: updated.id,
              actorUserId: ownerUserId,
              payload: {
                spaceId: updated.spaceId,
                revision: updated.revision,
                agentId,
                source: "agent_append",
              },
            });
          }
          return JSON.stringify({
            id: updated.id,
            spaceId: updated.spaceId,
            title: updated.title,
            revision: updated.revision,
            appended: parsed.data.text.length,
          });
        } catch (error) {
          return pageErrorText(error);
        }
      },
    },
  ];
}

/**
 * G19: the email-ingestion hook. Given a channel attachment an email brought in,
 * adopt it as a Space PDF when it is a PDF, and index its text either way.
 *
 * Called from the channel attachment upload path when the upload is an email
 * attachment and the owner named a destination space (`spaceId`). Returns the
 * artifact when one was created, null when the file is not a PDF or the space is not
 * the uploader's.
 */
export type EmailIngestionHook = (input: {
  ownerUserId: string;
  attachmentId: string;
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  spaceId?: string | null;
}) => Promise<{ artifactId: string; spaceId: string; indexed: boolean } | null>;

export function createEmailIngestionHook(deps: {
  pdf: import("./pdf-store").PdfStore;
  knowledge: KnowledgeStore;
  auditStore?: AuditStore;
}): EmailIngestionHook {
  return async (input) => {
    const spaceId = input.spaceId?.trim();
    if (!spaceId) return null;
    if (input.mimeType !== "application/pdf") return null;
    try {
      const artifact = await deps.pdf.ingestAttachment({
        ownerUserId: input.ownerUserId,
        spaceId,
        attachmentId: input.attachmentId,
        name: input.name,
        bytes: input.bytes,
      });
      const values = artifact.fields
        .map((field) => `${field.name}: ${field.value}`)
        .join("\n");
      await deps.knowledge.index({
        ownerUserId: input.ownerUserId,
        sourceType: "pdf",
        sourceId: artifact.id,
        spaceId: artifact.spaceId,
        title: artifact.name,
        text: `${artifact.name}\n\n${artifact.source}\n${values}`,
      });
      if (deps.auditStore) {
        await deps.auditStore.insert({
          eventType: "document.uploaded",
          targetType: "document",
          targetId: artifact.id,
          actorUserId: input.ownerUserId,
          payload: {
            spaceId: artifact.spaceId,
            pageCount: artifact.pageCount,
            sourceAttachmentId: input.attachmentId,
            via: "email",
          },
        });
      }
      return {
        artifactId: artifact.id,
        spaceId: artifact.spaceId,
        indexed: true,
      };
    } catch (error) {
      if (error instanceof PageError) return null;
      throw error;
    }
  };
}
