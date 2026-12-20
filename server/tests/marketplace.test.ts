import { describe, expect, test } from "bun:test";
import {
  CATALOGUE,
  catalogueEntry,
  hostAdmissible,
  resolveServerUrl,
} from "../src/plugins/catalogue";
import {
  JOB_ROLES,
  ROLE_PACKS,
  recommendedForRole,
  rolePack,
} from "../src/plugins/marketplace";

/**
 * G23 marketplace and role-based onboarding: the enterprise connectors are pinned and admissible,
 * and every role pack's recommended connectors exist and cover the catalogue's roles.
 */

describe("the enterprise connectors", () => {
  const keys = [
    "workday",
    "quickbooks",
    "zoho-books",
    "zoho-crm",
    "sharepoint",
    "zoom",
    "whatsapp-business",
  ];

  test("all seven are in the catalogue once each", () => {
    for (const key of keys) {
      expect(catalogueEntry(key)).not.toBeNull();
      expect(CATALOGUE.filter((entry) => entry.key === key)).toHaveLength(1);
    }
  });

  test("the hosted endpoints resolve to the pinned URL", () => {
    expect(resolveServerUrl("zoom", "https://mcp.zoom.us")?.url).toBe(
      "https://mcp.zoom.us/mcp/zoom/streamable",
    );
    expect(resolveServerUrl("zoom", "https://mcp-eu.zoom.us")?.url).toBe(
      "https://mcp-eu.zoom.us/mcp/zoom/streamable",
    );
    expect(resolveServerUrl("zoom", "https://evil.test")).toBeNull();
    expect(resolveServerUrl("whatsapp-business")?.url).toBe(
      "https://mcp.facebook.com/whatsapp_business_tools",
    );
    expect(
      resolveServerUrl("zoho-books", "https://claude-zohobooks.zohomcp.com")
        ?.url,
    ).toBe("https://claude-zohobooks.zohomcp.com/mcp/message");
  });

  test("per-instance hosts are admitted only in their vendor's domain", () => {
    const workday = catalogueEntry("workday")!;
    expect(hostAdmissible(workday, "https://acme.myworkday.com")).toBe(true);
    expect(hostAdmissible(workday, "https://acme.wd5.myworkday.com")).toBe(
      true,
    );
    expect(hostAdmissible(workday, "https://evil.test")).toBe(false);
    expect(hostAdmissible(workday, "https://acme.workday.com.evil.test")).toBe(
      false,
    );
    expect(hostAdmissible(workday, "http://acme.workday.com")).toBe(false);
    const sharepoint = catalogueEntry("sharepoint")!;
    expect(hostAdmissible(sharepoint, "https://acme.sharepoint.com")).toBe(
      true,
    );
    expect(hostAdmissible(sharepoint, "https://evil.test")).toBe(false);
    expect(hostAdmissible(sharepoint, "https://acme.sharepoint.com:8443")).toBe(
      false,
    );
  });

  test("every enterprise connector carries a category and a write list", () => {
    for (const key of keys) {
      const entry = catalogueEntry(key)!;
      expect(entry.category).toBeDefined();
      expect(entry.writeTools.length).toBeGreaterThan(0);
      expect(entry.instructions?.length ?? 0).toBeGreaterThan(10);
    }
  });
});

describe("the role packs", () => {
  test("every role has a pack with starter prompts and recommended connectors that exist", () => {
    expect(ROLE_PACKS.map((pack) => pack.role).sort()).toEqual(
      [...JOB_ROLES].sort(),
    );
    for (const pack of ROLE_PACKS) {
      expect(pack.starterPrompts.length).toBeGreaterThanOrEqual(3);
      for (const key of pack.recommended) {
        expect(catalogueEntry(key)).not.toBeNull();
      }
      expect(rolePack(pack.role)).toBe(pack);
    }
  });

  test("recommendedForRole is the pack order plus catalogue-tagged entries, deduplicated", () => {
    const engineer = recommendedForRole("engineer");
    expect(engineer).toContain("github");
    expect(engineer).toContain("gitlab");
    expect(new Set(engineer).size).toBe(engineer.length);
    for (const role of JOB_ROLES) {
      expect(recommendedForRole(role).length).toBeGreaterThan(0);
    }
  });
});
