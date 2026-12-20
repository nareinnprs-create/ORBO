import { afterEach, expect, test } from "bun:test";
import {
  attachmentsSupported,
  messageBody,
  toAttachmentPart,
  uploadToChannel,
  writeClipboard,
} from "./attachments";
import { en, es, getLocale, missingKeys, setLocale, t } from "./i18n";

afterEach(() => setLocale("en"));

test("the mobile i18n scaffold has an English catalogue and a Spanish stub", () => {
  expect(t("settings.language")).toBe("Language");
  setLocale("es");
  expect(getLocale()).toBe("es");
  expect(t("settings.language")).toBe("Idioma");
  // Keys the stub does not carry fall back to English.
  expect(t("settings.feedback.title")).toBe(en["settings.feedback.title"]);
  expect(missingKeys("es")).toContain("settings.feedback.title");
  expect(Object.keys(es).length).toBeLessThanOrEqual(Object.keys(en).length);
});

test("an uploaded attachment becomes the message's AttachmentPart", () => {
  const part = toAttachmentPart({
    id: "att-1",
    name: "photo.png",
    mimeType: "image/png",
  });
  expect(part.type).toBe("image");
  expect(part.source).toMatchObject({
    type: "url",
    value: "/api/attachments/att-1",
    mimeType: "image/png",
  });
  expect(part.metadata).toEqual({
    attachmentId: "att-1",
    filename: "photo.png",
  });

  expect(
    toAttachmentPart({ id: "att-2", name: "notes.txt", mimeType: "text/plain" })
      .type,
  ).toBe("document");
});

test("a message body sends structured attachment ids instead of markdown links", () => {
  expect(messageBody("Look at this", ["att-1", "att-1", ""])).toEqual({
    text: "Look at this",
    attachmentIds: ["att-1"],
  });
  // Attachment-only messages carry no text key at all.
  expect(messageBody("   ", ["att-2"])).toEqual({ attachmentIds: ["att-2"] });
  expect(messageBody("  hello  ", [])).toEqual({ text: "hello" });
  expect(messageBody("", [])).toEqual({});
});

test("uploadToChannel posts multipart and returns the server row", async () => {
  const original = global.fetch;
  const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
  global.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method, body: init?.body });
    return Response.json(
      {
        id: "att-9",
        name: "report.pdf",
        mimeType: "application/pdf",
        kind: "file",
        sizeBytes: 42,
      },
      { status: 201 },
    );
  }) as unknown as typeof fetch;
  try {
    const uploaded = await uploadToChannel("chan-1", "group-1", {
      uri: "file:///tmp/report.pdf",
      name: "report.pdf",
      mimeType: "application/pdf",
    });
    expect(uploaded).toEqual({
      id: "att-9",
      name: "report.pdf",
      mimeType: "application/pdf",
      kind: "file",
      sizeBytes: 42,
    });
    expect(calls[0]).toMatchObject({
      url: "/api/channels/chan-1/attachments",
      method: "POST",
    });
    expect(calls[0]?.body).toBeInstanceOf(FormData);
  } finally {
    global.fetch = original;
  }
});

test("uploadToChannel carries the server's refusal sentence", async () => {
  const original = global.fetch;
  global.fetch = (async () =>
    Response.json(
      { error: "'x.svg' is an SVG, which is not accepted." },
      { status: 415 },
    )) as unknown as typeof fetch;
  try {
    await expect(
      uploadToChannel("chan-1", "group-1", {
        uri: "file:///tmp/x.svg",
        name: "x.svg",
        mimeType: "image/svg+xml",
      }),
    ).rejects.toThrow("SVG");
  } finally {
    global.fetch = original;
  }
});

test("a build without the native picker or clipboard says so instead of crashing", async () => {
  // Neither expo-document-picker nor expo-clipboard is installed in the test environment.
  expect(attachmentsSupported()).toBe(false);
  await expect(writeClipboard("hi")).rejects.toThrow(/clipboard/i);
});
