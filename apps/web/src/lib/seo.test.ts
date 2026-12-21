import { describe, expect, test } from "bun:test";
import { pageMeta } from "./seo";

describe("pageMeta", () => {
  const meta = pageMeta({
    title: "Book an appointment",
    description: "Choose your services and a time.",
    siteName: "Nileo",
    locale: "es-ES",
  });
  const find = (key: "name" | "property", value: string) =>
    meta.find((entry) => (entry as Record<string, string>)[key] === value) as
      | Record<string, string>
      | undefined;

  test("sets a title that carries the site name", () => {
    expect(meta.find((e) => "title" in e)).toEqual({
      title: "Book an appointment · Nileo",
    });
  });

  test("describes the page for search engines and social previews", () => {
    expect(find("name", "description")?.content).toBe("Choose your services and a time.");
    expect(find("property", "og:title")?.content).toBe("Book an appointment · Nileo");
    expect(find("property", "og:description")?.content).toBe("Choose your services and a time.");
    expect(find("property", "og:type")?.content).toBe("website");
    expect(find("property", "og:site_name")?.content).toBe("Nileo");
    expect(find("name", "twitter:card")?.content).toBe("summary");
  });

  test("declares the language as an underscore locale for Open Graph", () => {
    expect(find("property", "og:locale")?.content).toBe("es_ES");
  });

  test("the home page title is just the site name", () => {
    const home = pageMeta({
      title: "Nileo",
      description: "x",
      siteName: "Nileo",
      locale: "en",
    });
    expect(home.find((e) => "title" in e)).toEqual({ title: "Nileo" });
  });

  test("private pages can opt out of indexing", () => {
    const priv = pageMeta({
      title: "Account",
      description: "x",
      siteName: "S",
      locale: "en",
      noindex: true,
    });
    expect(priv.find((e) => (e as Record<string, string>).name === "robots")).toEqual({
      name: "robots",
      content: "noindex, nofollow",
    });
  });
});
