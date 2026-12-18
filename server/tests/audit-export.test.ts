import { describe, expect, test } from "bun:test";
import {
  AuditExportTooLargeError,
  csvCell,
  exportAuditCsv,
} from "../src/admin/audit-export";
import type { AuditEvent, AuditReader } from "../src/audit";

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    actorUserId: "user-1",
    initiatorKind: "person",
    initiatorId: null,
    eventType: "computer.action_allowed",
    targetType: "computer",
    targetId: "bot-1",
    payload: { command: "ls" },
    createdAt: "2026-11-14T10:00:00.000Z",
    ...overrides,
  };
}

/** A reader that records every query and serves `pages` in order. */
function fakeReader(pages: AuditEvent[][]) {
  const calls: Parameters<AuditReader["list"]>[0][] = [];
  const reader: AuditReader = {
    async list(query) {
      calls.push(query);
      const index = query.cursor ? Number(query.cursor.slice(1)) : 0;
      return {
        events: pages[index] ?? [],
        nextCursor: index + 1 < pages.length ? `p${index + 1}` : undefined,
      };
    },
  };
  return { reader, calls };
}

describe("audit CSV export (Wave 4)", () => {
  test("csvCell quotes, doubles quotes, and neutralises formula prefixes", () => {
    expect(csvCell("plain")).toBe('"plain"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("=HYPERLINK(1)")).toBe(`"'=HYPERLINK(1)"`);
    expect(csvCell("+1")).toBe(`"'+1"`);
    expect(csvCell("-1")).toBe(`"'-1"`);
    expect(csvCell("@cmd")).toBe(`"'@cmd"`);
    expect(csvCell(null)).toBe('""');
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
  });

  test("walks every page, ignores the page limit, and carries the query filters", async () => {
    const { reader, calls } = fakeReader([
      [event()],
      [
        event({
          id: "00000000-0000-4000-8000-000000000002",
          eventType: "send.refused",
        }),
      ],
    ]);
    const url = new URL(
      "http://x/api/admin/audit-events?format=csv&from=2026-11-14T00:00:00.000Z&actorUserId=user-1&limit=10",
    );
    const csv = await exportAuditCsv(reader, url);
    const lines = csv.trim().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      "id,createdAt,eventType,targetType,targetId,actorUserId,initiatorKind,initiatorId,payload",
    );
    expect(lines[1]).toContain('"computer.action_allowed"');
    expect(lines[2]).toContain('"send.refused"');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      limit: 100,
      from: "2026-11-14T00:00:00.000Z",
      actorUserId: "user-1",
    });
    expect(calls[1]!.cursor).toBe("p1");
  });

  test("refuses an export past the cap and a malformed date filter", async () => {
    const many = Array.from({ length: 101 }, (_, i) =>
      event({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }),
    );
    const pages: AuditEvent[][] = [];
    for (let i = 0; i < 120; i++) pages.push(many);
    const { reader } = fakeReader(pages);
    await expect(
      exportAuditCsv(reader, new URL("http://x/api/admin/audit-events")),
    ).rejects.toBeInstanceOf(AuditExportTooLargeError);

    const { reader: small } = fakeReader([[]]);
    await expect(
      exportAuditCsv(
        small,
        new URL("http://x/api/admin/audit-events?from=garbage"),
      ),
    ).rejects.toThrow(/from/);
  });
});
