import { useEffect, useState } from "react";

/**
 * G41 - the desktop shell's two banner kinds, the siblings of the web app's `DegradedBanner` and
 * `AnnouncementBanner`.
 *
 * - `DegradedBanner` reads the local stack's `/health` (the same endpoint the web app reads) and
 *   says which dependency is not answering. It renders nothing while healthy or while the read
 *   fails, so it can never be the thing that makes the app look broken.
 * - `AnnouncementBanner` reads `/api/announcements`; a dismissal is remembered per announcement
 *   id in localStorage, so a new notice still shows.
 *
 * Both take an injectable `fetchHealth` / `fetchAnnouncements` so the desktop tests drive them
 * without a network or a Tauri runtime.
 */

export type DegradedDependency = { name: string; error?: string };

export type HealthReport = {
  ok: boolean;
  degraded: DegradedDependency[];
};

export type Announcement = {
  id: string;
  title: string;
  body: string | null;
};

const DEPENDENCY_NAMES: Record<string, string> = {
  database: "the database",
  intelligence: "the model runtime",
};

const DISMISSED_PREFIX = "orbo-desktop:announcement-dismissed:";

export async function readHealth(
  baseUrl: string,
): Promise<HealthReport | null> {
  try {
    const response = await fetch(`${baseUrl}/health`);
    const body = (await response.json().catch(() => null)) as {
      ok?: boolean;
      database?: { ok?: boolean; error?: string };
      intelligence?: { ok?: boolean; error?: string } | null;
    } | null;
    if (!body) return null;
    const degraded: DegradedDependency[] = [];
    if (body.database?.ok === false) {
      degraded.push({
        name: "database",
        ...(body.database.error ? { error: body.database.error } : {}),
      });
    }
    if (body.intelligence?.ok === false) {
      degraded.push({
        name: "intelligence",
        ...(body.intelligence.error ? { error: body.intelligence.error } : {}),
      });
    }
    return { ok: body.ok !== false && degraded.length === 0, degraded };
  } catch {
    return null;
  }
}

export async function readAnnouncements(
  baseUrl: string,
): Promise<Announcement[]> {
  try {
    const response = await fetch(`${baseUrl}/api/announcements`, {
      credentials: "include",
    });
    if (!response.ok) return [];
    const body = (await response.json().catch(() => null)) as {
      announcements?: Announcement[];
    } | null;
    return Array.isArray(body?.announcements) ? body.announcements : [];
  } catch {
    return [];
  }
}

function isDismissed(id: string): boolean {
  try {
    return window.localStorage.getItem(`${DISMISSED_PREFIX}${id}`) === "1";
  } catch {
    return false;
  }
}

function dismiss(id: string) {
  try {
    window.localStorage.setItem(`${DISMISSED_PREFIX}${id}`, "1");
  } catch {
    // Storage can be disabled; the dismissal just does not persist.
  }
}

export function DegradedBanner({
  baseUrl,
  load = readHealth,
  pollMs = 60_000,
}: {
  baseUrl: string;
  load?: (baseUrl: string) => Promise<HealthReport | null>;
  pollMs?: number;
}) {
  const [report, setReport] = useState<HealthReport | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const run = () => {
      void load(baseUrl).then((next) => {
        if (!cancelled) setReport(next);
      });
    };
    run();
    const timer = window.setInterval(run, pollMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [baseUrl, load, pollMs]);

  if (dismissed || !report || report.ok || report.degraded.length === 0) {
    return null;
  }
  const names = report.degraded
    .map((dependency) => DEPENDENCY_NAMES[dependency.name] ?? dependency.name)
    .join(" and ");
  const errors = report.degraded
    .map((dependency) => dependency.error)
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className="desktop-banner desktop-banner-warning"
      data-testid="desktop-degraded-banner"
      role="alert"
    >
      <p>
        {names.charAt(0).toUpperCase() + names.slice(1)}{" "}
        {report.degraded.length === 1 ? "is" : "are"} not answering, so parts of
        ORBO may not work right now.{errors ? ` (${errors})` : ""}
      </p>
      <button
        aria-label="Dismiss the degraded-service notice"
        onClick={() => setDismissed(true)}
        type="button"
      >
        Dismiss
      </button>
    </div>
  );
}

/** G41: the update state the shell reports on `update:state`. Mirrors `update.rs`'s `UpdateState`. */
export type UpdateState = {
  phase:
    | "disabled"
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "ready"
    | "installing"
    | "failed";
  version: string | null;
  error: string | null;
};

/**
 * The idle-update notice. Shown only while an update is available, downloading, ready or failed;
 * silent when the checker is disabled or up to date. The state is injected (the shell's
 * `update:state` event in the real window) so tests drive no Tauri runtime.
 */
export function UpdateBanner({
  state,
  onCheck,
}: {
  state: UpdateState;
  onCheck?: () => void;
}) {
  if (
    state.phase === "disabled" ||
    state.phase === "idle" ||
    state.phase === "checking"
  ) {
    return null;
  }
  if (state.phase === "failed") {
    return (
      <div
        className="desktop-banner desktop-banner-warning"
        data-testid="desktop-update-banner"
        role="alert"
      >
        <p>
          ORBO could not check for updates
          {state.error ? ` (${state.error})` : ""}.
        </p>
        {onCheck ? (
          <button onClick={onCheck} type="button">
            Try again
          </button>
        ) : null}
      </div>
    );
  }
  const version = state.version ? ` ${state.version}` : "";
  const message =
    state.phase === "available"
      ? `ORBO${version} is available. It will install when you are idle.`
      : state.phase === "downloading"
        ? `Downloading ORBO${version}…`
        : state.phase === "installing"
          ? `Installing ORBO${version}…`
          : `ORBO${version} is ready to install when you are idle.`;
  return (
    <div
      className="desktop-banner desktop-banner-info"
      data-testid="desktop-update-banner"
      role="status"
    >
      <p>{message}</p>
    </div>
  );
}

export function AnnouncementBanner({
  baseUrl,
  load = readAnnouncements,
}: {
  baseUrl: string;
  load?: (baseUrl: string) => Promise<Announcement[]>;
}) {
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    void load(baseUrl).then((next) => {
      if (!cancelled) setAnnouncements(next);
    });
    return () => {
      cancelled = true;
    };
  }, [baseUrl, load]);

  const active = announcements.filter(
    (announcement) =>
      !hidden.has(announcement.id) && !isDismissed(announcement.id),
  );
  if (active.length === 0) return null;

  return (
    <div
      className="desktop-banner desktop-banner-info"
      data-testid="desktop-announcement-banner"
      role="status"
    >
      {active.map((announcement) => (
        <div key={announcement.id}>
          <strong>{announcement.title}</strong>
          {announcement.body ? <span> {announcement.body}</span> : null}
          <button
            aria-label={`Dismiss the announcement: ${announcement.title}`}
            onClick={() => {
              dismiss(announcement.id);
              setHidden((current) => new Set(current).add(announcement.id));
            }}
            type="button"
          >
            Dismiss
          </button>
        </div>
      ))}
    </div>
  );
}
