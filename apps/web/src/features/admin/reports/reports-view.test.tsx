import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ReportSummary } from "@sob/contracts";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { clientGroupReportCsv, clientReportCsv } from "./client-report";
import { reportToCsv } from "./logic";
import { ReportsView } from "./reports-view";

const ANA = "0198f5a0-7b1c-7000-8000-000000000201";
const realFetch = globalThis.fetch;
const NOW = new Date("2026-03-18T15:00:00.000Z");
const clientReport = {
  from: "2026-02-17",
  to: "2026-03-18",
  totals: { newClients: 3, returningClients: 2 },
  rows: [{ date: "2026-03-09", newClients: 3, returningClients: 2 }],
  groups: [
    { name: "vip", clients: 2 },
    { name: "=group", clients: 1 },
  ],
  frequency: { one: 2, two: 0, threeOrMore: 3 },
  topCollections: [{ clientId: ANA, name: "=example, customer", netCents: 9500 }],
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const slice = (completed: number, noShow: number, revenueCents: number) => ({
  appointments: completed + noShow,
  byStatus: { booked: 0, completed, cancelled: 0, no_show: noShow },
  revenueCents,
});

let report: ReportSummary;
let previousReport: ReportSummary | undefined;
let urls: string[];
const trend = {
  timezone: "America/Argentina/Buenos_Aires",
  months: Array.from({ length: 12 }, (_, i) => ({
    month: `2025-${String(i + 1).padStart(2, "0")}`,
    appointments: i,
    completed: i,
    netCollectedCents: i * 1000,
  })).map((m, i) => (i === 11 ? { ...m, month: "2026-03" } : m)),
  forecast: {
    month: "2026-03",
    appointments: 40,
    netCollectedCents: 123_400,
    bookedValueCents: 100_000,
    pendingPriceAppointments: 2,
  },
};
beforeEach(() => {
  urls = [];
  previousReport = undefined;
  report = {
    from: "2026-02-17",
    to: "2026-03-18",
    timezone: "America/Argentina/Buenos_Aires",
    staffId: null,
    totals: { ...slice(2, 1, 2_500_000), noShowRate: 1 / 3 },
    series: [
      { date: "2026-03-09", ...slice(1, 1, 1_500_000) },
      { date: "2026-03-10", ...slice(1, 0, 1_000_000) },
    ],
    topServices: [{ serviceId: null, name: "Haircut", count: 2, revenueCents: 2_500_000 }],
    perStaff: [{ staffId: ANA, displayName: "Ana", ...slice(2, 1, 2_500_000), noShowRate: 1 / 3 }],
    appointmentBreakdown: {
      hour: [{ key: "09:00", label: "09:00", ...slice(2, 1, 0) }],
      service: [{ key: "haircut", label: "Haircut", ...slice(2, 1, 0) }],
      category: [{ key: "hair", label: "Hair", ...slice(2, 1, 0) }],
      addon: [],
    },
  };
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = new URL(String(input), "http://localhost");
    urls.push(url.pathname + url.search);
    if (url.pathname === "/api/admin/reports/summary")
      return json(
        url.searchParams.get("from") === "2026-01-18" && previousReport ? previousReport : report,
      );
    if (url.pathname === "/api/admin/reports/trend") return json(trend);
    if (url.pathname === "/api/admin/reports/clients") return json(clientReport);
    if (url.pathname === "/api/admin/reports/outcomes")
      return json({
        timezone: report.timezone,
        total: 1,
        page: 1,
        pageSize: 25,
        rows: [
          {
            id: ANA,
            startsAt: "2026-03-09T13:00:00.000000Z",
            endsAt: "2026-03-09T14:00:00.000000Z",
            client: "Example client",
            staff: "Ana",
            services: ["Haircut"],
          },
        ],
      });
    if (url.pathname === "/api/admin/staff")
      return json({
        staff: [{ id: ANA, displayName: "Ana", active: true, userId: null, serviceIds: [] }],
      });
    return json({}, 404);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const open = (
  search = { preset: "last30" } as Parameters<typeof ReportsView>[0]["search"],
  onSearchChange: (s: typeof search) => void = () => {},
  role: "owner" | "staff" = "owner",
) =>
  renderApp(
    <ReportsView
      search={search}
      onSearchChange={onSearchChange}
      role={role}
      now={NOW}
      showBusinessOverview={role === "owner"}
    />,
  );

describe("ReportsView", () => {
  test("compares each figure with the previous period and shows the 12-month forecast", async () => {
    previousReport = {
      ...report,
      from: "2026-01-18",
      to: "2026-02-16",
      totals: { ...slice(1, 1, 1_000_000), noShowRate: 0.5 },
    };
    open();
    const tiles = await screen.findByRole("group", { name: "Summary" });
    // The arrow and the figure are in sight; "vs previous period" is read out, not printed.
    await waitFor(() => expect(tiles).toHaveTextContent("+50% vs previous period"));
    // Completed 1 -> 2 and revenue 10 000 -> 25 000.
    expect(tiles).toHaveTextContent("+100% vs previous period");
    expect(tiles).toHaveTextContent("+150% vs previous period");
    // No-shows 50% -> 33%: a falling rate is good news, so it is green although it goes down.
    const noShows = within(tiles).getByText("No-show rate").parentElement;
    expect(noShows?.querySelector(".text-success-fg")).toHaveTextContent(/33%/);
    expect(await screen.findByText("Last 12 months")).toBeVisible();
    expect(
      screen.getByText(
        /Forecast for Mar 2026: 40 appointments and €.?1,234.*2 booked appointments without a final price are left out\./,
      ),
    ).toBeVisible();
    expect(urls).toContain("/api/admin/reports/trend");
  });

  test("shows the team's planned and reserved minutes in a sortable table", async () => {
    const [member] = report.perStaff;
    if (!member) throw new Error("Missing staff fixture");
    member.occupancy = {
      scheduledMinutes: 240,
      blockedMinutes: 30,
      reservedMinutes: 45,
      completedMinutes: 150,
      noShowMinutes: 60,
      occupancyRate: 0.2143,
    };
    open();
    const table = await screen.findByRole("table", { name: "Team occupancy" });
    const row = within(table).getByRole("row", { name: /Ana/ });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual(["Ana", "240", "30", "45", "150", "60", "21%"]);
    const reserved = within(table).getByRole("columnheader", { name: "Reserved in shift" });
    fireEvent.click(within(reserved).getByRole("button"));
    expect(reserved).toHaveAttribute("aria-sort", "ascending");
  });

  test("shows scheduled capacity and allows export even without appointments", async () => {
    const [member] = report.perStaff;
    if (!member) throw new Error("Missing staff fixture");
    report.totals = { ...slice(0, 0, 0), noShowRate: null };
    member.occupancy = {
      scheduledMinutes: 540,
      blockedMinutes: 60,
      reservedMinutes: 0,
      completedMinutes: 0,
      noShowMinutes: 0,
      occupancyRate: 0,
    };
    open();
    const table = await screen.findByRole("table", { name: "Team occupancy" });
    // Folded until opened, with the overall rate in sight.
    const card = screen.getByRole("region", { name: "Team occupancy" });
    expect(card.querySelector("summary")).toHaveTextContent("0%");
    expect(within(table).getByRole("cell", { name: "0%" })).not.toBeVisible();
    fireEvent.click(within(card).getByRole("heading", { name: "Team occupancy" }));
    expect(within(table).getByRole("cell", { name: "0%" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Export CSV" })).toBeEnabled();
  });

  test("distinguishes an unknown imported price from a free service", async () => {
    report.totals.unpricedServices = 1;
    report.topServices = [
      { serviceId: null, name: "Imported care", count: 1, revenueCents: 0, unpricedServices: 1 },
      { serviceId: ANA, name: "Free care", count: 1, revenueCents: 0 },
    ];
    open();
    const tiles = await screen.findByRole("group", { name: "Summary" });
    expect(within(tiles).getByText("1 awaiting a price")).toBeVisible();
    const list = screen.getByRole("list", { name: "Top services" });
    const [imported, free] = within(list).getAllByRole("listitem");
    expect(imported).toHaveTextContent("Imported care");
    expect(within(imported!).getByText("Price pending")).toBeVisible();
    expect(free).toHaveTextContent("Free care");
    expect(within(free!).getByText(/^€\s*0$/)).toBeVisible();
  });

  test("shows and exports unique client counts for the selected period and team member", async () => {
    renderApp(
      <ReportsView
        search={{ preset: "last30", staff: ANA, currency: "EUR" }}
        onSearchChange={() => {}}
        role="owner"
        now={NOW}
        showClients
      />,
    );
    const table = await screen.findByRole("table", { name: "New and returning clients by day" });
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(2);
    expect(
      within(rows[1]!)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual(["3", "2"]);
    expect(urls.filter((url) => url.startsWith("/api/admin/reports/"))).toEqual([
      `/api/admin/reports/clients?from=2026-02-17&to=2026-03-18&staffId=${ANA}`,
    ]);
    expect(screen.getByRole("button", { name: "Export CSV" })).toBeEnabled();
    const groups = screen.getByRole("list", { name: "Clients by group" });
    expect(within(groups).getAllByRole("listitem")[0]).toHaveTextContent("vip2");
    expect(screen.getByRole("button", { name: "Export groups CSV" })).toBeEnabled();
    expect(clientGroupReportCsv(clientReport.groups)).toBe(
      "group,clients\r\nvip,2\r\n'=group,1\r\n",
    );
    expect(clientReportCsv(clientReport)).toBe(
      "date,new_clients,returning_clients\r\n2026-03-09,3,2\r\n",
    );
    const frequency = screen.getByRole("list", { name: "Clients by visit frequency" });
    expect(within(frequency).getAllByRole("listitem")[2]).toHaveTextContent("3 or more visits3");
    // Two or more visits: the clients who came back.
    expect(screen.getByText("Came back (2+ visits)").nextElementSibling).toHaveTextContent("3");
    function checkFilename(this: HTMLAnchorElement) {
      expect(this.download).toBe("client-frequency-2026-02-17-2026-03-18.csv");
    }
    const click = spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(checkFilename);
    const blobs: Blob[] = [];
    const createUrl = spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      if (blob instanceof Blob) blobs.push(blob);
      return "blob:frequency";
    });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Export visit frequency CSV" }));
      expect(click).toHaveBeenCalledTimes(1);
      expect(await blobs[0]?.text()).toBe(
        "visit_frequency,clients\r\none,2\r\ntwo,0\r\nthreeOrMore,3\r\n",
      );
    } finally {
      click.mockRestore();
      createUrl.mockRestore();
    }
    const collections = screen.getByRole("list", { name: "Top 10 clients by net collections" });
    expect(within(collections).getByRole("listitem")).toHaveTextContent("=example, customer€95");
    const collectionsClick = spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
      function checkFilename(this: HTMLAnchorElement) {
        expect(this.download).toBe("client-net-collections-2026-02-17-2026-03-18.csv");
      },
    );
    const collectionsUrl = spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      if (blob instanceof Blob) blobs.push(blob);
      return "blob:collections";
    });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Export net collections CSV" }));
      expect(collectionsClick).toHaveBeenCalledTimes(1);
      expect(await blobs[1]?.text()).toBe(
        'client,net_cents,currency\r\n"\'=example, customer",9500,EUR\r\n',
      );
    } finally {
      collectionsClick.mockRestore();
      collectionsUrl.mockRestore();
    }
  });

  test("asks for the preset range in salon-local dates", async () => {
    open();
    await screen.findByRole("group", { name: "Summary" });
    expect(urls.find((u) => u.startsWith("/api/admin/reports"))).toBe(
      "/api/admin/reports/summary?from=2026-02-17&to=2026-03-18&businessOverview=1",
    );
  });

  test("displays the combined overview and explains the report data scopes", async () => {
    report.businessOverview = {
      visitingClients: 12,
      occupancyRate: 0.7,
      netCollectedCents: -15000,
      lowStockProducts: 6,
    };
    open();
    const summary = within(await screen.findByRole("group", { name: "Summary" }));
    expect(summary.getByText("Clients served").parentElement?.textContent).toContain("12");
    expect(summary.getByText("Planned occupancy").parentElement?.textContent).toContain("70%");
    expect(summary.getByText("Net collected").parentElement?.textContent).toContain("-€150");
    expect(summary.getByText("Products low in stock").parentElement?.textContent).toContain("6");
    // The method behind each figure is not printed under it.
    expect(summary.queryByText("Current stock across the centre")).toBeNull();
  });

  test("operational reports never display financial overview data without access", async () => {
    report.businessOverview = {
      visitingClients: 12,
      occupancyRate: 0.7,
      netCollectedCents: 12345,
      lowStockProducts: 6,
    };
    open(undefined, undefined, "staff");
    await screen.findByRole("group", { name: "Summary" });
    expect(screen.queryByText("Net collected")).toBeNull();
    expect(urls.find((url) => url.startsWith("/api/admin/reports/summary"))).not.toContain(
      "businessOverview",
    );
  });

  test("summary tiles show the exact numbers", async () => {
    open();
    const tiles = await screen.findByRole("group", { name: "Summary" });
    expect(within(tiles).getByText("Appointments").nextElementSibling).toHaveTextContent("3");
    expect(within(tiles).getByText("Completed").nextElementSibling).toHaveTextContent("2");
    expect(
      within(tiles).getByText("Billed (completed appointments)").nextElementSibling,
    ).toHaveTextContent(/25,000|25\.000/);
    expect(within(tiles).getByText("No-show rate").nextElementSibling).toHaveTextContent("33%");
  });

  test("every chart has a text summary and a data table alternative", async () => {
    open();
    const figure = await screen.findByRole("figure", { name: "Revenue per day" });
    expect(within(figure).getByText(/from completed appointments between/)).toBeInTheDocument();
    fireEvent.click(within(figure).getByRole("button", { name: "Show data table" }));
    const table = within(figure).getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(within(table).getByText(/15,000|15\.000/)).toBeInTheDocument();
  });

  test("top services and the team are ranked lists with their figures", async () => {
    open();
    const top = await screen.findByRole("list", { name: "Top services" });
    expect(within(top).getByText("Haircut")).toBeVisible();
    const staff = screen.getByRole("list", { name: "By team member" });
    expect(within(staff).getByText("Ana")).toBeVisible();
    expect(within(staff).getByText(/33% no-shows/)).toBeVisible();
  });

  test("switches appointment breakdowns and shows an empty add-on group", async () => {
    open();
    const table = await screen.findByRole("table", { name: "Appointment breakdown" });
    expect(within(table).getByText("09:00")).toBeInTheDocument();
    const group = screen.getByRole("combobox", { name: "Group by" });
    fireEvent.change(group, { target: { value: "service" } });
    expect(within(table).getByText("Haircut")).toBeInTheDocument();
    fireEvent.change(group, { target: { value: "category" } });
    expect(within(table).getByText("Hair")).toBeInTheDocument();
    fireEvent.change(group, { target: { value: "addon" } });
    expect(screen.getByText("No appointments in this breakdown.")).toBeInTheDocument();
  });

  test("shows the booking promotion and its appointment outcomes", async () => {
    report.promotionBreakdown = [
      { key: "march", label: "March offer (MARCH10)", ...slice(2, 1, 0) },
    ];
    open();
    const table = await screen.findByRole("table", { name: "Appointment breakdown" });
    const group = screen.getByRole("combobox", { name: "Group by" });
    fireEvent.change(group, { target: { value: "promotion" } });
    expect(
      within(table).getByRole("columnheader", { name: "Booking promotion" }),
    ).toBeInTheDocument();
    const row = within(table).getByRole("row", { name: /March offer/ });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual(["March offer (MARCH10)", "3", "0", "2", "0", "1"]);
    expect(reportToCsv(report)).toContain("promotion,March offer (MARCH10),3,0,2,0,1\r\n");
  });

  test("loads a detailed outcome only when expanded and downloads the selected status", async () => {
    open({ preset: "last30", staff: ANA });
    const heading = await screen.findByText("Cancellations and no-shows");
    expect(urls.some((url) => url.includes("/reports/outcomes"))).toBe(false);
    const panel = heading.closest("details");
    if (!panel) throw Error("Missing outcomes panel");
    await act(async () => {
      panel.open = true;
      fireEvent(panel, new Event("toggle"));
    });
    await screen.findByRole("table", { name: "Cancellations" });
    fireEvent.change(screen.getByLabelText("Appointment outcome"), {
      target: { value: "no_show" },
    });
    await screen.findByRole("table", { name: "No-shows" });
    const link = screen.getByRole("link", { name: "Export no-shows CSV" });
    expect(new URL((link as HTMLAnchorElement).href).searchParams.get("staffId")).toBe(ANA);
    expect(new URL((link as HTMLAnchorElement).href).searchParams.get("status")).toBe("no_show");
  });

  test("presets and custom ranges go through the URL state", async () => {
    const onSearchChange = mock();
    open({ preset: "last30" }, onSearchChange);
    await screen.findByRole("group", { name: "Summary" });
    fireEvent.click(screen.getByRole("radio", { name: "This month" }));
    expect(onSearchChange).toHaveBeenLastCalledWith({ preset: "thisMonth" });
    fireEvent.click(screen.getByRole("radio", { name: "Custom" }));
    expect(onSearchChange).toHaveBeenLastCalledWith({
      preset: "custom",
      from: "2026-02-17",
      to: "2026-03-18",
    });
  });

  test("an invalid custom range is explained and not requested", async () => {
    open({ preset: "custom", from: "2026-03-10", to: "2026-03-01" });
    expect(
      await screen.findByText("The end date must not be before the start date"),
    ).toBeInTheDocument();
    expect(urls.some((u) => u.startsWith("/api/admin/reports"))).toBe(false);
  });

  test("the team filter is for the owner only", async () => {
    const { unmount } = open();
    expect(await screen.findByLabelText("Team member")).toBeInTheDocument();
    unmount();
    open({ preset: "last30" }, () => {}, "staff");
    await screen.findByRole("group", { name: "Summary" });
    expect(screen.queryByLabelText("Team member")).toBeNull();
  });

  test("exporting downloads the visible data as CSV", async () => {
    const created: Blob[] = [];
    const realCreate = URL.createObjectURL;
    URL.createObjectURL = ((blob: Blob) => {
      created.push(blob);
      return "blob:x";
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = () => {};
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(await created[0]?.text()).toStartWith(
      "date,appointments,booked,completed,cancelled,no_show,revenue\r\n2026-03-09,2,0,1,0,1,15000.00",
    );
    expect(await created[0]?.text()).toContain(
      "group,label,appointments,booked,completed,cancelled,no_show\r\nhour,09:00,3,0,2,0,1",
    );
    URL.createObjectURL = realCreate;
  });

  test("an empty period is a clear empty state and the export is disabled", async () => {
    const [member] = report.perStaff;
    if (!member) throw new Error("Missing staff fixture");
    report = {
      ...report,
      totals: { ...slice(0, 0, 0), noShowRate: null },
      series: [],
      topServices: [],
      perStaff: [
        {
          ...member,
          ...slice(0, 0, 0),
          noShowRate: null,
          occupancy: {
            scheduledMinutes: 0,
            blockedMinutes: 0,
            reservedMinutes: 0,
            completedMinutes: 0,
            noShowMinutes: 0,
            occupancyRate: null,
          },
        },
      ],
    };
    open();
    expect(await screen.findByText("No appointments in this period")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Team occupancy" })).toBeNull();
    expect(screen.getByRole("button", { name: "Export CSV" })).toBeDisabled();
  });
});
