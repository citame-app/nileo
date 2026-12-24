import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { screen } from "@testing-library/react";
import { renderApp } from "../../../test/render";
import { ChainCentres } from "./chain-centres";

const originalFetch = globalThis.fetch;
let centres: { name: string; address: string | null; bookingUrl: string }[];

beforeEach(() => {
  centres = [];
  globalThis.fetch = mock(async () => Response.json({ centres })) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a centre of a chain offers the other centres", async () => {
  centres = [
    { name: "Centro 2", address: "Calle Mayor 2, Madrid", bookingUrl: "https://s2.example/book" },
  ];
  renderApp(<ChainCentres salonName="Centro 1" />, { locale: "es-ES" });
  expect(await screen.findByText("Estás reservando en Centro 1")).toBeTruthy();
  const link = screen.getByRole("link", { name: /Reservar en Centro 2/ });
  expect(link.getAttribute("href")).toBe("https://s2.example/book");
  expect(screen.getByText("Calle Mayor 2, Madrid")).toBeTruthy();
});

test("a centre on its own shows nothing", async () => {
  const { container } = renderApp(<ChainCentres salonName="Centro 1" />, { locale: "es-ES" });
  await Bun.sleep(20);
  expect(container.querySelector("details")).toBeNull();
});
