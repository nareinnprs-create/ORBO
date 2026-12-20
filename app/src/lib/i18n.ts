/**
 * Minimal i18n scaffold: English is the source catalogue and Spanish is the second-locale stub.
 *
 * OWNER DECISION NOTE (G44): the owner has not yet picked a launch locale beyond English. The
 * scaffold is therefore: English is complete and authoritative; one second locale (`es`) is a
 * stub catalog - every key it carries is a translation of the English one, and any key it does
 * not carry falls back to English, then to the key itself. Adding a real locale is a catalog
 * entry here, not a refactor, and switching the active locale is `setLocale`; the choice is
 * persisted in `localStorage` under `orbo-locale` so a reload keeps it.
 *
 * No external translation service, no network call: a catalog is a flat map of keys to strings,
 * optionally with `{name}` placeholders.
 */
export type Catalog = Record<string, string>;

export const en: Catalog = {
  "common.cancel": "Cancel",
  "common.save": "Save",
  "common.remove": "Remove",
  "common.add": "Add",
  "common.loading": "Loading.",
  "common.retry": "Try again",
  "common.dismiss": "Dismiss",
  "common.notNow": "Not now",
  "admin.identityProviders.title": "Identity providers",
  "admin.identityProviders.add": "Add a provider",
  "admin.identityProviders.empty":
    "No identity providers are registered. Add one with the metadata your identity team supplied.",
  "feedback.survey.pulse": "How is ORBO working for you?",
  "feedback.survey.score": "Score {score} out of 5",
  "announcements.dismiss": "Dismiss the announcement: {title}",
  "degraded.dismiss": "Dismiss the degraded-service notice",
  "onboarding.starters.admin.0":
    "Which of my Bots need something from me right now?",
  "onboarding.starters.user.0": "What can you help me with?",
};

/**
 * Second-locale stub (es). Deliberately partial: the few strings a Spanish reader meets first,
 * and everything else falls back to English. Filled in only when the owner picks a locale; this
 * is a stub, not a claim of translation coverage.
 */
export const es: Catalog = {
  "common.cancel": "Cancelar",
  "common.save": "Guardar",
  "common.remove": "Quitar",
  "common.add": "Añadir",
  "common.loading": "Cargando.",
  "common.retry": "Reintentar",
  "common.dismiss": "Descartar",
  "common.notNow": "Ahora no",
  "admin.identityProviders.title": "Proveedores de identidad",
  "admin.identityProviders.add": "Añadir un proveedor",
  "feedback.survey.pulse": "¿Cómo está funcionando ORBO para ti?",
  "feedback.survey.score": "Puntuar {score} de 5",
  "announcements.dismiss": "Descartar el anuncio: {title}",
  "degraded.dismiss": "Descartar el aviso de servicio degradado",
};

export const catalogs: Record<string, Catalog> = { en, es };

/** The locales the scaffold ships, in the order a picker should list them. */
export const LOCALES = [
  { code: "en", label: "English" },
  { code: "es", label: "Español (beta)" },
] as const;

export const LOCALE_STORAGE_KEY = "orbo-locale";

let locale = "en";

/** Whether `code` is a locale this scaffold knows (so `setLocale` will accept it). */
export function isKnownLocale(code: string): boolean {
  return code in catalogs;
}

/**
 * Switch the active locale and remember it. An unknown code falls back to English. Storage can be
 * disabled (private windows), so the write is best-effort.
 */
export function setLocale(next: string) {
  locale = isKnownLocale(next) ? next : "en";
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    }
  } catch {
    // Storage can be disabled; the locale still applies to this visit.
  }
}

/** Restore the persisted locale, if there is one. Called once at startup. */
export function restoreLocale() {
  try {
    if (typeof window !== "undefined") {
      const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
      if (stored && isKnownLocale(stored)) locale = stored;
    }
  } catch {
    // Storage can be disabled; English is the default.
  }
  return locale;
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

/** Every key in the English catalogue: what a completeness check measures a locale against. */
export function englishKeys(): string[] {
  return Object.keys(en);
}

/** The English keys a locale does not carry yet (the stub's gaps). */
export function missingKeys(code: string): string[] {
  const catalog = catalogs[code] ?? {};
  return Object.keys(en).filter((key) => !(key in catalog));
}
