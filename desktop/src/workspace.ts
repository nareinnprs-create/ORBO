/**
 * G16: the desktop's side of session awareness. The shell reports the app and window the person is
 * in to the server's context endpoint so a Bot's next turn knows what they are doing.
 *
 * This is the webview-side client: it reports what the browser can see (platform, open-tab
 * visibility) and whatever the native shell hands it through `readActive`. The foreground window
 * title needs a native command in the Tauri shell (`read_workspace_active`), which is not wired in
 * this change; without it the report carries the platform and the observation flag only.
 *
 * The report is sent as the signed-in person; the server keeps one row per person and runs read the
 * latest. A missing token or a refused report is never an error.
 */
export type WorkspaceReport = {
  platform: "macos" | "windows" | "linux" | "other";
  active?: { app: string; title?: string };
  apps?: string[];
  observation?: boolean;
};

export type WorkspaceDeps = {
  /** The server base URL, e.g. http://127.0.0.1:3000. */
  baseUrl: string;
  /** The person's bearer token, if the desktop holds one. */
  token: string | null;
  fetchImpl?: typeof fetch;
  /** Injectable for tests: returns the active window, or null when it cannot be read. */
  readActive?: () => Promise<{ app: string; title?: string } | null>;
  /** Injectable for tests: the platform name. */
  platform?: WorkspaceReport["platform"];
};

export function currentPlatform(): WorkspaceReport["platform"] {
  const name = typeof navigator !== "undefined" ? navigator.platform : "";
  if (/mac/i.test(name)) return "macos";
  if (/win/i.test(name)) return "windows";
  if (/linux/i.test(name)) return "linux";
  return "other";
}

/** Build the report from the platform and the active window. */
export async function buildWorkspaceReport(
  deps: Pick<WorkspaceDeps, "readActive" | "platform"> = {},
): Promise<WorkspaceReport> {
  const platform = deps.platform ?? currentPlatform();
  const active = await (deps.readActive
    ? deps.readActive().catch(() => null)
    : Promise.resolve(null));
  return {
    platform,
    observation: true,
    ...(active ? { active } : {}),
  };
}

/** PUT the report to the server's context endpoint. Returns true when the server accepted it. */
export async function reportWorkspace(
  deps: WorkspaceDeps,
  report?: WorkspaceReport,
): Promise<boolean> {
  if (!deps.token) return false;
  const body = report ?? (await buildWorkspaceReport(deps));
  const call = deps.fetchImpl ?? fetch;
  try {
    const response = await call(
      `${deps.baseUrl.replace(/\/$/, "")}/api/memory/workspace`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${deps.token}`,
        },
        body: JSON.stringify(body),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

/** Report now and every `intervalMs` while the window is open. Returns a stop function. */
export function startWorkspaceReporting(
  deps: WorkspaceDeps,
  intervalMs = 60_000,
): () => void {
  void reportWorkspace(deps);
  const timer = setInterval(() => void reportWorkspace(deps), intervalMs);
  return () => clearInterval(timer);
}
