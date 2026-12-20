import { IconArrowLeft, IconMessage } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { ErrorState, LoadingState } from "@/components/ui/states";
import { threadPageQueryOptions } from "@/lib/pages/thread";

/**
 * The page <-> thread conversation drawer (G22): from a page, open the conversation
 * that minted it (`sourceThreadId`, or the thread named by `?reviewThreadId=`).
 *
 * The drawer is where the "review before saving" card lives when the page was
 * opened without a review thread in the URL: the page still names its source
 * thread, so the review affordance does not disappear on a reload.
 *
 * It also answers the reverse question — which page did this conversation mint? —
 * through `threadPageQueryOptions`; when the linked page is a different one, the
 * drawer links to it instead of showing the current page's review card.
 */
export function PageConversationDrawer({
  pageId,
  title,
  threadId,
  children,
}: {
  pageId: string;
  title: string;
  /** The conversation to open; absent leaves the button out. */
  threadId?: string | null;
  /** The review card (or any other conversation content) shown while open. */
  children?: React.ReactNode;
}) {
  // Keyed on page and thread, so a different page opens closed and its content
  // never lingers from the previous page.
  const drawerKey = `${pageId}\u0000${threadId ?? ""}`;
  const [openKey, setOpenKey] = useState<string | null>(null);
  const open = openKey === drawerKey;
  const thread = useQuery({
    ...threadPageQueryOptions(threadId ?? ""),
    enabled: open && Boolean(threadId),
  });

  if (!threadId) return null;

  const linked = thread.data;
  const samePage = linked?.id === pageId;

  return (
    <>
      <Button
        size="xs"
        variant="ghost"
        aria-label="Conversation"
        onClick={() => setOpenKey(drawerKey)}
      >
        <IconMessage />
        Conversation
      </Button>
      <Sheet
        open={open}
        onOpenChange={(next) => setOpenKey(next ? drawerKey : null)}
      >
        <SheetContent
          side="right"
          className="w-full gap-0 sm:max-w-lg"
          style={{ width: "min(560px, 100vw)", maxWidth: "100vw" }}
        >
          <SheetHeader className="border-b border-border px-4 py-3">
            <SheetTitle className="text-sm">Conversation</SheetTitle>
            <SheetDescription className="text-muted-foreground text-xs">
              The thread that worked on “{title}”.
            </SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
            {thread.isPending ? (
              <LoadingState label="Loading conversation…" />
            ) : thread.isError ? (
              <ErrorState>
                {thread.error instanceof Error
                  ? thread.error.message
                  : "Could not load this conversation."}
              </ErrorState>
            ) : linked && !samePage ? (
              <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm">
                <p className="text-muted-foreground text-xs">
                  This conversation saved a different page.
                </p>
                <Link
                  className="mt-1 inline-flex items-center gap-1 font-medium hover:underline"
                  to="/spaces/$spaceId/pages/$pageId"
                  params={{ spaceId: linked.spaceId, pageId: linked.id }}
                >
                  <IconArrowLeft className="size-3.5" />
                  {linked.title}
                </Link>
              </div>
            ) : (
              (children ?? (
                <p className="text-muted-foreground text-sm">
                  This conversation has not saved a page yet. Approve a draft in
                  the conversation to save it here.
                </p>
              ))
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
