import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render } from "@testing-library/react";
import {
  EvidenceBundle,
  recordEvidenceBundle,
  VersionDiff,
} from "@/components/gallery/rea";
import { settleReactWork } from "./settle-react-work";

/** The two REA gallery components draw what a Bot hands them: a bundle's files, a diff's colours. */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

test("a live evidence bundle is archived for the Bot it was drawn for", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ bundle: { id: "b1" } }), {
      status: 201,
    });
  }) as typeof fetch);
  try {
    const view = render(
      <EvidenceBundle
        agentId="bot-1"
        caption="Decompiled with REA"
        files={[{ name: "classes.dex", size: "24.1 MB" }]}
        summary="Token in shared_prefs."
        threadId="thread-9"
        title="Telegram Android"
      />,
    );
    await settleReactWork();
    expect(view.getByText("Token in shared_prefs.")).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/evidence-bundles");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.credentials).toBe("include");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      botId: "bot-1",
      threadId: "thread-9",
      title: "Telegram Android",
      caption: "Decompiled with REA",
      summary: "Token in shared_prefs.",
      files: [{ name: "classes.dex", size: "24.1 MB" }],
    });
  } finally {
    fetchSpy.mockRestore();
  }
});

test("a preview or a test without a Bot records nothing, and a failed archive never hides the card", async () => {
  const calls: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
  ) => {
    calls.push(String(input));
    throw new Error("offline");
  }) as unknown as typeof fetch);
  try {
    const preview = render(
      <EvidenceBundle summary="Preview only." title="Preview" />,
    );
    await settleReactWork();
    expect(preview.getByText("Preview only.")).toBeTruthy();
    expect(calls).toHaveLength(0);

    const view = render(
      <EvidenceBundle
        agentId="bot-1"
        summary="Still on screen."
        title="Live"
      />,
    );
    await settleReactWork();
    expect(calls).toEqual(["/api/evidence-bundles"]);
    expect(view.getByText("Still on screen.")).toBeTruthy();
  } finally {
    fetchSpy.mockRestore();
  }
});

test("recordEvidenceBundle posts once per call and skips an incomplete bundle", async () => {
  const bodies: unknown[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    _input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 201 });
  }) as typeof fetch);
  try {
    await recordEvidenceBundle(undefined, { title: "x", summary: "y" });
    await recordEvidenceBundle("bot-1", { title: "x" });
    expect(bodies).toHaveLength(0);
    await recordEvidenceBundle("bot-1", {
      title: "Telegram Android",
      summary: "Token in shared_prefs.",
    });
    expect(bodies).toEqual([
      {
        botId: "bot-1",
        title: "Telegram Android",
        summary: "Token in shared_prefs.",
        files: [],
      },
    ]);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("an evidence bundle shows its findings and lists its files", () => {
  const view = render(
    <EvidenceBundle
      title="Telegram Android 10.14.2"
      caption="Decompiled with REA"
      summary="The session token is stored unencrypted."
      files={[
        { name: "classes.dex", size: "24.1 MB", note: "Main dex" },
        { name: "lib/arm64-v8a/libtm.so", size: "3.2 MB" },
      ]}
    />,
  );
  expect(
    view.getByText("The session token is stored unencrypted."),
  ).toBeTruthy();
  expect(view.getByText("classes.dex")).toBeTruthy();
  expect(view.getByText("24.1 MB")).toBeTruthy();
  expect(view.getByText("Main dex")).toBeTruthy();
  expect(view.getByText("lib/arm64-v8a/libtm.so")).toBeTruthy();
});

test("an empty bundle says so instead of showing a blank list", () => {
  const view = render(
    <EvidenceBundle title="Nothing kept" summary="No files." files={[]} />,
  );
  expect(view.getByText(/No files recorded/)).toBeTruthy();
});

test("a diff colours added, removed and hunk lines", () => {
  const view = render(
    <VersionDiff
      from="10.14.1"
      to="10.14.2"
      diff={"@@ -1,3 +1,3 @@\n-old\n+new\n keep"}
    />,
  );
  const lines = [...view.container.querySelectorAll("pre")];
  expect(lines).toHaveLength(4);
  expect(lines[0].className).toContain("text-sky-700");
  expect(lines[1].className).toContain("bg-red-500/10");
  expect(lines[2].className).toContain("bg-emerald-500/10");
  expect(lines[3].className).not.toContain("bg-");
});

test("a version label pair is shown beside the title", () => {
  const view = render(<VersionDiff from="1.0" to="1.1" diff="" />);
  expect(view.getByText("1.0 → 1.1")).toBeTruthy();
  expect(view.getByText("No changes.")).toBeTruthy();
});
