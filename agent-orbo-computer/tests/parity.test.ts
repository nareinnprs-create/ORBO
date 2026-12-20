/**
 * G9: forever box eviction policy, egress tunnel toggle and passkey proxy request validation.
 * No Chromium is started.
 */
import { describe, expect, test } from "bun:test";
import { createForeverRegistry, evictable } from "../src/forever-box";
import {
  PASSKEY_SHIM,
  parsePasskeyAssertion,
  parsePasskeyRequest,
} from "../src/passkey";

describe("G9 forever box", () => {
  test("a forever Bot is never evicted by the cap or the idle sweep", () => {
    const registry = createForeverRegistry();
    registry.setForever("bot-a", true);
    expect(evictable("bot-a", registry, "cap")).toBe(false);
    expect(evictable("bot-a", registry, "idle")).toBe(false);
    expect(evictable("bot-b", registry, "cap")).toBe(true);
    expect(evictable("bot-b", registry, "idle")).toBe(true);
  });

  test("a person asking to stop still closes a forever box", () => {
    const registry = createForeverRegistry();
    registry.setForever("bot-a", true);
    expect(evictable("bot-a", registry, "request")).toBe(true);
  });

  test("turning it off makes the Bot evictable again", () => {
    const registry = createForeverRegistry();
    registry.setForever("bot-a", true);
    registry.setForever("bot-a", false);
    expect(evictable("bot-a", registry, "idle")).toBe(true);
    expect(registry.list()).toEqual([]);
  });

  test("protectedFrom keeps only forever Bots", () => {
    const registry = createForeverRegistry();
    registry.setForever("bot-a", true);
    expect([...registry.protectedFrom(["bot-a", "bot-b"])]).toEqual(["bot-a"]);
  });
});

describe("G9 passkey proxy validation", () => {
  test("accepts a base64 challenge and optional rpId", () => {
    const parsed = parsePasskeyRequest(
      { publicKey: { challenge: "AQID", rpId: "example.com" } },
      "https://example.com/login",
    );
    expect(parsed?.publicKey.challenge).toBe("AQID");
    expect(parsed?.publicKey.rpId).toBe("example.com");
    expect(parsed?.origin).toBe("https://example.com/login");
  });

  test("refuses a missing or malformed challenge", () => {
    expect(parsePasskeyRequest({ publicKey: {} }, "https://a.test")).toBeNull();
    expect(
      parsePasskeyRequest(
        { publicKey: { challenge: "not base64!" } },
        "https://a.test",
      ),
    ).toBeNull();
    expect(parsePasskeyRequest(null, "https://a.test")).toBeNull();
  });

  test("an assertion must carry authenticatorData, clientDataJSON and signature", () => {
    expect(
      parsePasskeyAssertion({
        id: "cred-1",
        rawId: "AQID",
        type: "public-key",
        response: {
          authenticatorData: "AQID",
          clientDataJSON: "AQID",
          signature: "AQID",
        },
      }),
    ).not.toBeNull();
    expect(
      parsePasskeyAssertion({
        id: "cred-1",
        rawId: "AQID",
        response: { authenticatorData: "AQID" },
      }),
    ).toBeNull();
  });

  test("the shim replaces navigator.credentials.get for public-key requests", () => {
    expect(PASSKEY_SHIM).toContain("navigator.credentials.get");
    expect(PASSKEY_SHIM).toContain("/passkey/assertion");
  });
});
