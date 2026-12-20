import { useQuery } from "@tanstack/react-query";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";

/**
 * G42 - the optional glass overlay experiment, default OFF.
 *
 * The overlay is a translucent wash drawn behind the shell to let the app's own content show
 * through the chrome. It is an experiment, so it is gated on the deployment's
 * `glassOverlay` capability (server env `ORBO_GLASS_OVERLAY=true`): with the flag off - the
 * default - this renders nothing at all, not even a wrapper. A person can also switch it off
 * for their own browser with the `orbo-glass-overlay` localStorage key ("off"), which is the
 * escape hatch for an experiment that turns out to read badly on a given display.
 *
 * Deliberately a tiny fixed layer with `pointer-events: none`: it must never intercept a click
 * or a drag, so nothing underneath the shell changes behaviour when it is on.
 */

export const GLASS_OVERLAY_STORAGE_KEY = "orbo-glass-overlay";

/** Whether the experiment is enabled for this deployment and this browser. */
export function glassOverlayEnabled(
  capabilities: { glassOverlay?: boolean } | undefined,
  storedPreference: string | null = null,
): boolean {
  if (!capabilities?.glassOverlay) return false;
  return storedPreference !== "off";
}

export function GlassOverlay() {
  const { data } = useQuery(deploymentCapabilitiesQueryOptions());
  const stored =
    typeof window !== "undefined"
      ? window.localStorage.getItem(GLASS_OVERLAY_STORAGE_KEY)
      : null;
  if (!glassOverlayEnabled(data, stored)) return null;
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0"
      data-testid="glass-overlay"
      style={{
        background:
          "radial-gradient(120% 90% at 15% 0%, color-mix(in oklab, var(--color-diya-rich-teal) 14%, transparent), transparent 60%), radial-gradient(100% 80% at 100% 100%, color-mix(in oklab, var(--color-diya-violet) 10%, transparent), transparent 55%)",
        backdropFilter: "blur(2px) saturate(1.05)",
      }}
    />
  );
}
