import { describe, expect, test } from "bun:test";
import { scimStatus } from "../src/auth/scim";

describe("SCIM status for the admin screen", () => {
  test("unconfigured: off, no base URL, rotation guidance present", () => {
    const status = scimStatus({});
    expect(status).toMatchObject({
      configured: false,
      connectionId: "directory",
      baseUrl: null,
      rotating: false,
    });
    expect(status.rotation.mode).toBe("environment");
    expect(status.rotation.steps.length).toBeGreaterThan(0);
  });

  test("configured: base URL from BETTER_AUTH_URL, never a token", () => {
    const status = scimStatus({
      SCIM_BEARER_TOKEN: "primary-secret",
      BETTER_AUTH_URL: "https://orbo.acme.test/",
    });
    expect(status.configured).toBe(true);
    expect(status.baseUrl).toBe("https://orbo.acme.test/api/auth/scim/v2");
    expect(JSON.stringify(status)).not.toContain("primary-secret");
  });

  test("reports an in-flight rotation when the next token is set", () => {
    expect(
      scimStatus({ SCIM_BEARER_TOKEN: "a", SCIM_BEARER_TOKEN_NEXT: "b" })
        .rotating,
    ).toBe(true);
    expect(scimStatus({ SCIM_BEARER_TOKEN: "a" }).rotating).toBe(false);
  });
});
