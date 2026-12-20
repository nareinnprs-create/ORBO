/**
 * Markdown <-> HTML conversion for the in-repo visual editor (G18).
 *
 * The page's stored format stays Markdown (`pages.content`), so the visual editor and
 * the Markdown source view are two views of one document. The supported subset is the
 * one the block toolbar produces: headings, paragraphs, bullet/ordered lists, task
 * lists, quotes, fenced code, horizontal rules, and inline bold/italic/code/strike.
 * Anything else (images, raw HTML, tables, front matter) is detected by
 * `inspectMarkdown` and the editor stays in Markdown source mode so nothing is
 * rewritten behind the person's back.
 *
 * The HTML written here is the editor's own `innerHTML`: text is escaped, no raw HTML
 * from the source passes through, and `htmlToMarkdown` reads back only the tags this
 * module emits. That is what makes the round trip safe and lossless for the subset.
 */
import { inspectMarkdown } from "./markdown";

const escapeHtml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const escapeAttr = (text: string) => escapeHtml(text).replace(/'/g, "&#39;");

/** Decode the entities `escapeHtml` writes, for text read back out of the DOM. */
function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Inline Markdown -> HTML for one line of text (already outside code fences). */
export function inlineToHtml(text: string): string {
  let out = "";
  let index = 0;
  const pattern =
    /(`+)([\s\S]*?)\1|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|\*([^*\s][\s\S]*?)\*|_([^_\s][\s\S]*?)_|~~([\s\S]+?)~~/g;
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    if (at > index) out += escapeHtml(text.slice(index, at));
    if (match[2] !== undefined) out += `<code>${escapeHtml(match[2])}</code>`;
    else if (match[3] !== undefined || match[4] !== undefined)
      out += `<strong>${inlineToHtml(match[3] ?? match[4] ?? "")}</strong>`;
    else if (match[5] !== undefined || match[6] !== undefined)
      out += `<em>${inlineToHtml(match[5] ?? match[6] ?? "")}</em>`;
    else if (match[7] !== undefined) out += `<s>${inlineToHtml(match[7])}</s>`;
    index = at + match[0].length;
  }
  if (index < text.length) out += escapeHtml(text.slice(index));
  return out;
}

/** One line of HTML (tags from `inlineToHtml`) back to Markdown. */
export function inlineToMarkdown(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<code>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
      const decoded = decodeEntities(inner);
      const ticks = /`/.test(decoded) ? "``" : "`";
      return `${ticks}${decoded}${ticks}`;
    })
    .replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner: string) => {
      const value = inlineToMarkdown(inner);
      return value.trim() ? `**${value}**` : value;
    })
    .replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner: string) => {
      const value = inlineToMarkdown(inner);
      return value.trim() ? `*${value}*` : value;
    })
    .replace(
      /<(s|del|strike)>([\s\S]*?)<\/\1>/gi,
      (_m, _tag, inner: string) => {
        const value = inlineToMarkdown(inner);
        return value.trim() ? `~~${value}~~` : value;
      },
    );
}

const FENCE = /^\s{0,3}(```|~~~)/;

/**
 * Markdown -> editor HTML. Unsupported documents answer the source's HTML-escaped
 * paragraph form so the editor never loses text; callers check `inspectMarkdown`
 * first and keep source mode for those.
 */
export function markdownToHtml(source: string): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  const isBlockStart = (line: string) =>
    /^\s{0,3}(#{1,6})\s+/.test(line) ||
    /^\s{0,3}([-*+])\s+/.test(line) ||
    /^\s{0,3}\d+[.)]\s+/.test(line) ||
    /^\s{0,3}>\s?/.test(line) ||
    /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line) ||
    FENCE.test(line);

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (FENCE.test(line)) {
      const marker = line.trim().slice(0, 3);
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith(marker)) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(heading[1]?.length ?? 1, 6);
      out.push(`<h${level}>${inlineToHtml(heading[2] ?? "")}</h${level}>`);
      i += 1;
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }
    if (/^\s{0,3}([-*+])\s+\[[ xX]\]\s+/.test(line)) {
      const items: string[] = [];
      while (
        i < lines.length &&
        /^\s{0,3}[-*+]\s+\[[ xX]\]\s+/.test(lines[i] ?? "")
      ) {
        const match = /^\s{0,3}[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(
          lines[i] ?? "",
        );
        const checked = (match?.[1] ?? " ").toLowerCase() === "x";
        items.push(
          `<li data-checked="${checked ? "true" : "false"}"><input type="checkbox"${checked ? " checked" : ""} disabled>${inlineToHtml(match?.[2] ?? "")}</li>`,
        );
        i += 1;
      }
      out.push(`<ul data-type="task">${items.join("")}</ul>`);
      continue;
    }
    if (/^\s{0,3}[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s{0,3}[-*+]\s+/.test(lines[i] ?? "")) {
        items.push(
          `<li>${inlineToHtml((lines[i] ?? "").replace(/^\s{0,3}[-*+]\s+/, ""))}</li>`,
        );
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }
    if (/^\s{0,3}\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s{0,3}\d+[.)]\s+/.test(lines[i] ?? "")) {
        items.push(
          `<li>${inlineToHtml((lines[i] ?? "").replace(/^\s{0,3}\d+[.)]\s+/, ""))}</li>`,
        );
        i += 1;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }
    if (/^\s{0,3}>\s?/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i] ?? "")) {
        quoted.push(inlineToHtml((lines[i] ?? "").replace(/^\s{0,3}>\s?/, "")));
        i += 1;
      }
      out.push(
        `<blockquote>${quoted.map((q) => `<p>${q}</p>`).join("")}</blockquote>`,
      );
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    // Paragraph: consecutive plain lines.
    const paragraph: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !isBlockStart(lines[i] ?? "")
    ) {
      paragraph.push(lines[i] ?? "");
      i += 1;
    }
    if (paragraph.length > 0)
      out.push(`<p>${paragraph.map((p) => inlineToHtml(p)).join("<br>")}</p>`);
    else i += 1;
  }
  return out.join("\n");
}

/**
 * Editor HTML -> Markdown. Walks block children of the editor root and the inline
 * runs inside them; unknown elements fall back to their text content so a paste never
 * drops words. Blank paragraphs are dropped so Markdown does not accumulate blank
 * lines.
 */
export function htmlToMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(
    `<body>${html}</body>`,
    "text/html",
  );
  const blocks: string[] = [];
  for (const node of Array.from(doc.body.childNodes)) {
    const block = blockToMarkdown(node);
    if (block !== null && block.trim() !== "") blocks.push(block);
  }
  return blocks.join("\n\n");
}

export function elementToMarkdown(element: HTMLElement): string {
  return Array.from(element.childNodes)
    .map((node) => blockToMarkdown(node))
    .filter((block): block is string => block !== null && block.trim() !== "")
    .join("\n\n");
}

function blockToMarkdown(node: Node): string | null {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? "";
    return text.trim() ? text.trim() : null;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const element = node as HTMLElement;
  const tag = element.tagName.toLowerCase();
  if (
    tag === "h1" ||
    tag === "h2" ||
    tag === "h3" ||
    tag === "h4" ||
    tag === "h5" ||
    tag === "h6"
  ) {
    const level = Number(tag.slice(1));
    return `${"#".repeat(level)} ${inlineChildrenToMarkdown(element).trim()}`;
  }
  if (tag === "p" || tag === "div") {
    const inner = inlineChildrenToMarkdown(element).trim();
    return inner ? inner : null;
  }
  if (tag === "hr") return "---";
  if (tag === "pre") {
    const code = element.textContent ?? "";
    return `\`\`\`\n${code.replace(/\n$/, "")}\n\`\`\``;
  }
  if (tag === "blockquote") {
    const inner = Array.from(element.childNodes)
      .map((child) => blockToMarkdown(child))
      .filter((value): value is string => value !== null)
      .join("\n")
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    return inner || null;
  }
  if (tag === "ul" || tag === "ol") {
    const ordered = tag === "ol";
    const task = element.getAttribute("data-type") === "task";
    const items = Array.from(element.children)
      .filter((child) => child.tagName.toLowerCase() === "li")
      .map((item, index) => {
        const li = item as HTMLElement;
        const inline = inlineChildrenToMarkdown(li).trim();
        if (task) {
          const checked =
            li.getAttribute("data-checked") === "true" ||
            li
              .querySelector('input[type="checkbox"]')
              ?.hasAttribute("checked") === true;
          return `- [${checked ? "x" : " "}] ${inline}`;
        }
        return ordered ? `${index + 1}. ${inline}` : `- ${inline}`;
      });
    return items.join("\n");
  }
  if (tag === "li") {
    return `- ${inlineChildrenToMarkdown(element).trim()}`;
  }
  if (tag === "br") return "\n";
  // Unknown block-level wrapper (a pasted <section>, <article>, <table>…): recurse over children.
  const nested = Array.from(element.childNodes)
    .map((child) => blockToMarkdown(child))
    .filter((value): value is string => value !== null && value.trim() !== "");
  if (nested.length > 0) return nested.join("\n\n");
  const text = element.textContent ?? "";
  return text.trim() ? text.trim() : null;
}

function inlineChildrenToMarkdown(element: HTMLElement): string {
  return Array.from(element.childNodes)
    .map((child) => inlineNodeToMarkdown(child))
    .join("");
}

function inlineNodeToMarkdown(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? "").replace(/\u00a0/g, " ");
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const element = node as HTMLElement;
  const tag = element.tagName.toLowerCase();
  if (tag === "br") return "\n";
  const inner = Array.from(element.childNodes)
    .map((child) => inlineNodeToMarkdown(child))
    .join("");
  if (tag === "strong" || tag === "b")
    return inner.trim() ? `**${inner}**` : inner;
  if (tag === "em" || tag === "i") return inner.trim() ? `*${inner}*` : inner;
  if (tag === "s" || tag === "del" || tag === "strike")
    return inner.trim() ? `~~${inner}~~` : inner;
  if (tag === "code") {
    const ticks = inner.includes("`") ? "``" : "`";
    return `${ticks}${inner}${ticks}`;
  }
  if (tag === "a") {
    const href = element.getAttribute("href") ?? "";
    return href ? `[${inner}](${href})` : inner;
  }
  return inner;
}

/**
 * Whether the visual editor can round-trip this source. Anything `inspectMarkdown`
 * already refuses (images, raw HTML, footnotes, fences, front matter) stays in source
 * mode; tables are also source-only because the block model has no table node.
 */
export function visualSupported(source: string): {
  supported: boolean;
  reason?: string;
} {
  const inspection = inspectMarkdown(source);
  if (!inspection.supported) return inspection;
  if (
    /^\s{0,3}\|.*\|\s*$/m.test(source) ||
    /^\s{0,3}\|?\s*:?-{3,}/m.test(source)
  ) {
    return {
      supported: false,
      reason:
        "This document contains a table, which needs Markdown source mode. Nothing has been changed.",
    };
  }
  return { supported: true };
}

/** Word and character counts for the editor's status line. */
export function documentStats(markdown: string): {
  words: number;
  characters: number;
} {
  const characters = markdown.length;
  const words = markdown.trim() ? markdown.trim().split(/\s+/).length : 0;
  return { words, characters };
}

export { escapeAttr, escapeHtml };
