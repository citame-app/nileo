import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { ReportCatalog } from "./catalog";

const realMatchMedia = window.matchMedia;
let phone: boolean;
beforeEach(() => {
  phone = false;
  window.matchMedia = ((query: string) => ({
    matches: phone && query.includes("max-width"),
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  window.matchMedia = realMatchMedia;
  localStorage.clear();
});

const everything = { commerce: true, manageCash: true, readInventory: true };

test("the index opens by itself and lists every report, also the ones on other pages", () => {
  const onOpen = mock();
  renderApp(
    <ReportCatalog
      sections={["overview", "clients", "financial"]}
      access={everything}
      onOpen={onOpen}
    />,
  );
  expect(screen.getByRole("group")).toHaveAttribute("open");
  fireEvent.click(screen.getByRole("button", { name: "Income by professional and method" }));
  expect(onOpen).toHaveBeenCalledWith("financial", "report-staff-methods");
  const other = within(screen.getByRole("region", { name: "Team, cash and stock" }));
  expect(other.getByRole("link", { name: "Commissions" })).toBeVisible();
  expect(other.getByRole("link", { name: "Cash register" })).toBeVisible();
  expect(other.getByRole("link", { name: "Stock and value" })).toBeVisible();
});

test("reports on other pages follow the viewer's permissions", () => {
  renderApp(
    <ReportCatalog
      sections={["overview"]}
      access={{ commerce: false, manageCash: false, readInventory: false }}
      onOpen={() => {}}
    />,
  );
  expect(screen.queryByRole("region", { name: "Team, cash and stock" })).toBeNull();
});

test("closing the index is remembered on this device", () => {
  const view = renderApp(
    <ReportCatalog sections={["overview"]} access={everything} onOpen={() => {}} />,
  );
  const index = screen.getByRole<HTMLDetailsElement>("group");
  index.open = false;
  fireEvent(index, new Event("toggle"));
  view.unmount();
  renderApp(<ReportCatalog sections={["overview"]} access={everything} onOpen={() => {}} />);
  expect(screen.getByRole("group")).not.toHaveAttribute("open");
});

test("phones start with the index closed so the figures come first", () => {
  phone = true;
  renderApp(<ReportCatalog sections={["overview"]} access={everything} onOpen={() => {}} />);
  expect(screen.getByRole("group")).not.toHaveAttribute("open");
});
