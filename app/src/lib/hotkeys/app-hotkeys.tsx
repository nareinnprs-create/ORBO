import { useNavigate } from "@tanstack/react-router";
import { useHotkey } from "./use-hotkey";

/**
 * The app-wide shortcuts, bound once for the whole signed-in app.
 *
 * Mounted in `_authed` rather than `_app`, so a person on settings or admin can start a chat
 * without first clicking back into the app frame. Renders nothing; it exists to be a component
 * because binding needs hooks and `_authed`'s route component is where the whole signed-in tree
 * hangs.
 *
 * G45: the registry in `hotkeys.ts` is the single source of truth for what each shortcut is and
 * how it is drawn on the settings page; this component only binds the actions.
 */
export function AppHotkeys() {
  const navigate = useNavigate();

  // Same destination as the sidebar's + button: the new-channel composer.
  useHotkey("new-chat", () => {
    navigate({ to: "/channel/new" });
  });

  // Focus the sidebar's search box wherever it is on the page (it may be inside a collapsed
  // sidebar, in which case nothing is found and the shortcut is a no-op).
  useHotkey("focus-search", () => {
    const input = document.getElementById(
      "orbo-channel-search",
    ) as HTMLInputElement | null;
    input?.focus();
    input?.select();
  });

  useHotkey("open-settings", () => {
    navigate({ to: "/settings" });
  });

  return null;
}
