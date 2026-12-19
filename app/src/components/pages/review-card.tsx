import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/states";
import {
  decidePageReview,
  type ReviewDraft,
  type ReviewedPage,
} from "@/lib/pages/review";

/**
 * Review-before-save card (18 §1a): shows the draft, nothing is saved until the
 * person approves, and the receipt outlives the page — a saved-then-deleted page
 * says so instead of offering a link that 404s.
 */
export function PageReviewCard({
  threadId,
  toolCallId,
  draft,
  onDecision,
  decided = false,
}: {
  threadId: string;
  toolCallId: string;
  draft: ReviewDraft;
  onDecision?: (result: { approved: boolean; deleted?: boolean }) => void;
  /**
   * Already decided somewhere else (a transcript re-render after the call completed): the card
   * says so and offers no buttons, so a second click cannot ask for another decision.
   */
  decided?: boolean;
}) {
  const [saved, setSaved] = useState<ReviewedPage | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [declined, setDeclined] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function decide(approved: boolean) {
    setBusy(true);
    setError(null);
    try {
      const result = await decidePageReview(
        threadId,
        toolCallId,
        draft,
        approved,
      );
      if (result && "deleted" in result) {
        setDeleted(true);
        onDecision?.({ approved, deleted: true });
      } else if (result) {
        setSaved(result);
        onDecision?.({ approved });
      } else {
        setDeclined(true);
        onDecision?.({ approved: false });
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not save the approved draft.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="Draft for review"
      className="mt-4 rounded-lg border border-border bg-card p-4 dark:border-transparent"
    >
      <header className="flex items-center justify-between gap-3">
        <div>
          <p className="font-medium text-sm">{draft.title}</p>
          <p className="text-muted-foreground text-xs">
            Nothing is saved until you approve.
          </p>
        </div>
        {saved && !deleted ? (
          <span className="text-emerald-600 text-xs dark:text-emerald-500">
            Saved
          </span>
        ) : deleted ? (
          <span className="text-muted-foreground text-xs">
            Saved, then deleted
          </span>
        ) : declined ? (
          <span className="text-muted-foreground text-xs">Declined</span>
        ) : decided ? (
          <span className="text-muted-foreground text-xs">Decided</span>
        ) : null}
      </header>
      <pre className="mt-3 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted/50 p-3 text-sm">
        {draft.content}
      </pre>
      {error ? <ErrorState className="mt-3">{error}</ErrorState> : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {saved && !deleted ? (
          <Button
            size="sm"
            render={(props) => (
              <a
                {...props}
                href={`/spaces/${encodeURIComponent(saved.spaceId)}/pages/${encodeURIComponent(saved.id)}`}
              />
            )}
          >
            Open page
          </Button>
        ) : declined || deleted || decided ? null : (
          <>
            <Button size="sm" disabled={busy} onClick={() => void decide(true)}>
              {busy ? "Saving…" : "Approve & save"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void decide(false)}
            >
              Decline
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
