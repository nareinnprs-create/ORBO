export type NotificationDestination =
  | {
      pathname: "/conversation" | "/approvals";
      params: { channelId: string; requestId?: string };
    }
  | { pathname: "/sign-in"; params: { requestId: string } };

export function notificationDestination(
  value: unknown,
): NotificationDestination | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("url" in value) ||
    typeof value.url !== "string"
  )
    return null;
  let url: URL;
  try {
    url = new URL(value.url);
  } catch {
    return null;
  }
  // D16: `orbo:` is canonical. Accept legacy `orbomobile:` for one release.
  if (
    (url.protocol !== "orbo:" && url.protocol !== "orbomobile:") ||
    url.username ||
    url.password ||
    url.hash ||
    url.port ||
    (url.pathname && url.pathname !== "/")
  )
    return null;
  const channelId = url.searchParams.get("channelId");
  const requestId = url.searchParams.get("requestId");
  if ((requestId?.length ?? 0) > 200) return null;
  // A Bot asking to be signed in to a website: the private sign-in form, not the conversation.
  if (url.hostname === "sign-in" || url.hostname === "sign-in-request") {
    return requestId ? { pathname: "/sign-in", params: { requestId } } : null;
  }
  if (url.hostname !== "conversation" && url.hostname !== "approvals")
    return null;
  if (!channelId || channelId.length > 200) return null;
  return {
    pathname: url.hostname === "conversation" ? "/conversation" : "/approvals",
    params: { channelId, ...(requestId ? { requestId } : {}) },
  };
}
