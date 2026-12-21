import { afterEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../test/render";
import { ThemePicker } from "./appearance";

const fetchBefore = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchBefore;
});

test("offers every theme, marks the current one and saves the choice", async () => {
  const sent: unknown[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    sent.push([init?.method, new URL(String(url), "http://localhost").pathname, init?.body]);
    return Response.json(JSON.parse(String(init?.body)));
  }) as unknown as typeof fetch;
  const chosen: string[] = [];
  renderApp(<ThemePicker themeId="citame" onChange={(id) => chosen.push(id)} />);

  expect(screen.getAllByRole("radio")).toHaveLength(10);
  expect(screen.getByRole("radio", { name: "Nileo" })).toBeChecked();
  fireEvent.click(screen.getByRole("radio", { name: "Midnight" }));
  // Selected at once, before the save answers.
  expect(screen.getByRole("radio", { name: "Midnight" })).toBeChecked();
  await waitFor(() => expect(chosen).toEqual(["medianoche"]));
  expect(sent).toEqual([["PUT", "/api/me/appearance", '{"themeId":"medianoche"}']]);
  // The page has not reloaded its session yet: the saved choice must stay selected meanwhile.
  expect(screen.getByRole("radio", { name: "Midnight" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "Nileo" })).not.toBeChecked();
});

test("arrows move between themes without saving; Enter applies the focused one", async () => {
  const sent: unknown[] = [];
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(init?.body);
    return Response.json(JSON.parse(String(init?.body)));
  }) as unknown as typeof fetch;
  const chosen: string[] = [];
  renderApp(<ThemePicker themeId="citame" onChange={(id) => chosen.push(id)} />);
  const current = screen.getByRole("radio", { name: "Nileo" });
  expect(current).toHaveAttribute("tabindex", "0");
  current.focus();
  fireEvent.keyDown(current, { key: "ArrowRight" });
  const next = screen.getAllByRole("radio")[1] as HTMLElement;
  expect(next).toHaveFocus();
  expect(next).toHaveAttribute("tabindex", "0");
  expect(sent).toEqual([]);
  fireEvent.keyDown(next, { key: "End" });
  const last = screen.getAllByRole("radio").at(-1) as HTMLElement;
  expect(last).toHaveFocus();
  fireEvent.keyDown(last, { key: "Enter" });
  await waitFor(() => expect(chosen).toHaveLength(1));
  expect(sent).toHaveLength(1);
});

test("a failed save keeps the current theme and says so", async () => {
  globalThis.fetch = mock(
    async () => new Response("{}", { status: 500 }),
  ) as unknown as typeof fetch;
  const chosen: string[] = [];
  renderApp(<ThemePicker themeId="citame" onChange={(id) => chosen.push(id)} />);
  fireEvent.click(screen.getByRole("radio", { name: "Sage" }));
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(chosen).toEqual([]);
  expect(screen.getByRole("radio", { name: "Nileo" })).toBeChecked();
});
