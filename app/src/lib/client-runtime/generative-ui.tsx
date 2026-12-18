/**
 * Wave 3 module 7 — client-runtime (generative UI).
 *
 * The sandboxed-UI renderer: a generated component's HTML, CSS and JS run in a sandboxed iframe
 * with no same-origin access, receiving its arguments on `window.__args`. This is the same
 * boundary the retired renderer used; ORBO's sandboxed components and the admin preview render
 * through it.
 */
import { useEffect, useMemo, useRef } from "react";

export type OpenGenerativeUIContent = {
  css?: string;
  cssComplete?: boolean;
  html?: string[];
  htmlComplete?: boolean;
  jsFunctions?: string;
  jsFunctionsComplete?: boolean;
  generating?: boolean;
};

/**
 * Build the sandboxed document for a generated component. The iframe is sandboxed without
 * `allow-same-origin`, so nothing inside can read the app's cookies, storage or DOM.
 */
export function generativeUiDocument(content: OpenGenerativeUIContent): string {
  const html = (content.html ?? []).join("");
  const css = content.css ?? "";
  const js = content.jsFunctions ?? "";
  return [
    "<!doctype html>",
    '<html><head><meta charset="utf-8"><style>',
    "html,body{margin:0;padding:0;background:transparent;font:14px system-ui,sans-serif;color:#0a0a0a}",
    css,
    "</style></head><body>",
    html,
    `<script>${js}</script>`,
    "</body></html>",
  ].join("");
}

export function OpenGenerativeUIActivityRenderer({
  activityType,
  content,
}: {
  activityType?: string;
  content: OpenGenerativeUIContent;
  message?: unknown;
  agent?: unknown;
}) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const document = useMemo(() => generativeUiDocument(content), [content]);
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    frame.srcdoc = document;
  }, [document]);
  return (
    <iframe
      data-activity-type={activityType ?? "open-generative-ui"}
      ref={frameRef}
      sandbox="allow-scripts"
      srcDoc={document}
      style={{
        border: "none",
        width: "100%",
        minHeight: 120,
        background: "transparent",
      }}
      title={typeof activityType === "string" ? activityType : "generated UI"}
    />
  );
}
