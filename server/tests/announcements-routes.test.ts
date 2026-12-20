import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import {
  type AnnouncementRecord,
  type AnnouncementStore,
  createAnnouncementRoutes,
} from "../src/announcements/routes";
import type { AppVariables } from "../src/auth/guards";

/**
 * G41 - in-app announcements: admin-authored, read by every signed-in caller, expired notices
 * hidden. Pinned against an in-memory store with the same semantics as the Drizzle one.
 */

function fakeStore(): AnnouncementStore & { rows: AnnouncementRecord[] } {
  const rows: AnnouncementRecord[] = [];
  return {
    rows,
    async listActive(now = new Date()) {
      return rows
        .filter(
          (row) => !row.expiresAt || row.expiresAt.getTime() > now.getTime(),
        )
        .slice()
        .reverse();
    },
    async create(input) {
      const row: AnnouncementRecord = {
        id: `ann-${rows.length + 1}`,
        title: input.title,
        body: input.body,
        expiresAt: input.expiresAt,
        createdBy: input.createdBy,
        createdAt: new Date(),
      };
      rows.push(row);
      return row;
    },
  };
}

function appFor(store: AnnouncementStore, role: "admin" | "user" = "user") {
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: "user-1",
      email: "member@orbo.test",
      role,
    });
    await next();
  };
  const app = new Hono<{ Variables: AppVariables }>();
  app.route("/api/announcements", createAnnouncementRoutes(store, requireUser));
  return app;
}

describe("announcement routes", () => {
  test("an admin publishes a notice and any signed-in caller reads it", async () => {
    const store = fakeStore();
    const admin = appFor(store, "admin");
    const member = appFor(store, "user");
    const created = await admin.request("/api/announcements", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Scheduled maintenance",
        body: "Saturday 02:00 UTC.",
      }),
    });
    expect(created.status).toBe(201);
    const list = (await (
      await member.request("/api/announcements")
    ).json()) as { announcements: { title: string; body: string }[] };
    expect(list.announcements).toHaveLength(1);
    expect(list.announcements[0]).toMatchObject({
      title: "Scheduled maintenance",
      body: "Saturday 02:00 UTC.",
    });
  });

  test("a non-admin may not publish", async () => {
    const app = appFor(fakeStore(), "user");
    const response = await app.request("/api/announcements", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Nope" }),
    });
    expect(response.status).toBe(403);
  });

  test("an expired notice is not listed", async () => {
    const store = fakeStore();
    const admin = appFor(store, "admin");
    await admin.request("/api/announcements", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Old news",
        expiresAt: "2020-01-01T00:00:00.000Z",
      }),
    });
    const list = (await (await admin.request("/api/announcements")).json()) as {
      announcements: unknown[];
    };
    expect(list.announcements).toEqual([]);
  });

  test("an empty title is refused", async () => {
    const app = appFor(fakeStore(), "admin");
    const response = await app.request("/api/announcements", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "   " }),
    });
    expect(response.status).toBe(400);
  });
});
