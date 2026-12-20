import { useState } from "react";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { getLocale, LOCALES, setLocale, t } from "@/lib/i18n";

/**
 * G44 - the language picker on the settings page.
 *
 * Lists the locales the i18n scaffold ships (English plus the second-locale stub). Picking one
 * calls `setLocale`, which persists it in localStorage and switches the active catalogue; a
 * reload keeps the choice because `restoreLocale` reads it back at startup. The scaffold is
 * small today - a second locale is a catalog entry, not a refactor.
 */
export function LanguagePreference() {
  const [locale, setLocaleState] = useState(getLocale());
  return (
    <Item size="sm">
      <ItemContent>
        <ItemTitle>Language</ItemTitle>
        <ItemDescription>
          The language ORBO's own labels use. A locale with a partial catalogue
          falls back to English for any string it does not carry yet.
        </ItemDescription>
      </ItemContent>
      <ItemActions>
        <Select
          value={locale}
          onValueChange={(next) => {
            if (typeof next === "string") setLocale(next);
            setLocaleState(getLocale());
          }}
        >
          <SelectTrigger aria-label="Language" size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {LOCALES.map((entry) => (
              <SelectItem key={entry.code} value={entry.code}>
                {entry.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </ItemActions>
    </Item>
  );
}

/** Re-exported so a caller that already imports settings helpers gets the same translator. */
export { t };
