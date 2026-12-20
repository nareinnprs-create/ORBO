import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  catalogs,
  en,
  englishKeys,
  es,
  getLocale,
  isKnownLocale,
  LOCALE_STORAGE_KEY,
  LOCALES,
  missingKeys,
  restoreLocale,
  setLocale,
  t,
} from "@/lib/i18n";

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => {
  setLocale("en");
});
afterAll(() => GlobalRegistrator.unregister());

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

test("the second-locale stub translates its keys and falls back to English for the rest", () => {
  expect(isKnownLocale("es")).toBe(true);
  expect(isKnownLocale("fr")).toBe(false);
  setLocale("es");
  expect(getLocale()).toBe("es");
  expect(t("common.save")).toBe("Guardar");
  // A key the stub does not carry falls back to the English string.
  expect(t("onboarding.starters.user.0")).toBe(
    en["onboarding.starters.user.0"],
  );
  // The stub's gaps are the English keys it does not carry.
  expect(missingKeys("es")).toContain("onboarding.starters.user.0");
  expect(missingKeys("en")).toEqual([]);
});

test("every locale in the picker has a catalog and the English catalog is the source", () => {
  for (const locale of LOCALES) {
    expect(catalogs[locale.code]).toBeDefined();
  }
  expect(englishKeys().length).toBeGreaterThan(0);
  expect(Object.keys(es).length).toBeGreaterThan(0);
  expect(Object.keys(es).length).toBeLessThanOrEqual(englishKeys().length);
});

test("the chosen locale is persisted and restored", () => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  setLocale("es");
  expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("es");
  setLocale("en");
  expect(restoreLocale()).toBe("en");
  window.localStorage.setItem(LOCALE_STORAGE_KEY, "es");
  expect(restoreLocale()).toBe("es");
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
});
