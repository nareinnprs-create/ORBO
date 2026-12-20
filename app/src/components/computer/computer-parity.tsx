import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Switch } from "@/components/ui/switch";
import {
  type ComputerParity,
  computerParityQueryOptions,
  localComputerUseQueryOptions,
  parityKeys,
  readRemoteSession,
  saveComputerParity,
  setLocalComputerUse,
  submitVisualEdit,
  type VisualEditRegion,
} from "@/lib/computers/parity";
import { readScreenshot } from "@/lib/computers/screen";
import { LiveScreen } from "./live-screen";

/**
 * G9-G11 controls for one Bot's computer, on the Admin Computers page:
 * - egress tunnel toggle (G9), forever box (G9 persistent Chromium partition),
 * - hosted/remote browser live view with a visual editor (G10),
 * - local computer use opt-in for the user's own desktop (G11).
 */
export function ComputerParitySection({ botId }: { botId: string }) {
  const queryClient = useQueryClient();
  const parity = useQuery(computerParityQueryOptions(botId));
  const localUse = useQuery(localComputerUseQueryOptions());
  const save = useMutation({
    mutationFn: (patch: Partial<ComputerParity>) =>
      saveComputerParity(botId, patch),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.for(botId) }),
  });
  const local = useMutation({
    mutationFn: (enabled: boolean) => setLocalComputerUse(enabled),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["computers", "local-use"] }),
  });
  const current = parity.data ?? {
    tunnel: true,
    forever: false,
    localUse: false,
  };

  return (
    <div className="mt-2 flex flex-col gap-2">
      <Item size="sm">
        <ItemContent>
          <ItemTitle>Egress tunnel</ItemTitle>
          <ItemDescription>
            When off, the computer's outbound tunnel is closed and nothing
            leaves.
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <Switch
            aria-label="Egress tunnel"
            checked={current.tunnel}
            disabled={save.isPending}
            onCheckedChange={(tunnel) => save.mutate({ tunnel })}
          />
        </ItemActions>
      </Item>
      <Item size="sm">
        <ItemContent>
          <ItemTitle>Forever box</ItemTitle>
          <ItemDescription>
            Keeps this Bot's Chromium profile resident with a persistent
            partition, never evicted for being idle.
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <Switch
            aria-label="Forever box"
            checked={current.forever}
            disabled={save.isPending}
            onCheckedChange={(forever) => save.mutate({ forever })}
          />
        </ItemActions>
      </Item>
      <Item size="sm">
        <ItemContent>
          <ItemTitle>Local computer use</ItemTitle>
          <ItemDescription>
            Opt in to let a Bot drive this desktop through the ORBO sidecar. Off
            by default.
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <Switch
            aria-label="Local computer use"
            checked={localUse.data?.enabled ?? false}
            disabled={local.isPending}
            onCheckedChange={(enabled) => local.mutate(enabled)}
          />
        </ItemActions>
      </Item>
      {save.error ? (
        <p className="text-destructive text-sm" role="alert">
          {save.error.message}
        </p>
      ) : null}
      {local.error ? (
        <p className="text-destructive text-sm" role="alert">
          {local.error.message}
        </p>
      ) : null}
      <RemoteBrowserViewer botId={botId} />
    </div>
  );
}

/**
 * G10: the hosted browser's live view with a visual editor. A screenshot is polled for the frame;
 * dragging on it draws a region, and clicking a button turns the drawn region into a governed
 * click or type through the server's visual-edit endpoint.
 */
function RemoteBrowserViewer({ botId }: { botId: string }) {
  const [frame, setFrame] = useState<{
    base64: string;
    width: number;
    height: number;
    url?: string;
  } | null>(null);
  const [session, setSession] = useState<{
    live: boolean;
    running: boolean;
  } | null>(null);
  const [region, setRegion] = useState<VisualEditRegion | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    let stopped = false;
    const poll = async () => {
      const [shot, remote] = await Promise.all([
        readScreenshot(botId),
        readRemoteSession(botId),
      ]);
      if (stopped) return;
      if (shot.frame)
        setFrame({
          base64: shot.frame.base64,
          width: shot.frame.width,
          height: shot.frame.height,
          ...(shot.frame.url ? { url: shot.frame.url } : {}),
        });
      setSession(
        remote ? { live: remote.live, running: remote.running } : null,
      );
    };
    void poll();
    const timer = setInterval(() => void poll(), 2_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [botId]);

  const toViewport = (event: {
    clientX: number;
    clientY: number;
  }): { x: number; y: number } => {
    const img = imgRef.current;
    if (!img || !frame) return { x: 0, y: 0 };
    const rect = img.getBoundingClientRect();
    const sx = frame.width / rect.width;
    const sy = frame.height / rect.height;
    return {
      x: Math.max(0, Math.round((event.clientX - rect.left) * sx)),
      y: Math.max(0, Math.round((event.clientY - rect.top) * sy)),
    };
  };

  const apply = async (kind: "click" | "type") => {
    if (!region) return;
    setError(null);
    try {
      await submitVisualEdit(
        botId,
        kind === "click" ? { kind, region } : { kind, region, text },
      );
      setRegion(null);
      setText("");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "The edit could not be applied.",
      );
    }
  };

  return (
    <div className="rounded-md border border-border p-3">
      <p className="font-medium text-sm">Remote browser · live view</p>
      <p className="text-muted-foreground text-xs">
        {session?.running
          ? "Browser running. Drag on the frame to draw a region."
          : "No browser running. It starts when the Bot next needs it."}
      </p>
      {frame ? (
        <div className="mt-2">
          <img
            alt="Bot browser live frame"
            className="w-full select-none rounded border border-border"
            draggable={false}
            ref={imgRef}
            src={`data:image/png;base64,${frame.base64}`}
            onMouseDown={(event) => {
              dragStart.current = toViewport(event);
              setRegion(null);
            }}
            onMouseUp={(event) => {
              const start = dragStart.current;
              dragStart.current = null;
              if (!start) return;
              const end = toViewport(event);
              const x = Math.min(start.x, end.x);
              const y = Math.min(start.y, end.y);
              const width = Math.abs(end.x - start.x);
              const height = Math.abs(end.y - start.y);
              if (width >= 2 && height >= 2) setRegion({ x, y, width, height });
            }}
          />
          {region ? (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="text-muted-foreground text-xs">
                Region {region.x},{region.y} · {region.width}×{region.height}
              </span>
              <Button
                disabled={!session?.live}
                onClick={() => void apply("click")}
                size="sm"
                variant="outline"
              >
                Click centre
              </Button>
              <input
                aria-label="Text to type into the region"
                className="h-8 rounded border border-border bg-background px-2 text-sm"
                onChange={(event) => setText(event.target.value)}
                placeholder="Text to type"
                value={text}
              />
              <Button
                disabled={!session?.live || !text}
                onClick={() => void apply("type")}
                size="sm"
                variant="outline"
              >
                Type
              </Button>
            </div>
          ) : null}
          {error ? (
            <p className="mt-1 text-destructive text-sm" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="mt-2 text-muted-foreground text-sm">
          No frame yet. It appears when the browser starts.
        </p>
      )}
      {session?.live ? (
        <div className="mt-3">
          <p className="text-muted-foreground text-xs">
            Interactive takeover (screencast). Take the wheel first.
          </p>
          <LiveScreen computerId={botId} driving={false} />
        </div>
      ) : null}
    </div>
  );
}
