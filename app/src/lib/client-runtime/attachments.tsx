/**
 * Wave 3 module 7 — client-runtime (attachments).
 *
 * The composer's attachment state machine, moved in-repo: validation (accept filter, max size),
 * upload via the caller's `onUpload`, modality classification, drag/drop/paste handlers, and the
 * `consumeAttachments`/`removeAttachment` pair the composer and its queue rely on. Same contract
 * as the retired hook: every returned callback is referentially stable across renders.
 */
import {
  type ChangeEvent,
  type DragEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { newId } from "@/lib/new-id";

export type AttachmentModality = "image" | "audio" | "video" | "document";

export type AttachmentSource =
  | {
      type: "data";
      value: string;
      mimeType: string;
      metadata?: Record<string, unknown>;
    }
  | {
      type: "url";
      value: string;
      mimeType?: string;
      metadata?: Record<string, unknown>;
    };

export type Attachment = {
  id: string;
  type: AttachmentModality;
  source: AttachmentSource;
  filename?: string;
  size?: number;
  status: "uploading" | "ready";
  thumbnail?: string;
  metadata?: Record<string, unknown>;
};

export type AttachmentUploadError = {
  reason: "file-too-large" | "invalid-type" | "upload-failed";
  file: File;
  message: string;
};

export type AttachmentsConfig = {
  enabled: boolean;
  accept?: string;
  maxSize?: number;
  maxConcurrentUploads?: number;
  onUpload?: (file: File) => AttachmentSource | Promise<AttachmentSource>;
  onUploadFailed?: (error: AttachmentUploadError) => void;
};

export type UseAttachmentsReturn = {
  attachments: Attachment[];
  enabled: boolean;
  dragOver: boolean;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  containerRef: React.RefObject<HTMLDivElement | null>;
  processFiles: (files: File[]) => Promise<void>;
  handleFileUpload: (e: ChangeEvent<HTMLInputElement>) => Promise<void>;
  handleDragOver: (e: DragEvent) => void;
  handleDragLeave: (e: DragEvent) => void;
  handleDrop: (e: DragEvent) => Promise<void>;
  removeAttachment: (id: string) => void;
  consumeAttachments: () => Attachment[];
};

const DEFAULT_MAX_SIZE = 20 * 1024 * 1024;

export function getModalityFromMimeType(mimeType: string): AttachmentModality {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("audio/")) return "audio";
  if (mimeType.startsWith("video/")) return "video";
  return "document";
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function matchesAcceptFilter(file: File, accept: string): boolean {
  if (!accept || accept === "*/*") return true;
  return accept
    .split(",")
    .map((filter) => filter.trim())
    .some((filter) => {
      if (filter.startsWith(".")) {
        return (file.name ?? "").toLowerCase().endsWith(filter.toLowerCase());
      }
      if (filter.endsWith("/*")) {
        return file.type.startsWith(`${filter.slice(0, -2)}/`);
      }
      return file.type === filter;
    });
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (event) => {
      const base64 = (event.target?.result as string | undefined)?.split(
        ",",
      )[1];
      if (base64) resolve(base64);
      else reject(new Error("Failed to read file as base64"));
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function resolveConcurrency(configured: number | undefined): number {
  if (typeof configured !== "number" || Number.isNaN(configured)) return 1;
  return Math.max(1, Math.floor(configured));
}

/**
 * File attachments for the composer: state, uploads, drag-and-drop, paste, and lifecycle. The
 * composer's `onUpload` returns the uploaded source (a URL to the stored row) or raw bytes.
 */
export function useAttachments({
  config,
}: {
  config?: AttachmentsConfig;
}): UseAttachmentsReturn {
  const enabled = config?.enabled ?? false;
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const configRef = useRef(config);
  configRef.current = config;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const queueRef = useRef<
    {
      file: File;
      placeholder: Attachment;
      cfg: AttachmentsConfig;
      settle: () => void;
    }[]
  >([]);
  const workersRef = useRef(0);

  const uploadFile = useCallback(
    async (file: File, placeholder: Attachment, cfg: AttachmentsConfig) => {
      try {
        const source: AttachmentSource = cfg.onUpload
          ? await cfg.onUpload(file)
          : {
              type: "data",
              value: await readFileAsBase64(file),
              mimeType: file.type,
            };
        setAttachments((previous) =>
          previous.map((attachment) =>
            attachment.id === placeholder.id
              ? {
                  ...attachment,
                  source,
                  status: "ready",
                  metadata: source.metadata,
                }
              : attachment,
          ),
        );
      } catch (error) {
        setAttachments((previous) =>
          previous.filter((attachment) => attachment.id !== placeholder.id),
        );
        cfg.onUploadFailed?.({
          reason: "upload-failed",
          file,
          message:
            error instanceof Error
              ? error.message
              : `Failed to upload "${file.name}"`,
        });
      }
    },
    [],
  );

  const drainQueue = useCallback(async () => {
    workersRef.current += 1;
    try {
      for (;;) {
        const item = queueRef.current.shift();
        if (!item) return;
        try {
          await uploadFile(item.file, item.placeholder, item.cfg);
        } finally {
          item.settle();
        }
      }
    } finally {
      workersRef.current -= 1;
    }
  }, [uploadFile]);

  const processFiles = useCallback(
    async (files: File[]) => {
      const cfg = configRef.current;
      const accept = cfg?.accept ?? "*/*";
      const maxSize = cfg?.maxSize ?? DEFAULT_MAX_SIZE;
      const queued: { file: File; placeholder: Attachment }[] = [];
      for (const file of files) {
        if (!matchesAcceptFilter(file, accept)) {
          cfg?.onUploadFailed?.({
            reason: "invalid-type",
            file,
            message: `File "${file.name}" is not accepted. Supported types: ${accept}`,
          });
          continue;
        }
        if (file.size > maxSize) {
          cfg?.onUploadFailed?.({
            reason: "file-too-large",
            file,
            message: `File "${file.name}" exceeds the maximum size of ${formatFileSize(maxSize)}`,
          });
          continue;
        }
        queued.push({
          file,
          placeholder: {
            id: newId(),
            type: getModalityFromMimeType(file.type),
            source: { type: "data", value: "", mimeType: file.type },
            filename: file.name,
            size: file.size,
            status: "uploading",
          },
        });
      }
      if (queued.length === 0) return;
      setAttachments((previous) => [
        ...previous,
        ...queued.map((entry) => entry.placeholder),
      ]);
      const settled = queued.map(
        ({ file, placeholder }) =>
          new Promise<void>((resolve) => {
            queueRef.current.push({
              file,
              placeholder,
              cfg: cfg as AttachmentsConfig,
              settle: resolve,
            });
          }),
      );
      const limit = resolveConcurrency(cfg?.maxConcurrentUploads);
      const spawn = Math.min(
        queueRef.current.length,
        Math.max(0, limit - workersRef.current),
      );
      for (let i = 0; i < spawn; i += 1) void drainQueue();
      await Promise.all(settled);
    },
    [drainQueue],
  );

  const handleFileUpload = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      if (!event.target.files?.length) return;
      await processFiles(Array.from(event.target.files));
    },
    [processFiles],
  );

  const handleDragOver = useCallback((event: DragEvent) => {
    if (!configRef.current?.enabled) return;
    event.preventDefault();
    event.stopPropagation();
    setDragOver(true);
  }, []);

  const handleDragLeave = useCallback((event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
  }, []);

  const handleDrop = useCallback(
    async (event: DragEvent) => {
      event.preventDefault();
      event.stopPropagation();
      setDragOver(false);
      if (!configRef.current?.enabled) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length > 0) await processFiles(files);
    },
    [processFiles],
  );

  useEffect(() => {
    if (!enabled) return;
    const handlePaste = async (event: ClipboardEvent) => {
      const target = event.target as Node | null;
      if (!target || !containerRef.current?.contains(target)) return;
      const accept = configRef.current?.accept ?? "*/*";
      const files = Array.from(event.clipboardData?.items ?? [])
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter(
          (file): file is File =>
            file !== null && matchesAcceptFilter(file, accept),
        );
      if (files.length === 0) return;
      event.preventDefault();
      await processFiles(files);
    };
    document.addEventListener("paste", handlePaste);
    return () => document.removeEventListener("paste", handlePaste);
  }, [enabled, processFiles]);

  return {
    attachments,
    enabled,
    dragOver,
    fileInputRef,
    containerRef,
    processFiles,
    handleFileUpload,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    removeAttachment: useCallback((id: string) => {
      setAttachments((previous) =>
        previous.filter((attachment) => attachment.id !== id),
      );
    }, []),
    consumeAttachments: useCallback(() => {
      const ready = attachmentsRef.current.filter(
        (attachment) => attachment.status === "ready",
      );
      if (ready.length === 0) return ready;
      setAttachments((previous) =>
        previous.filter((attachment) => attachment.status !== "ready"),
      );
      if (fileInputRef.current) fileInputRef.current.value = "";
      return ready;
    }, []),
  };
}
