/**
 * Markdown source helpers for the page editor (16 §4 step 5).
 *
 * The visual editor is a plain textarea with a block toolbar and `/` slash commands
 * over the same Markdown source; `inspectMarkdown` tells the editor when the source
 * uses constructs the visual toolbar cannot safely round-trip (images, HTML, front
 * matter, tables with odd shapes), in which case the editor stays in source mode and
 * says so. Nothing is rewritten behind the person's back.
 */

export type MarkdownInspection = { supported: boolean; reason?: string };

const EXTENDED = [
  /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/m,
  /^\[\^[^\]]+\]:/m,
  /^\s*(\$\$|:::)/m,
];

/** Constructs the visual toolbar does not edit: images, raw HTML tags, footnotes. */
const VISUAL_UNSAFE = [
  /!\[[^\]]*\]\([^)]*\)/,
  /<[a-zA-Z][^>]*>/,
  /^\[\^[^\]]+\]:/m,
  /^\s{0,3}(```|~~~)/m,
];

export function inspectMarkdown(source: string): MarkdownInspection {
  if (EXTENDED.some((pattern) => pattern.test(source)))
    return {
      supported: false,
      reason:
        "This document contains extended Markdown. Source mode preserves it exactly.",
    };
  if (VISUAL_UNSAFE.some((pattern) => pattern.test(source)))
    return {
      supported: false,
      reason:
        "This document contains images, HTML, or formatting that needs Markdown source mode. Nothing has been changed.",
    };
  return { supported: true };
}

export type SlashBlock = {
  title: string;
  description: string;
  /** Text inserted in place of the `/query` token, with the caret marker `|`. */
  insert: string;
};

export const slashBlocks: SlashBlock[] = [
  { title: "Text", description: "Start with a plain paragraph", insert: "|" },
  {
    title: "Heading 1",
    description: "A large section heading",
    insert: "# |",
  },
  {
    title: "Heading 2",
    description: "A medium section heading",
    insert: "## |",
  },
  {
    title: "Heading 3",
    description: "A small section heading",
    insert: "### |",
  },
  {
    title: "Bullet list",
    description: "A simple unordered list",
    insert: "- |",
  },
  {
    title: "Numbered list",
    description: "An ordered sequence",
    insert: "1. |",
  },
  {
    title: "Checklist",
    description: "Track things to do",
    insert: "- [ ] |",
  },
  {
    title: "Quote",
    description: "Highlight a passage",
    insert: "> |",
  },
  {
    title: "Code",
    description: "A code block",
    insert: "```\n|\n```",
  },
  {
    title: "Divider",
    description: "Separate sections",
    insert: "---\n|",
  },
];

export function filterSlashBlocks(query: string): SlashBlock[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return slashBlocks;
  return slashBlocks.filter(
    (block) =>
      block.title.toLowerCase().includes(needle) ||
      block.description.toLowerCase().includes(needle),
  );
}

/**
 * Applies a slash block at the caret. `before` is the text up to the caret, ending
 * in `/query`; `after` is the rest. Returns the new text and where the caret lands.
 */
export function applySlashBlock(
  source: string,
  caret: number,
  block: SlashBlock,
): { value: string; caret: number } {
  const before = source.slice(0, caret);
  const after = source.slice(caret);
  const slashAt = before.lastIndexOf("/");
  const start = slashAt >= 0 ? slashAt : caret;
  const prefix = source.slice(0, start);
  const [insertBefore, insertAfter = ""] = block.insert.split("|");
  const value = `${prefix}${insertBefore}${insertAfter}${after}`;
  return { value, caret: prefix.length + insertBefore.length };
}

export type UndoStack = {
  past: string[];
  future: string[];
};

export const emptyUndo: UndoStack = { past: [], future: [] };
const UNDO_LIMIT = 100;

/** Records `previous` as an undo step before a new value replaces it. */
export function pushUndo(
  stack: UndoStack,
  previous: string,
  next: string,
): UndoStack {
  if (previous === next) return stack;
  const past = [...stack.past, previous].slice(-UNDO_LIMIT);
  return { past, future: [] };
}

export function undo(
  stack: UndoStack,
  current: string,
): { stack: UndoStack; value: string } | null {
  const value = stack.past.at(-1);
  if (value === undefined) return null;
  return {
    stack: {
      past: stack.past.slice(0, -1),
      future: [...stack.future, current].slice(-UNDO_LIMIT),
    },
    value,
  };
}

export function redo(
  stack: UndoStack,
  current: string,
): { stack: UndoStack; value: string } | null {
  const value = stack.future.at(-1);
  if (value === undefined) return null;
  return {
    stack: {
      past: [...stack.past, current].slice(-UNDO_LIMIT),
      future: stack.future.slice(0, -1),
    },
    value,
  };
}

/** Wraps the current selection (or inserts the markers) for a toolbar button. */
export function wrapSelection(
  source: string,
  start: number,
  end: number,
  marker: string,
): { value: string; start: number; end: number } {
  const selected = source.slice(start, end);
  const value = `${source.slice(0, start)}${marker}${selected}${marker}${source.slice(end)}`;
  const caretStart = start + marker.length;
  return { value, start: caretStart, end: caretStart + selected.length };
}
