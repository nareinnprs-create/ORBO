import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  applySlashBlock,
  filterSlashBlocks,
  type SlashBlock,
} from "@/lib/pages/markdown";
import {
  elementToMarkdown,
  markdownToHtml,
  visualSupported,
} from "@/lib/pages/richtext";

/**
 * The in-repo rich-text editor (G18).
 *
 * A `contenteditable` surface over the page's Markdown: the toolbar applies inline and
 * block formatting through `document.execCommand` (the browser's own editing engine,
 * which keeps its native undo stack), and every input is converted back to Markdown
 * with `htmlToMarkdown` so the stored document stays the same Markdown the source view
 * and the review card read.
 *
 * Constructs the visual model cannot round-trip (images, raw HTML, tables, front
 * matter) are refused by `visualSupported`; the parent keeps Markdown source mode for
 * those and nothing is rewritten. The component itself never owns the save: it reports
 * the new Markdown through `onChange` and the page's `PageAutosave` handles revision
 * checks and conflict handling.
 */

export type RichEditorHandle = {
  focus: () => void;
};

const TOOLBAR: {
  action:
    | "bold"
    | "italic"
    | "strike"
    | "code"
    | "h1"
    | "h2"
    | "h3"
    | "ul"
    | "ol"
    | "task"
    | "quote"
    | "hr";
  label: string;
  command: string;
  value?: string;
}[] = [
  { action: "bold", label: "Bold", command: "bold" },
  { action: "italic", label: "Italic", command: "italic" },
  { action: "strike", label: "Strike", command: "strikeThrough" },
  { action: "code", label: "Code", command: "code" },
  { action: "h1", label: "H1", command: "formatBlock", value: "h1" },
  { action: "h2", label: "H2", command: "formatBlock", value: "h2" },
  { action: "h3", label: "H3", command: "formatBlock", value: "h3" },
  { action: "ul", label: "Bullet list", command: "insertUnorderedList" },
  { action: "ol", label: "Numbered list", command: "insertOrderedList" },
  { action: "task", label: "Checklist", command: "insertHTML" },
  {
    action: "quote",
    label: "Quote",
    command: "formatBlock",
    value: "blockquote",
  },
  { action: "hr", label: "Divider", command: "insertHorizontalRule" },
];

/** The `/` menu's block inserts, reused from the Markdown editor's slash table. */
const SLASH_INSERT: Record<string, string> = {
  Text: "<p>|</p>",
  "Heading 1": "<h1>|</h1>",
  "Heading 2": "<h2>|</h2>",
  "Heading 3": "<h3>|</h3>",
  "Bullet list": "<ul><li>|</li></ul>",
  "Numbered list": "<ol><li>|</li></ol>",
  Checklist:
    '<ul data-type="task"><li data-checked="false"><input type="checkbox" disabled>|</li></ul>',
  Quote: "<blockquote><p>|</p></blockquote>",
  Code: "<pre><code>|</code></pre>",
  Divider: "<hr><p>|</p>",
};

export function RichEditor({
  markdown,
  onChange,
  onSave,
  onExitSource,
  ariaLabel = "Page content",
}: {
  markdown: string;
  onChange: (next: string) => void;
  /** Ctrl/Cmd+S: the parent flushes the autosave. */
  onSave?: () => void;
  /** Exit source mode / the editor's own "Markdown" toggle is handled by the parent. */
  onExitSource?: () => void;
  ariaLabel?: string;
}) {
  const editorRef = useRef<HTMLDivElement>(null);
  const lastMarkdown = useRef(markdown);
  const composing = useRef(false);
  const [slash, setSlash] = useState<{
    query: string;
    x: number;
    y: number;
  } | null>(null);
  const supported = useMemo(() => visualSupported(markdown), [markdown]);

  // Write the HTML into the DOM only when the Markdown came from somewhere else (the
  // source view, a conflict reload, the first paint). Our own edits round-trip to the
  // same Markdown and must not reset the caret. The HTML comes from `markdownToHtml`,
  // which escapes every character of text; it is assigned imperatively so React never
  // reconciles children it did not create.
  useEffect(() => {
    const element = editorRef.current;
    if (!element || !supported.supported) return;
    if (markdown === lastMarkdown.current && element.innerHTML) return;
    lastMarkdown.current = markdown;
    element.innerHTML = markdownToHtml(markdown);
  }, [markdown, supported.supported]);

  if (!supported.supported) {
    return (
      <div
        className="px-1 py-4 text-amber-600 text-sm dark:text-amber-500"
        role="status"
      >
        {supported.reason}
      </div>
    );
  }

  function emit() {
    const element = editorRef.current;
    if (!element) return;
    const next = elementToMarkdown(element);
    lastMarkdown.current = next;
    onChange(next);
  }

  function updateSlashFromSelection() {
    const selection = window.getSelection();
    const element = editorRef.current;
    if (!selection?.rangeCount || !element) {
      setSlash(null);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!element.contains(range.startContainer)) {
      setSlash(null);
      return;
    }
    const node = range.startContainer;
    const before =
      node.nodeType === Node.TEXT_NODE
        ? (node.textContent ?? "").slice(0, range.startOffset)
        : "";
    const match = /(?:^|\s)\/([^\s/]*)$/.exec(before);
    if (!match) {
      setSlash(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const host = element.getBoundingClientRect();
    setSlash({
      query: match[1] ?? "",
      x: Math.max(0, rect.left - host.left),
      y: Math.max(0, rect.bottom - host.top + 4),
    });
  }

  function runSlash(block: SlashBlock) {
    const selection = window.getSelection();
    const element = editorRef.current;
    if (!selection?.rangeCount || !element) return;
    const range = selection.getRangeAt(0);
    // Remove the typed `/query` token before the caret.
    const node = range.startContainer;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      const before = text.slice(0, range.startOffset);
      const match = /(?:^|\s)\/([^\s/]*)$/.exec(before);
      if (match) {
        const removeFrom =
          before.length - match[0].length + (match[0].startsWith("/") ? 0 : 1);
        const next = `${text.slice(0, removeFrom)}${text.slice(range.startOffset)}`;
        node.textContent = next;
        const offset = Math.min(removeFrom, next.length);
        range.setStart(node, offset);
        range.collapse(true);
      }
    }
    const html = SLASH_INSERT[block.title] ?? `<p>${block.title}</p>`;
    const [before, after = ""] = html.split("|");
    document.execCommand(
      "insertHTML",
      false,
      `${before}<span data-caret></span>${after}`,
    );
    const caret = element.querySelector("[data-caret]");
    if (caret) {
      const caretRange = document.createRange();
      caretRange.setStartBefore(caret);
      caretRange.collapse(true);
      selection.removeAllRanges();
      selection.addRange(caretRange);
      caret.remove();
    }
    setSlash(null);
    emit();
  }

  function toolbar(action: string) {
    editorRef.current?.focus();
    if (action === "code") {
      document.execCommand("formatBlock", false, "pre");
    } else if (action === "task") {
      document.execCommand(
        "insertHTML",
        false,
        SLASH_INSERT.Checklist?.replace("|", "") ?? "",
      );
    } else {
      const entry = TOOLBAR.find((candidate) => candidate.action === action);
      if (entry) document.execCommand(entry.command, false, entry.value);
    }
    emit();
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key.toLowerCase() === "s") {
      event.preventDefault();
      onSave?.();
      return;
    }
    if (event.key === "Escape" && slash) {
      setSlash(null);
      return;
    }
    if (mod && event.key.toLowerCase() === "m") {
      event.preventDefault();
      onExitSource?.();
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        aria-label="Formatting"
        className="flex flex-wrap items-center gap-1 px-1 py-2"
        role="toolbar"
      >
        {TOOLBAR.map((entry) => (
          <Button
            key={entry.action}
            size="xs"
            variant="ghost"
            onClick={() => toolbar(entry.action)}
            onMouseDown={(event) => event.preventDefault()}
          >
            {entry.label}
          </Button>
        ))}
      </div>
      <div className="relative min-h-0 flex-1 px-1 pb-4">
        {/*
          The contenteditable element is created imperatively (see the effect above): its HTML is
          the Markdown converted by `markdownToHtml`, escaped by that module, and never React's
          own string. React never owns its children, so typing does not fight the reconciler.
        */}
        {/*
          The contenteditable root is a rich-text editing host: `role="textbox"` with
          aria-multiline and a tab stop is what gives assistive tech a named, focusable
          editing region (a bare contenteditable div has no role and is not a form field).
        */}
        {/* biome-ignore lint/a11y/useSemanticElements: a contenteditable rich-text host is not a form input */}
        <div
          ref={editorRef}
          aria-label={ariaLabel}
          aria-multiline="true"
          className="prose-editor min-h-[50vh] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_h1]:font-bold [&_h1]:text-2xl [&_h2]:font-bold [&_h2]:text-xl [&_h3]:font-semibold [&_h3]:text-lg [&_li]:ml-5 [&_ol]:list-decimal [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-2 [&_ul]:list-disc"
          contentEditable
          role="textbox"
          suppressContentEditableWarning
          tabIndex={0}
          onBlur={() => setSlash(null)}
          onCompositionEnd={() => {
            composing.current = false;
            emit();
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onInput={() => {
            if (composing.current) return;
            updateSlashFromSelection();
            emit();
          }}
          onKeyDown={onKeyDown}
          onKeyUp={updateSlashFromSelection}
          onMouseUp={updateSlashFromSelection}
        />
        {slash ? (
          <ul
            aria-label="Slash commands"
            className="absolute z-10 max-h-64 w-72 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-md"
            style={{ left: slash.x, top: slash.y }}
          >
            {filterSlashBlocks(slash.query).map((block) => (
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

/**
 * The Markdown source view for constructs the visual editor refuses, and for people
 * who prefer typing Markdown. One textarea, the same slash table, no rewriting.
 */
export function MarkdownSourceEditor({
  markdown,
  onChange,
  onSave,
  ariaLabel = "Page content (Markdown)",
}: {
  markdown: string;
  onChange: (next: string) => void;
  onSave?: () => void;
  ariaLabel?: string;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState("");

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key.toLowerCase() === "s") {
      event.preventDefault();
      onSave?.();
    } else if (event.key === "Escape") {
      setSlashOpen(false);
    }
  }

  function onSourceChange(value: string) {
    const caret = textareaRef.current?.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const match = /(?:^|\s)\/([^\s/]*)$/.exec(before);
    setSlashOpen(!!match);
    setSlashQuery(match?.[1] ?? "");
    onChange(value);
  }

  function runSlash(block: SlashBlock) {
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? markdown.length;
    const result = applySlashBlock(markdown, caret, block);
    setSlashOpen(false);
    setSlashQuery("");
    onChange(result.value);
    requestAnimationFrame(() =>
      el?.setSelectionRange(result.caret, result.caret),
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col px-1 pb-4">
      <textarea
        ref={textareaRef}
        aria-label={ariaLabel}
        className="min-h-[50vh] flex-1 rounded-md border border-input bg-transparent px-3 py-2 font-mono text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        onChange={(event) => onSourceChange(event.target.value)}
        onKeyDown={onKeyDown}
        value={markdown}
      />
      {slashOpen ? (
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
  );
}
