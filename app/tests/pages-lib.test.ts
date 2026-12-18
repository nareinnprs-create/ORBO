import { describe, expect, test } from "bun:test";
import { PageAutosave } from "@/lib/pages/autosave";
import {
  applySlashBlock,
  emptyUndo,
  filterSlashBlocks,
  inspectMarkdown,
  pushUndo,
  redo,
  slashBlocks,
  undo,
  wrapSelection,
} from "@/lib/pages/markdown";
import { type PageRecord, pageTree } from "@/lib/pages/queries";
import { matchesReviewedDraft } from "@/lib/pages/review";
import { mergePageSnapshot } from "@/lib/pages/snapshots";

function page(overrides: Partial<PageRecord> = {}): PageRecord {
  return {
    id: "page-1",
    spaceId: "space-1",
    parentId: null,
    title: "Plan",
    content: "# Plan",
    format: "markdown",
    revision: 1,
    sourceThreadId: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe("markdown helpers", () => {
  test("plain markdown is visual-safe; images/html/extended are not", () => {
    expect(inspectMarkdown("# Title\n\n- [ ] task\n\n**bold**").supported).toBe(
      true,
    );
    expect(inspectMarkdown("![alt](x.png)").supported).toBe(false);
    expect(inspectMarkdown("<div>x</div>").supported).toBe(false);
    expect(inspectMarkdown("---\ntitle: x\n---\nbody").supported).toBe(false);
  });

  test("slash blocks filter and apply at the caret", () => {
    expect(filterSlashBlocks("head").map((block) => block.title)).toEqual([
      "Heading 1",
      "Heading 2",
      "Heading 3",
    ]);
    const source = "Intro\n/he";
    const heading = slashBlocks.find((block) => block.title === "Heading 2");
    const applied = applySlashBlock(source, source.length, heading!);
    expect(applied.value).toBe("Intro\n## ");
    expect(applied.caret).toBe("Intro\n## ".length);
  });

  test("undo/redo round-trips and selection wrapping", () => {
    let stack = pushUndo(emptyUndo, "a", "b");
    const undone = undo(stack, "b");
    expect(undone?.value).toBe("a");
    stack = undone!.stack;
    const redone = redo(stack, "a");
    expect(redone?.value).toBe("b");
    expect(undo(emptyUndo, "x")).toBeNull();
    const wrapped = wrapSelection("hello world", 6, 11, "**");
    expect(wrapped.value).toBe("hello **world**");
    expect(wrapped.start).toBe(8);
  });
});

describe("page tree and snapshots", () => {
  test("nested parentId becomes a tree; orphans lift to root", () => {
    const tree = pageTree([
      page({ id: "a" }),
      page({ id: "b", parentId: "a" }),
      page({ id: "c", parentId: "gone" }),
    ]);
    expect(tree.map((node) => node.page.id)).toEqual(["a", "c"]);
    expect(tree[0].children[0].page.id).toBe("b");
  });

  test("merge keeps newer revisions and honours tombstones", () => {
    const known = [page({ revision: 3 }), page({ id: "page-2", revision: 1 })];
    const merged = mergePageSnapshot(
      known,
      [page({ revision: 2 }), page({ id: "page-2", revision: 4 })],
      new Set(["page-2"]),
    );
    expect(merged.find((p) => p.id === "page-1")?.revision).toBe(3);
    expect(merged.find((p) => p.id === "page-2")?.revision).toBe(1);
  });
});

describe("review draft matching", () => {
  test("matches only the exact draft; no snapshot matches anything", () => {
    const receipt = {
      reviewDraft: { title: "T", content: "C", spaceId: "s" },
    };
    expect(
      matchesReviewedDraft(receipt, { title: "T", content: "C", spaceId: "s" }),
    ).toBe(true);
    expect(
      matchesReviewedDraft(receipt, { title: "T", content: "X", spaceId: "s" }),
    ).toBe(false);
    expect(
      matchesReviewedDraft({ reviewDraft: null }, { anything: true }),
    ).toBe(true);
  });
});

describe("PageAutosave", () => {
  test("saves after a debounce and increments revision", async () => {
    const saves: { revision: number; content: string }[] = [];
    const autosave = new PageAutosave(async (_id, patch) => {
      saves.push({ revision: patch.expectedRevision, content: patch.content });
      return page({
        content: patch.content,
        revision: patch.expectedRevision + 1,
      });
    }, 5);
    autosave.receive(page());
    autosave.edit({ content: "changed" });
    expect(autosave.getSnapshot().status).toBe("dirty");
    expect(autosave.dirty).toBe(true);
    await tick(20);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toEqual({ revision: 1, content: "changed" });
    expect(autosave.getSnapshot().status).toBe("saved");
    expect(autosave.getSnapshot().page?.revision).toBe(2);
    autosave.dispose();
  });

  test("a 409 becomes a conflict that keeps the draft; useLatest resolves it", async () => {
    const autosave = new PageAutosave(async () => {
      throw Object.assign(new Error("conflict"), { status: 409 });
    }, 5);
    autosave.receive(page());
    autosave.edit({ content: "my draft" });
    await tick(20);
    expect(autosave.getSnapshot().status).toBe("conflict");
    expect(autosave.getSnapshot().draft?.content).toBe("my draft");
    // A newer remote revision arrives while dirty -> conflict with the remote kept.
    autosave.receive(page({ revision: 3, content: "remote" }));
    expect(autosave.getSnapshot().remote?.revision).toBe(3);
    autosave.takeLatest();
    expect(autosave.getSnapshot().status).toBe("saved");
    expect(autosave.getSnapshot().draft?.content).toBe("remote");
    autosave.dispose();
  });

  test("over-limit content fails locally and keeps the draft", async () => {
    let called = 0;
    const autosave = new PageAutosave(async () => {
      called += 1;
      return page();
    }, 5);
    autosave.receive(page());
    autosave.edit({ content: "x".repeat(100_001) });
    await tick(20);
    expect(called).toBe(0);
    expect(autosave.getSnapshot().status).toBe("error");
    expect(autosave.getSnapshot().draft?.content.length).toBe(100_001);
    autosave.dispose();
  });
});
