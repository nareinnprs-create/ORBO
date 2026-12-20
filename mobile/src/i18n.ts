/**
 * Minimal mobile i18n scaffold, mirroring `app/src/lib/i18n.ts`: English is the source catalogue
 * and Spanish is the second-locale stub (owner decision on a launch locale is still pending -
 * see the note in app/src/lib/i18n.ts). Every string goes through `t()` so another language is a
 * catalog entry, not a refactor; a key a stub does not carry falls back to English, then to the
 * key itself.
 */
export type Catalog = Record<string, string>;

export const en: Catalog = {
  "common.cancel": "Cancel",
  "common.save": "Save",
  "common.loading": "Loading.",
  "common.retry": "Try again",
  "teamBots.published": "Published",
  "teamBots.notPublished": "Your Bots not published yet",
  "settings.language": "Language",
  "settings.language.description":
    "The language ORBO's own labels use. A locale with a partial catalogue falls back to English for any string it does not carry yet.",
  "settings.adminWebOnly.title": "Administration is web-only",
  "settings.adminWebOnly.body":
    "People, audit, credentials, computers, boundaries, identity providers and other admin screens live in the web app. On mobile you can approve, review and chat.",
  "settings.webOnly.title": "Web-only on desktop and the browser",
  "settings.webOnly.body":
    "Keyboard shortcuts and the dark theme switch are web-app settings; they have no phone equivalent.",
  "settings.feedback.title": "Feedback",
  "settings.feedback.body":
    "The pulse survey and thumbs on answers are collected by the same endpoints as the web app.",
};

/** Second-locale stub (es): the first strings a Spanish reader meets; everything else falls back. */
export const es: Catalog = {
  "common.cancel": "Cancelar",
  "common.save": "Guardar",
  "common.loading": "Cargando.",
  "common.retry": "Reintentar",
  "settings.language": "Idioma",
  "settings.adminWebOnly.title": "La administración es solo web",
  "settings.adminWebOnly.body":
    "Personas, auditoría, credenciales, equipos, límites, proveedores de identidad y otras pantallas de administración están en la app web. En móvil puedes aprobar, revisar y conversar.",
};

export const catalogs: Record<string, Catalog> = { en, es };

export const LOCALES = [
  { code: "en", label: "English" },
  { code: "es", label: "Español (beta)" },
] as const;

let locale = "en";

export function isKnownLocale(code: string): boolean {
  return code in catalogs;
}

export function setLocale(next: string) {
  locale = isKnownLocale(next) ? next : "en";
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

/** The English keys a locale does not carry yet (the stub's gaps). */
export function missingKeys(code: string): string[] {
  const catalog = catalogs[code] ?? {};
  return Object.keys(en).filter((key) => !(key in catalog));
}
