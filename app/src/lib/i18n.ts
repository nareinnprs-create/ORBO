/**
 * Minimal i18n scaffold: English-only today (owner has not chosen another locale), but every string
 * goes through `t()` so adding a locale is a catalog entry, not a refactor.
 *
 * A catalog is a flat map of keys to strings, optionally with `{name}` placeholders. The active
 * locale is a module-level variable, not persisted: nothing switches it yet.
 */
export type Catalog = Record<string, string>;

export const en: Catalog = {
  "common.cancel": "Cancel",
  "common.save": "Save",
  "common.remove": "Remove",
  "common.add": "Add",
  "common.loading": "Loading…",
  "common.retry": "Try again",
  "admin.identityProviders.title": "Identity providers",
  "admin.identityProviders.add": "Add a provider",
  "admin.identityProviders.empty":
    "No identity providers are registered. Add one with the metadata your identity team supplied.",
};

const catalogs: Record<string, Catalog> = { en };

let locale = "en";

export function setLocale(next: string) {
  locale = next in catalogs ? next : "en";
}

export function getLocale() {
  return locale;
}

/**
 * Translate `key` in the active locale, falling back to English and then to the key itself so a
 * missing string is visible, not blank.
 */
export function t(
  key: string,
  values?: Record<string, string | number>,
): string {
  const template = catalogs[locale]?.[key] ?? catalogs.en[key] ?? key;
  if (!values) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in values ? String(values[name]) : match,
  );
}
