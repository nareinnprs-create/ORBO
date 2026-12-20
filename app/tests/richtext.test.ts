import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  documentStats,
  elementToMarkdown,
  htmlToMarkdown,
  markdownToHtml,
  visualSupported,
} from "@/lib/pages/richtext";

/**
 * G18: the Markdown <-> HTML round trip behind the visual editor. The stored document
 * stays Markdown; the editor writes HTML into its contenteditable and converts back
 * with `htmlToMarkdown`/`elementToMarkdown`. Constructs the visual model cannot
 * round-trip are refused by `visualSupported` and stay in source mode.
 */

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

describe("markdown -> HTML -> markdown (G18)", () => {
  test("headings, lists, task lists, quotes, code and rules round-trip", () => {
    const source = [
      "# Title",
      "",
      "Intro with **bold**, *italic*, `code` and ~~gone~~.",
      "",
      "- one",
      "- two",
      "",
      "1. first",
      "2. second",
      "",
      "- [ ] todo",
      "- [x] done",
      "",
      "> quoted line",
      "",
      "```",
      "const x = 1;",
      "```",
      "",
      "---",
    ].join("\n");
    const html = markdownToHtml(source);
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>italic</em>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<s>gone</s>");
    expect(html).toContain('data-type="task"');
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<pre><code>const x = 1;</code></pre>");
    expect(html).toContain("<hr>");
    const back = htmlToMarkdown(html);
    expect(back).toContain("# Title");
    expect(back).toContain("**bold**");
    expect(back).toContain("*italic*");
    expect(back).toContain("`code`");
    expect(back).toContain("~~gone~~");
    expect(back).toContain("- one");
    expect(back).toContain("1. first");
    expect(back).toContain("- [ ] todo");
    expect(back).toContain("- [x] done");
    expect(back).toContain("> quoted line");
    expect(back).toContain("```\nconst x = 1;\n```");
    expect(back).toContain("---");
    // A second pass is stable: the visual editor does not drift the document.
    expect(htmlToMarkdown(markdownToHtml(back))).toBe(back);
  });

  test("text is escaped; a script tag in the source is text, never markup", () => {
    const html = markdownToHtml('Use <b> carefully & watch "quotes".');
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&amp;");
    expect(html).toContain("&quot;");
  });

  test("elementToMarkdown reads a DOM element the way the editor does", () => {
    const root = document.createElement("div");
    root.innerHTML =
      "<h2>Plan</h2><p>Bring <strong>lunch</strong> and <em>water</em>.</p><ul><li>a</li><li>b</li></ul>";
    const markdown = elementToMarkdown(root);
    expect(markdown).toBe(
      "## Plan\n\nBring **lunch** and *water*.\n\n- a\n- b",
    );
  });

  test("empty paragraphs are dropped; unknown blocks keep their words", () => {
    expect(htmlToMarkdown("<p></p><p>   </p><p>Kept</p>")).toBe("Kept");
    expect(htmlToMarkdown("<section><p>One</p><p>Two</p></section>")).toBe(
      "One\n\nTwo",
    );
  });

  test("images, raw HTML, tables and front matter stay in Markdown source mode", () => {
    expect(visualSupported("# Fine\n\n- [ ] task").supported).toBe(true);
    expect(visualSupported("![alt](x.png)").supported).toBe(false);
    expect(visualSupported("<div>x</div>").supported).toBe(false);
    expect(
      visualSupported("| a | b |\n| --- | --- |\n| 1 | 2 |").supported,
    ).toBe(false);
    expect(visualSupported("---\ntitle: x\n---\nbody").supported).toBe(false);
    expect(visualSupported("| a | b |").reason).toContain("table");
  });

  test("documentStats counts words and characters", () => {
    expect(documentStats("one two three")).toEqual({
      words: 3,
      characters: 13,
    });
    expect(documentStats("   ")).toEqual({ words: 0, characters: 3 });
  });
});
