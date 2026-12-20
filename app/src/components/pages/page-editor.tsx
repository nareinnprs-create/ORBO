import { useMutation, useQuery } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ErrorState, LoadingState } from "@/components/ui/states";
import { PageAutosave } from "@/lib/pages/autosave";
import {
  emptyUndo,
  pushUndo,
  redo,
  type UndoStack,
  undo,
} from "@/lib/pages/markdown";
import { savePageMutationOptions } from "@/lib/pages/mutations";
import { type PageRecord, pageQueryOptions } from "@/lib/pages/queries";
import { documentStats, visualSupported } from "@/lib/pages/richtext";
import { queryClient } from "@/query-client";
import { PageConversationDrawer } from "./conversation-drawer";
import { PageReviewCard } from "./review-card";
import { MarkdownSourceEditor, RichEditor } from "./rich-editor";

const STATUS_LABEL: Record<string, string> = {
  saved: "Saved",
  dirty: "Unsaved changes",
  saving: "Saving…",
  error: "Not saved",
  conflict: "Conflict — your draft is kept",
};

type EditorMode = "visual" | "markdown";

/**
 * Page editor (G18): a visual rich-text editor (contenteditable over the page's
 * Markdown, with a formatting toolbar, `/` slash commands, checklist/quote/code
 * blocks and native undo) plus a Markdown source mode. The stored document stays
 * Markdown, so the visual and source views are two views of one document and the
 * review card reads the same text.
 *
 * Constructs the visual model cannot round-trip (images, raw HTML, tables, front
 * matter) keep the editor in Markdown source mode and say so — nothing is rewritten.
 * Autosave with revision checks and the review-before-save handoff are unchanged from
 * the Markdown editor; the conversation drawer is always available for the thread
 * that minted the page.
 */
export function PageEditor({
  spaceId,
  pageId,
  reviewThreadId,
}: {
  spaceId: string;
  pageId: string;
  reviewThreadId?: string;
}) {
  const pageQuery = useQuery(pageQueryOptions(spaceId, pageId));
  const [autosave, setAutosave] = useState<PageAutosave | null>(null);
  const savePage = useMutation(savePageMutationOptions(queryClient));
  const [undoStack, setUndoStack] = useState<UndoStack>(emptyUndo);
  const [showReview, setShowReview] = useState(false);
  const [mode, setMode] = useState<EditorMode>("visual");

  const savePageRef = useRef(savePage.mutateAsync);
  savePageRef.current = savePage.mutateAsync;
  useEffect(() => {
    const controller = new PageAutosave((id, patch, signal) =>
      savePageRef.current({
        spaceId,
        pageId: id,
        ...patch,
        signal,
      }),
    );
    setAutosave(controller);
    return () => controller.dispose();
  }, [spaceId]);

  const state = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        autosave ? autosave.subscribe(listener) : () => undefined,
      [autosave],
    ),
    useCallback(
      () => autosave?.getSnapshot() ?? { status: "saved" as const },
      [autosave],
    ),
  );

  useEffect(() => {
    if (autosave && pageQuery.data) autosave.receive(pageQuery.data);
  }, [autosave, pageQuery.data]);

  const draft = state.draft;
  const source = draft?.content ?? "";
  const visual = useMemo(() => visualSupported(source), [source]);
  // The conversation behind this page: the review thread in the URL wins, then the
  // thread that minted the page (`sourceThreadId`, kept when the thread row exists).
  const conversationThreadId = reviewThreadId ?? pageQuery.data?.sourceThreadId;

  const applyValue = useCallback(
    (value: string) => {
      if (!autosave || !draft) return;
      setUndoStack((stack) => pushUndo(stack, draft.content, value));
      autosave.edit({ content: value });
    },
    [autosave, draft],
  );

  if (pageQuery.isPending) return <LoadingState label="Loading page…" />;
  if (pageQuery.isError)
    return (
      <ErrorState>
        {pageQuery.error instanceof Error
          ? pageQuery.error.message
          : "Could not load this page."}
      </ErrorState>
    );
  if (!autosave || !draft) return <LoadingState label="Opening editor…" />;

  // A document with constructs the visual model cannot edit is always shown in
  // Markdown source mode, with the reason visible; the toggle is disabled.
  const effectiveMode: EditorMode = visual.supported ? mode : "markdown";
  const stats = documentStats(source);

  function doUndo() {
    const result = undo(undoStack, source);
    if (!result) return;
    setUndoStack(result.stack);
    autosave?.edit({ content: result.value });
  }

  function doRedo() {
    const result = redo(undoStack, source);
    if (!result) return;
    setUndoStack(result.stack);
    autosave?.edit({ content: result.value });
  }

  async function retry() {
    await autosave?.flush(true);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-1 py-2">
        <Input
          aria-label="Page title"
          className="h-9 max-w-sm font-medium"
          value={draft.title}
          onChange={(event) => autosave?.edit({ title: event.target.value })}
        />
        <span className="text-muted-foreground text-xs" role="status">
          {STATUS_LABEL[state.status] ?? state.status}
          {state.page ? ` · rev ${state.page.revision}` : ""}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <div
            aria-label="Editor mode"
            className="flex items-center rounded-lg border border-border p-0.5"
            role="toolbar"
          >
            <Button
              size="xs"
              variant={effectiveMode === "visual" ? "secondary" : "ghost"}
              aria-pressed={effectiveMode === "visual"}
              disabled={!visual.supported}
              onClick={() => setMode("visual")}
            >
              Visual
            </Button>
            <Button
              size="xs"
              variant={effectiveMode === "markdown" ? "secondary" : "ghost"}
              aria-pressed={effectiveMode === "markdown"}
              onClick={() => setMode("markdown")}
            >
              Markdown
            </Button>
          </div>
          <Button
            size="xs"
            variant="ghost"
            onClick={doUndo}
            disabled={undoStack.past.length === 0}
          >
            Undo
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={doRedo}
            disabled={undoStack.future.length === 0}
          >
            Redo
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={retry}
            disabled={state.status === "saving"}
          >
            Save now
          </Button>
          <PageConversationDrawer
            pageId={pageId}
            title={draft.title}
            threadId={conversationThreadId}
          >
            {reviewThreadId ? (
              <PageReviewCard
                threadId={reviewThreadId}
                toolCallId={`editor-${pageId}-${state.page?.revision ?? 1}`}
                draft={{ title: draft.title, content: draft.content, spaceId }}
              />
            ) : null}
          </PageConversationDrawer>
          {reviewThreadId ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => setShowReview((open) => !open)}
            >
              Review before saving
            </Button>
          ) : null}
        </div>
      </div>

      {state.status === "conflict" ? (
        <div className="flex flex-wrap items-center gap-2 border-amber-500/40 border-b bg-amber-500/10 px-3 py-2 text-sm">
          <span>{state.error}</span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => autosave.takeLatest()}
          >
            Load latest revision
          </Button>
        </div>
      ) : state.status === "error" && state.error ? (
        <ErrorState className="px-3 py-2">{state.error}</ErrorState>
      ) : null}

      {showReview && reviewThreadId ? (
        <div className="px-3">
          <PageReviewCard
            threadId={reviewThreadId}
            toolCallId={`editor-${pageId}-${state.page?.revision ?? 1}`}
            draft={{ title: draft.title, content: draft.content, spaceId }}
          />
        </div>
      ) : null}

      {!visual.supported ? (
        <p
          className="px-3 py-2 text-amber-600 text-xs dark:text-amber-500"
          role="status"
        >
          {visual.reason}
        </p>
      ) : null}

      {effectiveMode === "visual" ? (
        <RichEditor
          markdown={source}
          ariaLabel="Page content"
          onChange={(value) => applyValue(value)}
          onSave={() => void autosave.flush(true)}
          onExitSource={() => setMode("markdown")}
        />
      ) : (
        <MarkdownSourceEditor
          markdown={source}
          ariaLabel="Page content (Markdown)"
          onChange={(value) => applyValue(value)}
          onSave={() => void autosave.flush(true)}
        />
      )}

      <div className="flex items-center gap-3 border-t border-border px-3 py-1.5 text-muted-foreground text-xs">
        <span>
          {stats.words.toLocaleString()} words ·{" "}
          {stats.characters.toLocaleString()} / 100,000 characters
        </span>
        <span className="ml-auto">
          Ctrl/⌘+S saves now · Ctrl/⌘+M toggles Markdown
        </span>
      </div>
    </div>
  );
}

export type { PageRecord };
