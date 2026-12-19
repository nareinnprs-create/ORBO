import { expect, test } from "bun:test";
import { en, getLocale, setLocale, t } from "@/lib/i18n";

test("English catalog resolves keys", () => {
  expect(t("admin.identityProviders.title")).toBe("Identity providers");
  expect(t("common.cancel")).toBe("Cancel");
});

test("unknown locale falls back to English, unknown key falls back to the key", () => {
  setLocale("xx");
  expect(getLocale()).toBe("en");
  expect(t("common.save")).toBe("Save");
  expect(t("missing.key")).toBe("missing.key");
});

test("placeholders are filled and missing ones stay visible", () => {
  expect(t("admin.identityProviders.empty")).toBe(
    en["admin.identityProviders.empty"],
  );
  expect(t("missing {name}", { name: "x" })).toBe("missing x");
  expect(t("missing {name}")).toBe("missing {name}");
});
