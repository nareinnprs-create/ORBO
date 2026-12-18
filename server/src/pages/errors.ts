/**
 * The one refusal type the Spaces/Pages/PDF module throws (16 §2.3).
 *
 * `status` is the answer the route returns verbatim: 400 for a bad shape, 403 for a
 * revoked space, 404 for a row that is not there, 409 for a stale revision or a
 * conflicting review receipt, 413 for an oversize PDF, 422 for a malformed or
 * unfillable PDF. Messages are the ones a person reads, ported from the legacy
 * contract so clients that matched on them keep matching.
 */
export class PageError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "PageError";
    this.status = status;
  }
}

export const PAGE_LIMITS = {
  title: 160,
  content: 100_000,
  reviewContent: 20_000,
  spaceName: 60,
  spaceDescription: 500,
  toolCallId: 200,
} as const;
