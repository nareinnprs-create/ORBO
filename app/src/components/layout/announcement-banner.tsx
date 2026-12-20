import { IconInfoCircle, IconX } from "@tabler/icons-react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { tryClient } from "@/lib/client";

/**
 * G41 - in-app announcements: operator-authored notices at the top of the signed-in app.
 *
 * The sibling of `DegradedBanner`, but for news rather than breakage: an admin publishes a notice
 * (`POST /api/announcements`), and every signed-in caller sees the active ones here. A dismissal
 * is a browser preference keyed by announcement id (`orbo:announcement-dismissed:<id>`), so the
 * same notice stays dismissed across reloads and a new notice still shows.
 *
 * Empty list or a failed read draws nothing: the banner must never be the thing that makes the
 * app look broken.
 */

export type Announcement = {
  id: string;
  title: string;
  body: string | null;
  expiresAt: string | null;
  createdAt: string;
};

export const announcementKeys = {
  all: ["announcements"] as const,
  list: () => [...announcementKeys.all, "list"] as const,
};

const DISMISSED_PREFIX = "orbo:announcement-dismissed:";

export function announcementQueryOptions() {
  return queryOptions({
    queryKey: announcementKeys.list(),
    staleTime: 60_000,
    refetchInterval: 60_000,
    queryFn: async (): Promise<Announcement[]> => {
      const response = await tryClient("/api/announcements");
      if (!response.ok) return [];
      const body = (await response.json().catch(() => null)) as {
        announcements?: Announcement[];
      } | null;
      return Array.isArray(body?.announcements) ? body.announcements : [];
    },
  });
}

function dismissed(id: string): boolean {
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

export function AnnouncementBanner() {
  const { data } = useQuery(announcementQueryOptions());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const active = (data ?? []).filter(
    (announcement) =>
      !hidden.has(announcement.id) && !dismissed(announcement.id),
  );
  if (active.length === 0) return null;

  return (
    <div
      className="fixed inset-x-0 top-0 z-40 flex flex-col items-center gap-1 bg-diya-deep-teal/95 px-3 py-2 text-diya-ivory backdrop-blur-sm"
      data-testid="announcement-banner"
      role="status"
    >
      {active.map((announcement) => (
        <div
          className="flex w-full max-w-2xl items-center gap-2"
          key={announcement.id}
        >
          <IconInfoCircle aria-hidden="true" className="size-4 shrink-0" />
          <p className="flex-1 text-pretty text-xs">
            <span className="font-medium">{announcement.title}</span>
            {announcement.body ? (
              <span className="ml-2 opacity-90">{announcement.body}</span>
            ) : null}
          </p>
          <button
            aria-label={`Dismiss the announcement: ${announcement.title}`}
            className="rounded p-1 transition-colors hover:bg-diya-ivory/15"
            onClick={() => {
              dismiss(announcement.id);
              setHidden((current) => new Set(current).add(announcement.id));
            }}
            type="button"
          >
            <IconX aria-hidden="true" className="size-4" />
          </button>
        </div>
      ))}
    </div>
  );
}
