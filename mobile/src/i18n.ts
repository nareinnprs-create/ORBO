/**
 * Minimal mobile i18n scaffold, mirroring `app/src/lib/i18n.ts`: English-only until a locale is
 * chosen, with every string going through `t()` so another language is a catalog entry.
 */
export type Catalog = Record<string, string>;

export const en: Catalog = {
  "common.cancel": "Cancel",
  "common.save": "Save",
  "common.loading": "Loading…",
  "common.retry": "Try again",
  "teamBots.published": "Published",
  "teamBots.notPublished": "Your Bots not published yet",
};

const catalogs: Record<string, Catalog> = { en };

let locale = "en";

export function setLocale(next: string) {
  locale = next in catalogs ? next : "en";
}

export function getLocale() {
  return locale;
}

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
