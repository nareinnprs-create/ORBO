/**
 * G43 - mobile attachments (F1): pick a file, upload it to the channel, send it with the message.
 *
 * The upload contract is the web composer's, unchanged: `POST /api/channels/:channelId/attachments`
 * as multipart `form-data` under a `file` field, plus an `uploadGroup` so the server counts the
 * same unsent set the composer shows. The reply is `{ id, name, mimeType, kind, sizeBytes }` and
 * the message carries an `AttachmentPart` pointing at `/api/attachments/<id>`.
 *
 * The PICKER is the platform seam. React Native has no `<input type=file>`; the platform picker
 * is `expo-document-picker` (or `expo-image-picker` for photos), neither of which is a dependency
 * yet (a native module cannot run in Expo Go). `attachmentsSupported()` lazy-requires the picker
 * so the composer hides the attach button in a build without it, and `createNativePicker` throws a
 * clear sentence rather than crashing the bundle. Tests drive the pure helpers without a native
 * module.
 */
import type { AttachmentPart } from "../../shared/attachments";
import { attachmentUrl } from "../../shared/attachments";

export type PickedFile = {
  uri: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
};

export type NativePicker = () => Promise<PickedFile | null>;

/** The shape `POST /api/channels/:channelId/attachments` returns on success. */
export type UploadedAttachment = {
  id: string;
  name: string;
  mimeType: string;
  kind: "image" | "video" | "file";
  sizeBytes: number;
};

/** Whether a native document picker module can be loaded at runtime (false in Expo Go). */
export function attachmentsSupported(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("expo-document-picker");
    return true;
  } catch {
    return false;
  }
}

/**
 * The native picker, lazily requiring `expo-document-picker`. Returns null when the person
 * cancels; throws a readable sentence when the module is absent.
 */
export const createNativePicker: NativePicker = async () => {
  let picker: {
    getDocumentAsync: (options: {
      copyToCacheDirectory?: boolean;
      multiple?: boolean;
    }) => Promise<{
      canceled: boolean;
      assets?: {
        uri: string;
        name: string;
        mimeType?: string;
        size?: number;
      }[];
    }>;
  };
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    picker = require("expo-document-picker");
  } catch {
    throw new Error("Attachments are not available in this build.");
  }
  const result = await picker.getDocumentAsync({
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (result.canceled || !result.assets?.length) return null;
  const asset = result.assets[0];
  if (!asset) return null;
  return {
    uri: asset.uri,
    name: asset.name,
    mimeType: asset.mimeType ?? "application/octet-stream",
    ...(asset.size !== undefined ? { sizeBytes: asset.size } : {}),
  };
};

/** The `AttachmentPart` a sent message carries for an uploaded attachment. */
export function toAttachmentPart(
  uploaded: Pick<UploadedAttachment, "id" | "name" | "mimeType">,
): AttachmentPart {
  const type = uploaded.mimeType.startsWith("image/")
    ? "image"
    : uploaded.mimeType.startsWith("video/")
      ? "video"
      : "document";
  return {
    type,
    source: {
      type: "url",
      value: attachmentUrl(uploaded.id),
      mimeType: uploaded.mimeType,
    },
    metadata: { attachmentId: uploaded.id, filename: uploaded.name },
  };
}

/**
 * The body of a native conversation message: the typed text plus structured attachment
 * references (staged upload ids), which the delivery route resolves to `AttachmentPart`s for the
 * Bot's turn. This replaces the old markdown-link-in-text shortcut, so the Bot sees the actual
 * file instead of a URL it cannot fetch. Deduplicates ids and drops empties.
 */
export function messageBody(
  text: string,
  attachmentIds: readonly string[],
): { text?: string; attachmentIds?: string[] } {
  const trimmed = text.trim();
  const ids = [...new Set(attachmentIds.filter((id) => id.length > 0))];
  return {
    ...(trimmed ? { text: trimmed } : {}),
    ...(ids.length > 0 ? { attachmentIds: ids } : {}),
  };
}

/**
 * Upload one picked file to a channel. `uploadGroup` is one id per composer session so the
 * server's unsent-file cap counts the same set the composer shows (the web passes the same
 * field). Resolves with the server's attachment row; a refusal carries the server's sentence.
 */
export async function uploadToChannel(
  channelId: string,
  uploadGroup: string,
  file: PickedFile,
): Promise<UploadedAttachment> {
  const form = new FormData();
  form.append("uploadGroup", uploadGroup);
  // React Native's FormData accepts `{ uri, name, type }` as a file part.
  form.append("file", {
    uri: file.uri,
    name: file.name,
    type: file.mimeType,
  } as unknown as Blob);

  const response = await fetch(
    `/api/channels/${encodeURIComponent(channelId)}/attachments`,
    { method: "POST", credentials: "include", body: form },
  ).catch(() => null);
  if (!response) {
    throw new Error(`Could not upload "${file.name}".`);
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body
        ? (body as { error?: unknown }).error
        : undefined;
    throw new Error(
      typeof message === "string" && message.trim()
        ? message
        : `Could not upload "${file.name}".`,
    );
  }
  const uploaded = body as Partial<UploadedAttachment> | undefined;
  if (!uploaded || typeof uploaded.id !== "string") {
    throw new Error(`Could not upload "${file.name}".`);
  }
  return {
    id: uploaded.id,
    name: typeof uploaded.name === "string" ? uploaded.name : file.name,
    mimeType:
      typeof uploaded.mimeType === "string" ? uploaded.mimeType : file.mimeType,
    kind:
      uploaded.kind === "image" ||
      uploaded.kind === "video" ||
      uploaded.kind === "file"
        ? uploaded.kind
        : "file",
    sizeBytes: typeof uploaded.sizeBytes === "number" ? uploaded.sizeBytes : 0,
  };
}

/** Clipboard write (F8) via `expo-clipboard`, lazily required; a build without it says so. */
export async function writeClipboard(text: string): Promise<void> {
  let clipboard: { setStringAsync: (value: string) => Promise<boolean> };
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    clipboard = require("expo-clipboard");
  } catch {
    throw new Error("Copying to the clipboard is not available in this build.");
  }
  await clipboard.setStringAsync(text);
}

/** Clipboard read (F8) for the composer's paste button. */
export async function readClipboard(): Promise<string> {
  let clipboard: { getStringAsync: () => Promise<string> };
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    clipboard = require("expo-clipboard");
  } catch {
    throw new Error("Reading the clipboard is not available in this build.");
  }
  return clipboard.getStringAsync();
}

/**
 * The auth cookie header for the upload fetch, read through the app's own client. Kept in a
 * separate helper so this module does not import the auth singleton at module scope (which would
 * pull the Expo/native auth client into a plain test import); the screen passes the cookie in.
 */
export async function authCookie(): Promise<string> {
  try {
    const { authClient } = await import("./auth");
    return (await authClient.getCookie()) ?? "";
  } catch {
    return "";
  }
}
