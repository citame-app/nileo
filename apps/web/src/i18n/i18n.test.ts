import { describe, expect, test } from "bun:test";
import {
  createTranslator,
  LOCALE_COOKIE,
  localeCookieValue,
  parseLocaleCookie,
  resolveLocale,
} from "./index";
import { en } from "./messages/en";
import { esES } from "./messages/es-ES";

const placeholders = (message: string) =>
  [...message.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("catalog completeness", () => {
  test("es-ES defines exactly the keys of en", () => {
    expect(Object.keys(esES).sort()).toEqual(Object.keys(en).sort());
  });

  test("every message keeps the same placeholders in both languages", () => {
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect({ key, placeholders: placeholders(esES[key]) }).toEqual({
        key,
        placeholders: placeholders(en[key]),
      });
    }
  });

  test("no message is empty and es-ES is actually translated", () => {
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(en[key].trim().length).toBeGreaterThan(0);
      expect(esES[key].trim().length).toBeGreaterThan(0);
    }
    const identical = Object.keys(en).filter(
      (key) => en[key as keyof typeof en] === esES[key as keyof typeof en],
    );
    // Brand names and the like may match; a mostly-untranslated catalog must not.
    expect(identical.length).toBeLessThan(Object.keys(en).length * 0.1);
  });
});

describe("translator", () => {
  test("interpolates named values", () => {
    const t = createTranslator("en");
    expect(t("common.greeting", { name: "Lucia" })).toBe("Hello, Lucia");
    expect(createTranslator("es-ES")("common.greeting", { name: "Lucia" })).toBe("Hola, Lucia");
  });

  test("selects the plural form for the locale", () => {
    const t = createTranslator("en");
    expect(t("booking.summary.services", { count: 1 })).toBe("1 service");
    expect(t("booking.summary.services", { count: 3 })).toBe("3 services");
    expect(createTranslator("es-ES")("booking.summary.services", { count: 2 })).toBe("2 servicios");
  });

  test("a missing interpolation value is left visible instead of crashing", () => {
    expect(createTranslator("en")("common.greeting")).toBe("Hello, {name}");
  });
});

describe("locale resolution", () => {
  test("defaults to Spanish", () => {
    expect(resolveLocale({})).toBe("es-ES");
  });

  test("the cookie wins over Accept-Language", () => {
    expect(resolveLocale({ cookie: `${LOCALE_COOKIE}=es-ES`, acceptLanguage: "en-US" })).toBe(
      "es-ES",
    );
    expect(resolveLocale({ cookie: `a=b; ${LOCALE_COOKIE}=en`, acceptLanguage: "es-ES" })).toBe(
      "en",
    );
  });

  test("an English browser gets English, any other one Spanish", () => {
    expect(resolveLocale({ acceptLanguage: "es-ES,es;q=0.9,en;q=0.8" })).toBe("es-ES");
    expect(resolveLocale({ acceptLanguage: "fr-FR,fr;q=0.9" })).toBe("es-ES");
    expect(resolveLocale({ acceptLanguage: "en-GB,en;q=0.9" })).toBe("en");
  });

  test("ignores an unsupported cookie value", () => {
    expect(parseLocaleCookie(`${LOCALE_COOKIE}=klingon`)).toBeUndefined();
    // Visitors who chose Spanish before Spain Spanish keep it.
    expect(parseLocaleCookie(`${LOCALE_COOKIE}=es-AR`)).toBe("es-ES");
  });

  test("builds a long-lived cookie scoped to the site", () => {
    const value = localeCookieValue("es-ES");
    expect(value).toContain(`${LOCALE_COOKIE}=es-ES`);
    expect(value).toContain("Path=/");
    expect(value).toContain("SameSite=Lax");
    expect(value).toContain("Max-Age=");
  });
});
