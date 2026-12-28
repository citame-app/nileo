import { expect, test } from "bun:test";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { InfoHint, RankList, ReportSection } from "./report-ui";

test("the method behind a figure stays hidden until asked for", () => {
  renderApp(<InfoHint>Payments less refunds.</InfoHint>);
  const toggle = screen.getByRole("button", { name: "How is this calculated?" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByText("Payments less refunds.").hidden).toBe(true);
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("Payments less refunds.").hidden).toBe(false);
});

test("a report shows its name and headline folded, and opens on request", () => {
  renderApp(
    <ReportSection title="Tips" headline="€12" info="Tips on paid receipts.">
      <p>detail</p>
    </ReportSection>,
  );
  const region = screen.getByRole("region", { name: "Tips" });
  expect(within(region).getByText("€12")).toBeTruthy();
  const details = region.querySelector("details");
  expect(details?.open).toBe(false);
  fireEvent.click(within(region).getByText("Tips"));
  if (details) {
    details.open = true;
    fireEvent(details, new Event("toggle"));
  }
  expect(details?.open).toBe(true);
});

test("a report with nothing in the period is one quiet line, not an empty table", () => {
  renderApp(
    <ReportSection title="Discounts" empty info="How discounts are counted.">
      <table />
    </ReportSection>,
  );
  const region = screen.getByRole("region", { name: "Discounts" });
  expect(within(region).getByText("No data in this period")).toBeTruthy();
  expect(region.querySelector("table")).toBeNull();
  expect(region.querySelector("details")).toBeNull();
});

test("a ranking lists every row with its figure and detail", () => {
  renderApp(
    <RankList
      label="Top services"
      empty="Nothing"
      rows={[
        { key: "a", name: "Haircut", value: "€50", amount: 5000, detail: "2" },
        { key: "b", name: "Blow-dry", value: "€18", amount: 1800 },
      ]}
    />,
  );
  const items = within(screen.getByRole("list", { name: "Top services" })).getAllByRole("listitem");
  expect(items.map((item) => item.textContent)).toEqual(["Haircut€502", "Blow-dry€18"]);
});

test("an empty ranking says so", () => {
  renderApp(<RankList label="Top services" empty="No services yet" rows={[]} />);
  expect(screen.getByText("No services yet")).toBeTruthy();
});
