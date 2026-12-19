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
import { Textarea } from "@/components/ui/textarea";
import { PageAutosave } from "@/lib/pages/autosave";
import {
  applySlashBlock,
  emptyUndo,
  filterSlashBlocks,
  inspectMarkdown,
  pushUndo,
  redo,
  type SlashBlock,
  type UndoStack,
  undo,
  wrapSelection,
} from "@/lib/pages/markdown";
import { savePageMutationOptions } from "@/lib/pages/mutations";
import { type PageRecord, pageQueryOptions } from "@/lib/pages/queries";
import { queryClient } from "@/query-client";
import { PageConversationDrawer } from "./conversation-drawer";
import { PageReviewCard } from "./review-card";

const STATUS_LABEL: Record<string, string> = {
  saved: "Saved",
  dirty: "Unsaved changes",
  saving: "Saving…",
  error: "Not saved",
  conflict: "Conflict — your draft is kept",
};

/**
 * Markdown page editor with a visual block toolbar, `/` slash commands, undo/redo,
 * autosave with revision checks, and a review-before-save handoff. Visual mode is
 * the same Markdown source with toolbar helpers; constructs it cannot safely edit
 * keep the editor in source mode (see `inspectMarkdown`).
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
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [undoStack, setUndoStack] = useState<UndoStack>(emptyUndo);
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState("");
  const [showReview, setShowReview] = useState(false);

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
  const inspection = useMemo(() => inspectMarkdown(source), [source]);
  // The conversation behind this page: the review thread in the URL wins, then the
  // thread that minted the page (`sourceThreadId`, kept when the thread row exists).
  const conversationThreadId = reviewThreadId ?? pageQuery.data?.sourceThreadId;

  const applyValue = useCallback(
    (value: string, caret?: number) => {
      if (!autosave || !draft) return;
      setUndoStack((stack) => pushUndo(stack, draft.content, value));
      autosave.edit({ content: value });
      if (caret !== undefined) {
        requestAnimationFrame(() => {
          textareaRef.current?.setSelectionRange(caret, caret);
        });
      }
    },
    [autosave, draft],
  );

  const caret = () => textareaRef.current?.selectionStart ?? source.length;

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

  function onSourceChange(value: string) {
    if (!draft) return;
    const before = source.slice(0, caret());
    const slashMatch = /(?:^|\s)\/([^\s/]*)$/.exec(before);
    setSlashOpen(!!slashMatch);
    setSlashQuery(slashMatch?.[1] ?? "");
    applyValue(value, caret());
  }

  function runSlash(block: SlashBlock) {
    const result = applySlashBlock(source, caret(), block);
    setSlashOpen(false);
    setSlashQuery("");
    applyValue(result.value, result.caret);
  }

  function toolbar(
    action: "bold" | "italic" | "code" | "h1" | "h2" | "ul" | "ol" | "quote",
  ) {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? 0;
    const end = el?.selectionEnd ?? 0;
    if (action === "bold" || action === "italic" || action === "code") {
      const marker = action === "bold" ? "**" : action === "italic" ? "*" : "`";
      const result = wrapSelection(source, start, end, marker);
      applyValue(result.value, result.start);
      requestAnimationFrame(() =>
        textareaRef.current?.setSelectionRange(result.start, result.end),
      );
      return;
    }
    const prefix =
      action === "h1"
        ? "# "
        : action === "h2"
          ? "## "
          : action === "ul"
            ? "- "
            : action === "ol"
              ? "1. "
              : "> ";
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    const value = `${source.slice(0, lineStart)}${prefix}${source.slice(lineStart)}`;
    applyValue(value, start + prefix.length);
  }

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

      {!inspection.supported ? (
        <p
          className="px-3 py-2 text-amber-600 text-xs dark:text-amber-500"
          role="status"
        >
          {inspection.reason}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-1 px-1 py-2">
        {(
          [
            ["bold", "Bold"],
            ["italic", "Italic"],
            ["code", "Code"],
            ["h1", "H1"],
            ["h2", "H2"],
            ["ul", "Bullet list"],
            ["ol", "Numbered list"],
            ["quote", "Quote"],
          ] as const
        ).map(([action, label]) => (
          <Button
            key={action}
            size="xs"
            variant="ghost"
            disabled={!inspection.supported}
            onClick={() => toolbar(action)}
          >
            {label}
          </Button>
        ))}
        <span className="text-muted-foreground ml-2 text-xs">
          {source.length.toLocaleString()} / 100,000
        </span>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col px-1 pb-4">
        <Textarea
          ref={textareaRef}
          aria-label="Page content"
          className="min-h-[50vh] flex-1 font-mono text-sm"
          value={source}
          onChange={(event) => onSourceChange(event.target.value)}
          onKeyDown={(event) => {
            const mod = event.ctrlKey || event.metaKey;
            if (mod && event.key.toLowerCase() === "z" && !event.shiftKey) {
              event.preventDefault();
              doUndo();
            } else if (
              mod &&
              (event.key.toLowerCase() === "y" ||
                (event.shiftKey && event.key.toLowerCase() === "z"))
            ) {
              event.preventDefault();
              doRedo();
            } else if (mod && event.key.toLowerCase() === "s") {
              event.preventDefault();
              void autosave.flush(true);
            } else if (event.key === "Escape") {
              setSlashOpen(false);
            }
          }}
        />
        {slashOpen && inspection.supported ? (
          <ul
            aria-label="Slash commands"
            className="absolute bottom-full left-2 z-10 mb-1 max-h-64 w-72 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-md"
          >
            {filterSlashBlocks(slashQuery).map((block) => (
              <li key={block.title}>
                <button
                  type="button"
                  className="flex w-full flex-col rounded-md px-2 py-1.5 text-left hover:bg-muted"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    runSlash(block);
                  }}
                >
                  <span className="text-sm">{block.title}</span>
                  <span className="text-muted-foreground text-xs">
                    {block.description}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

export type { PageRecord };
