import { z } from "zod";
import { PAGE_LIMITS } from "./errors";

/**
 * The request shapes, ported byte-for-byte from the legacy pages contract (16 §2.3).
 * Strict objects, so an unknown key is a 400 rather than a silent drop.
 */
export const pageInput = z
  .object({
    title: z.string().trim().min(1).max(PAGE_LIMITS.title),
    content: z.string().max(PAGE_LIMITS.content).default(""),
    parentId: z.string().min(1).nullable().default(null),
  })
  .strict();

export const pagePatch = z
  .object({
    title: z.string().trim().min(1).max(PAGE_LIMITS.title).optional(),
    content: z.string().max(PAGE_LIMITS.content).optional(),
    parentId: z.string().min(1).nullable().optional(),
    expectedRevision: z.number().int().positive(),
  })
  .strict();

export const spaceInput = z
  .object({
    name: z.string().trim().min(1).max(PAGE_LIMITS.spaceName),
    description: z
      .string()
      .trim()
      .max(PAGE_LIMITS.spaceDescription)
      .default(""),
  })
  .strict();

export const spacePatch = z
  .object({
    name: z.string().trim().min(1).max(PAGE_LIMITS.spaceName).optional(),
    description: z.string().trim().max(PAGE_LIMITS.spaceDescription).optional(),
  })
  .strict();

export const pageReviewDraftSchema = z
  .object({
    title: z.string().trim().min(1).max(PAGE_LIMITS.title),
    content: z.string().min(1).max(PAGE_LIMITS.reviewContent),
    spaceId: z.string().min(1),
  })
  .strict();

export const pageReviewRequest = pageReviewDraftSchema.extend({
  toolCallId: z.string().min(1).max(PAGE_LIMITS.toolCallId),
});

/** `page_reviews.thread_id` references `threads.thread_id`, so ids are text here. */
export const threadIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(PAGE_LIMITS.toolCallId);

export type PageInput = z.infer<typeof pageInput>;
export type PagePatch = z.infer<typeof pagePatch>;
export type SpaceInput = z.infer<typeof spaceInput>;
export type SpacePatch = z.infer<typeof spacePatch>;
export type PageReviewDraft = z.infer<typeof pageReviewDraftSchema>;
