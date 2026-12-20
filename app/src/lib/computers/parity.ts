import { queryOptions } from "@tanstack/react-query";
import { client, tryClient } from "@/lib/client";

/**
 * G9-G11: per-Bot computer parity controls, as the admin surface edits them.
 *
 * `tunnel` is the egress tunnel toggle (G9); `forever` is the persistent Chromium partition
 * ("forever box", G9); `localUse` is the opt-in gate for driving the user's own desktop (G11).
 */
export type ComputerParity = {
  tunnel: boolean;
  forever: boolean;
  localUse: boolean;
};

export const parityKeys = {
  all: ["computers", "parity"] as const,
  for: (botId: string) => ["computers", "parity", botId] as const,
};

export function computerParityQueryOptions(botId: string) {
  return queryOptions({
    queryKey: parityKeys.for(botId),
    queryFn: async (): Promise<ComputerParity> => {
      const response = await tryClient(
        `/api/computers/${encodeURIComponent(botId)}/parity`,
      );
      if (!response.ok)
        return { tunnel: true, forever: false, localUse: false };
      return (
        ((await response
          .json()
          .catch(() => null)) as ComputerParity | null) ?? {
          tunnel: true,
          forever: false,
          localUse: false,
        }
      );
    },
  });
}

export async function saveComputerParity(
  botId: string,
  patch: Partial<ComputerParity>,
): Promise<ComputerParity> {
  const response = await client(
    `/api/computers/${encodeURIComponent(botId)}/parity`,
    {
      method: "PUT",
      body: patch,
      fallback: "The computer controls could not be saved.",
    },
  );
  return response.json() as Promise<ComputerParity>;
}

/** G10: the hosted browser session for the live view surface. */
export type RemoteBrowserSession = {
  botId: string;
  live: boolean;
  running: boolean;
  viewport: { width: number; height: number };
  startedAt: string | null;
  transport: "screencast";
};

export async function readRemoteSession(
  botId: string,
): Promise<RemoteBrowserSession | null> {
  const response = await tryClient(
    `/api/computers/${encodeURIComponent(botId)}/remote-session`,
  );
  if (!response.ok) return null;
  return (await response
    .json()
    .catch(() => null)) as RemoteBrowserSession | null;
}

/** G10: a drawn region on the live frame, in viewport pixels. */
export type VisualEditRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export async function submitVisualEdit(
  botId: string,
  intent:
    | { kind: "click"; region: VisualEditRegion }
    | { kind: "type"; region: VisualEditRegion; text: string },
): Promise<unknown> {
  return client(`/api/computers/${encodeURIComponent(botId)}/visual-edit`, {
    method: "POST",
    body: intent,
    fallback: "The edit could not be applied to the page.",
  }).then((response) => response.json());
}

export async function setLocalComputerUse(
  enabled: boolean,
): Promise<LocalUseState> {
  // The route answers the state itself (no envelope key).
  const response = await client("/api/local-computer", {
    method: "PUT",
    body: { enabled },
    fallback: "Local computer use could not be saved.",
  });
  return response.json();
}

/** G11: the per-user local computer-use opt-in. */
export type LocalUseState = {
  enabled: boolean;
  enabledAt: string | null;
};

export const localUseKeys = {
  all: ["computers", "local-use"] as const,
};

export function localComputerUseQueryOptions() {
  return queryOptions({
    queryKey: localUseKeys.all,
    queryFn: async (): Promise<LocalUseState> => {
      const response = await tryClient("/api/local-computer");
      if (!response.ok) return { enabled: false, enabledAt: null };
      return (
        ((await response.json().catch(() => null)) as LocalUseState | null) ?? {
          enabled: false,
          enabledAt: null,
        }
      );
    },
  });
}

/** G13: a site login as the list shows it. Never carries the password. */
export type SiteLogin = {
  id: string;
  origin: string;
  username: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
};

export const siteLoginKeys = {
  all: ["site-logins"] as const,
};

export function siteLoginsQueryOptions() {
  return queryOptions({
    queryKey: siteLoginKeys.all,
    queryFn: async (): Promise<{ logins: SiteLogin[] }> => {
      const response = await client("/api/site-logins", {
        fallback: "Your site logins could not be loaded.",
      });
      return response.json();
    },
  });
}

/** The password goes in the request body and nowhere else: not state, not the cache, not a log. */
export async function addSiteLogin(input: {
  origin: string;
  username: string;
  password: string;
}): Promise<{ login: SiteLogin }> {
  return client("/api/site-logins", {
    method: "POST",
    body: input,
    fallback: "The site login could not be saved.",
  }).then((response) => response.json());
}

export async function deleteSiteLogin(id: string): Promise<void> {
  await client(`/api/site-logins/${encodeURIComponent(id)}`, {
    method: "DELETE",
    fallback: "The site login could not be deleted.",
  });
}
