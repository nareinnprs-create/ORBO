import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AnnouncementBanner, DegradedBanner } from "./DesktopBanners";
import "./styles.css";

const root = document.getElementById("root");
if (!root)
  throw new Error("index.html has no #root for the window to render into.");

/*
 * G41: the desktop shell's two banners sit beside the wizard, not inside one of its screens: a
 * degraded local stack or a deployment announcement is true on every screen. The base URL is the
 * local API port the desktop mints; a deployment behind a different port simply gets no banner
 * when the read fails (both loaders are fail-quiet).
 */
const baseUrl =
  (import.meta.env.VITE_ORBO_DESKTOP_API_BASE as string | undefined) ??
  "http://127.0.0.1:3001";

createRoot(root).render(
  <StrictMode>
    <DegradedBanner baseUrl={baseUrl} />
    <AnnouncementBanner baseUrl={baseUrl} />
    <App />
  </StrictMode>,
);
