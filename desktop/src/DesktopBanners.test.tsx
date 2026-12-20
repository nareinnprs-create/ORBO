import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  AnnouncementBanner,
  DegradedBanner,
  readAnnouncements,
  readHealth,
  UpdateBanner,
} from "./DesktopBanners";

/**
 * G41 desktop banners: a degraded stack raises a warning naming the dependency, a healthy stack
 * raises nothing, and an announcement is dismissable per id. The loaders are injected so the
 * tests drive no network.
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

test("a degraded health report raises a warning naming the dependency", async () => {
  const view = render(
    <DegradedBanner
      baseUrl="http://127.0.0.1:3001"
      load={async () => ({
        ok: false,
        degraded: [{ name: "intelligence", error: "No answer in 5000ms." }],
      })}
    />,
  );
  expect(await view.findByRole("alert")).toBeTruthy();
  expect(view.getByText(/The model runtime is not answering/)).toBeTruthy();
  expect(view.getByText(/No answer in 5000ms\./)).toBeTruthy();
});

test("a healthy stack raises no banner", async () => {
  const view = render(
    <DegradedBanner
      baseUrl="http://127.0.0.1:3001"
      load={async () => ({ ok: true, degraded: [] })}
    />,
  );
  await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
});

test("a degraded banner can be dismissed", async () => {
  const view = render(
    <DegradedBanner
      baseUrl="http://127.0.0.1:3001"
      load={async () => ({
        ok: false,
        degraded: [{ name: "database" }],
      })}
    />,
  );
  await view.findByRole("alert");
  fireEvent.click(
    view.getByRole("button", { name: "Dismiss the degraded-service notice" }),
  );
  await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
});

test("readHealth parses a degraded 503 body and null on a failed fetch", async () => {
  const original = global.fetch;
  try {
    global.fetch = (async () =>
      Response.json(
        {
          ok: false,
          database: { ok: true },
          intelligence: { ok: false, error: "down" },
        },
        { status: 503 },
      )) as unknown as typeof fetch;
    const report = await readHealth("http://127.0.0.1:3001");
    expect(report).toEqual({
      ok: false,
      degraded: [{ name: "intelligence", error: "down" }],
    });

    global.fetch = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    expect(await readHealth("http://127.0.0.1:3001")).toBeNull();
  } finally {
    global.fetch = original;
  }
});

test("an announcement is shown and a dismissal hides it", async () => {
  const view = render(
    <AnnouncementBanner
      baseUrl="http://127.0.0.1:3001"
      load={async () => [
        { id: "ann-1", title: "Maintenance tonight", body: "02:00 UTC." },
      ]}
    />,
  );
  expect(await view.findByText("Maintenance tonight")).toBeTruthy();
  fireEvent.click(
    view.getByRole("button", {
      name: "Dismiss the announcement: Maintenance tonight",
    }),
  );
  await waitFor(() =>
    expect(view.queryByText("Maintenance tonight")).toBeNull(),
  );
});

test("readAnnouncements tolerates a failed read", async () => {
  const original = global.fetch;
  try {
    global.fetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await readAnnouncements("http://127.0.0.1:3001")).toEqual([]);
  } finally {
    global.fetch = original;
  }
});

test("the update banner is silent when disabled and names the version when an update is available", () => {
  const hidden = render(
    <UpdateBanner state={{ phase: "disabled", version: null, error: null }} />,
  );
  expect(hidden.queryByTestId("desktop-update-banner")).toBeNull();
  cleanup();
  const available = render(
    <UpdateBanner
      state={{ phase: "available", version: "0.2.0", error: null }}
    />,
  );
  expect(available.getByRole("status").textContent).toContain(
    "ORBO 0.2.0 is available",
  );
  cleanup();
  const ready = render(
    <UpdateBanner state={{ phase: "ready", version: "0.2.0", error: null }} />,
  );
  expect(ready.getByRole("status").textContent).toContain("ready to install");
  cleanup();
  let checked = 0;
  const failed = render(
    <UpdateBanner
      state={{ phase: "failed", version: null, error: "HTTP 503" }}
      onCheck={() => {
        checked += 1;
      }}
    />,
  );
  expect(failed.getByRole("alert").textContent).toContain("HTTP 503");
  fireEvent.click(failed.getByRole("button", { name: "Try again" }));
  expect(checked).toBe(1);
});
