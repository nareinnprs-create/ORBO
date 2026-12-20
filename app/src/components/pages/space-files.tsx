import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { ErrorState, LoadingState } from "@/components/ui/states";
import { Textarea } from "@/components/ui/textarea";
import {
  fillPdfMutationOptions,
  uploadPdfMutationOptions,
} from "@/lib/pages/mutations";
import {
  type ArtifactRecord,
  filesQueryOptions,
  type PdfReceipt,
  pdfContentUrl,
} from "@/lib/pages/queries";
import { queryClient } from "@/query-client";

/**
 * PDF pipeline in a space (G19): upload (or an email attachment adopted by the
 * server) → extract form values → fill → filled copy → receipt → reviewed reply.
 *
 * The viewer is the browser's own PDF viewer in an iframe with page/zoom fragments,
 * so page navigation, zoom and print/annotation are the browser's; sharing copies a
 * link that downloads the filled copy and opens a reply draft in the person's own
 * mail app (`mailto:`) — ORBO never sends the email on the person's behalf from this
 * screen.
 */
export function SpaceFiles({ spaceId }: { spaceId: string }) {
  const files = useQuery(filesQueryOptions(spaceId));
  const upload = useMutation(uploadPdfMutationOptions(queryClient));
  const [selected, setSelected] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<PdfReceipt | null>(null);

  async function onPick(file: File | undefined) {
    if (!file) return;
    const saved = await upload.mutateAsync({ spaceId, file });
    setSelected(saved.id);
    setReceipt(null);
  }

  return (
    <section aria-label="PDF documents" className="mt-8">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-bold text-lg">PDF documents</h2>
        <Input
          aria-label="Upload a PDF"
          type="file"
          accept="application/pdf,.pdf"
          className="h-8 max-w-64 text-xs"
          disabled={upload.isPending}
          onChange={(event) => void onPick(event.target.files?.[0])}
        />
      </div>
      <p className="mt-1 text-muted-foreground text-xs">
        PDFs emailed to you can be adopted into this space too: upload them here
        or attach them in a conversation with this space selected. The form
        values, filled copy and receipt stay in this space; nothing is emailed
        from here.
      </p>
      {upload.isError ? (
        <ErrorState className="mt-2">
          {upload.error instanceof Error
            ? upload.error.message
            : "Could not upload that PDF."}
        </ErrorState>
      ) : null}
      {files.isPending ? (
        <LoadingState className="mt-4" label="Loading documents…" />
      ) : files.isError ? (
        <ErrorState className="mt-4">
          {files.error instanceof Error
            ? files.error.message
            : "Could not load documents."}
        </ErrorState>
      ) : files.data.length === 0 ? (
        <p className="mt-3 text-muted-foreground text-sm">
          No PDFs in this space yet. Upload a form to fill it.
        </p>
      ) : (
        <div className="mt-3 overflow-hidden rounded-lg border border-border bg-card dark:border-transparent">
          {files.data.map((file, index) => (
            <div key={file.id}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemContent>
                  <ItemTitle>
                    <button
                      type="button"
                      className="text-left hover:underline"
                      onClick={() => {
                        setSelected(file.id);
                        setReceipt(null);
                      }}
                    >
                      {file.name}
                    </button>
                    {file.parentId ? (
                      <span className="ml-2 rounded-full border border-border px-2 py-0.5 text-xs">
                        filled copy
                      </span>
                    ) : null}
                    {file.sourceAttachmentId ? (
                      <span className="ml-2 rounded-full border border-border px-2 py-0.5 text-xs">
                        from email
                      </span>
                    ) : null}
                  </ItemTitle>
                  <ItemDescription>
                    {file.pageCount} page{file.pageCount === 1 ? "" : "s"} ·{" "}
                    {file.source}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button
                    size="xs"
                    variant="ghost"
                    render={(props) => (
                      <a
                        {...props}
                        href={pdfContentUrl(spaceId, file.id, true)}
                        download={file.name}
                      >
                        Download
                      </a>
                    )}
                  />
                </ItemActions>
              </Item>
            </div>
          ))}
        </div>
      )}
      {selected ? (
        <PdfViewer
          key={selected}
          spaceId={spaceId}
          file={files.data?.find((entry) => entry.id === selected)}
          receipt={receipt}
          onFilled={(next) => setReceipt(next)}
        />
      ) : null}
    </section>
  );
}

function PdfViewer({
  spaceId,
  file,
  receipt,
  onFilled,
}: {
  spaceId: string;
  file: ArtifactRecord | undefined;
  receipt: PdfReceipt | null;
  onFilled: (receipt: PdfReceipt | null) => void;
}) {
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(100);
  const fill = useMutation(fillPdfMutationOptions(queryClient));
  const [values, setValues] = useState<Record<string, string | boolean>>(() => {
    const initial: Record<string, string | boolean> = {};
    for (const field of file?.fields ?? []) {
      if (field.type === "checkbox")
        initial[field.name] = field.value === "true";
      else if (field.type === "text") initial[field.name] = field.value;
    }
    return initial;
  });
  const [copied, setCopied] = useState(false);
  const [replySubject, setReplySubject] = useState(() =>
    file ? `Re: ${file.name.replace(/\.pdf$/i, "")}` : "Re: document",
  );
  const [replyBody, setReplyBody] = useState("");

  const absoluteContentUrl = useMemo(() => {
    if (!file || typeof window === "undefined") return "";
    return new URL(
      pdfContentUrl(spaceId, file.id, true),
      window.location.origin,
    ).toString();
  }, [file, spaceId]);

  if (!file) return null;
  const fillable = file.fields.filter(
    (field) => field.type === "text" || field.type === "checkbox",
  );
  const url = `${pdfContentUrl(spaceId, file.id)}#page=${page}&zoom=${zoom}`;
  const fileName = file.name;

  async function share() {
    const link = absoluteContentUrl;
    try {
      if (navigator.share) {
        await navigator.share({ title: fileName, url: link });
        return;
      }
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2_000);
    } catch {
      // Sharing was dismissed or clipboard denied; the link is still in the Download anchor.
    }
  }

  const replyHref = `mailto:?subject=${encodeURIComponent(replySubject)}&body=${encodeURIComponent(`${replyBody}\n\n${absoluteContentUrl}`)}`;

  return (
    <div className="mt-6 rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-sm">{file.name}</span>
        <Button
          size="xs"
          variant="outline"
          disabled={page <= 1}
          onClick={() => setPage((current) => Math.max(1, current - 1))}
        >
          Previous
        </Button>
        <span className="text-muted-foreground text-xs">
          {page} / {file.pageCount}
        </span>
        <Button
          size="xs"
          variant="outline"
          disabled={page >= file.pageCount}
          onClick={() =>
            setPage((current) => Math.min(file.pageCount, current + 1))
          }
        >
          Next
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={zoom <= 50}
          onClick={() => setZoom((current) => Math.max(50, current - 25))}
        >
          Zoom out
        </Button>
        <span className="text-muted-foreground text-xs">{zoom}%</span>
        <Button
          size="xs"
          variant="ghost"
          disabled={zoom >= 200}
          onClick={() => setZoom((current) => Math.min(200, current + 25))}
        >
          Zoom in
        </Button>
        <Button size="xs" variant="ghost" onClick={() => void share()}>
          {copied ? "Link copied" : "Share link"}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          render={(props) => (
            <a
              {...props}
              href={pdfContentUrl(spaceId, file.id, true)}
              download={file.name}
            >
              Download
            </a>
          )}
        />
      </div>

      <iframe
        title={`${file.name} page ${page}`}
        className="mt-3 h-[70vh] w-full rounded-md border border-border"
        src={url}
      />

      {fillable.length > 0 ? (
        <form
          className="mt-4 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void fill
              .mutateAsync({
                spaceId,
                fileId: file.id,
                fields: values,
                // Same source + same values retries into one filled copy; changed values make a new one.
                operationKey: file.id,
              })
              .then((result) => onFilled(result.receipt));
          }}
        >
          <h3 className="font-medium text-sm">Form values</h3>
          {fillable.map((field) =>
            field.type === "checkbox" ? (
              <div key={field.name} className="flex items-center gap-2 text-sm">
                <Checkbox
                  aria-label={field.name}
                  checked={values[field.name] === true}
                  onCheckedChange={(checked) =>
                    setValues((current) => ({
                      ...current,
                      [field.name]: checked === true,
                    }))
                  }
                />
                {field.name}
              </div>
            ) : (
              <div key={field.name} className="flex flex-col gap-1 text-sm">
                <span>{field.name}</span>
                <Input
                  aria-label={field.name}
                  value={
                    typeof values[field.name] === "string"
                      ? (values[field.name] as string)
                      : ""
                  }
                  onChange={(event) =>
                    setValues((current) => ({
                      ...current,
                      [field.name]: event.target.value,
                    }))
                  }
                />
              </div>
            ),
          )}
          {fill.isError ? (
            <ErrorState>
              {fill.error instanceof Error
                ? fill.error.message
                : "Could not fill this PDF."}
            </ErrorState>
          ) : null}
          {fill.data ? (
            <p
              className="text-emerald-600 text-sm dark:text-emerald-500"
              role="status"
            >
              Saved filled copy “{fill.data.file.name}” (
              {fill.data.receipt.filledFields.length} fields filled).
            </p>
          ) : null}
          <div>
            <Button type="submit" size="sm" disabled={fill.isPending}>
              {fill.isPending ? "Filling…" : "Save filled copy"}
            </Button>
          </div>
        </form>
      ) : null}

      {receipt ? (
        <section
          aria-label="Filled copy receipt"
          className="mt-4 rounded-md border border-border bg-muted/30 p-3 text-sm"
        >
          <h3 className="font-medium">Receipt</h3>
          <p className="text-muted-foreground text-xs">
            {receipt.name} · {receipt.pageCount} page
            {receipt.pageCount === 1 ? "" : "s"} · {receipt.source}
          </p>
          <p className="mt-1 text-xs">
            Filled fields:{" "}
            {receipt.filledFields.length > 0
              ? receipt.filledFields.join(", ")
              : "none"}
          </p>
          <div className="mt-3 flex flex-col gap-2">
            <h4 className="font-medium text-sm">Reviewed reply</h4>
            <Input
              aria-label="Reply subject"
              value={replySubject}
              onChange={(event) => setReplySubject(event.target.value)}
            />
            <Textarea
              aria-label="Reply message"
              className="min-h-20"
              value={replyBody}
              onChange={(event) => setReplyBody(event.target.value)}
              placeholder="Write the message that goes with the filled copy…"
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                render={(props) => (
                  <a {...props} href={replyHref}>
                    Open reply draft
                  </a>
                )}
              />
              <Button
                size="sm"
                variant="ghost"
                render={(props) => (
                  <a
                    {...props}
                    href={pdfContentUrl(spaceId, receipt.artifactId, true)}
                    download={receipt.name}
                  >
                    Download filled copy
                  </a>
                )}
              />
            </div>
            <p className="text-muted-foreground text-xs">
              The reply draft opens in your own mail app with the filled copy’s
              link; ORBO does not send the email from here.
            </p>
          </div>
        </section>
      ) : null}
    </div>
  );
}
