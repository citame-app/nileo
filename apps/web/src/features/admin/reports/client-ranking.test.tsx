import { afterEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { ClientRanking } from "./client-ranking";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("ranks clients, switches the order and exports the same filters", async () => {
  const requests: URL[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    requests.push(url);
    const sort = url.searchParams.get("sort") ?? "spend";
    return Response.json({
      rows: [
        {
          rank: 1,
          clientId: "0198f5a0-7b1c-7000-8000-000000000301",
          name: "Lucía",
          visits: sort === "visits" ? 6 : 2,
          netCents: 18000,
          averageCents: 9000,
          lastVisit: "2026-11-20",
        },
      ],
      total: 1,
      page: 1,
      pageSize: 25,
      sort,
    });
  }) as unknown as typeof fetch;
  renderApp(
    <ClientRanking filters={{ from: "2026-11-01", to: "2026-11-30", staffId: undefined }} />,
    { locale: "es-ES" },
  );
  fireEvent.click(screen.getByText("Ranking de clientela"));
  const details = screen.getByText("Ranking de clientela").closest("details");
  if (details) {
    details.open = true;
    fireEvent(details, new Event("toggle"));
  }
  expect((await screen.findAllByText("Lucía")).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/180\s€/).length).toBeGreaterThan(0);
  expect(requests[0]?.pathname).toBe("/api/admin/reports/client-ranking");
  expect(requests[0]?.searchParams.get("sort")).toBe("spend");
  const link = screen.getByRole("link", { name: /Exportar ranking en CSV/ });
  expect(link.getAttribute("href")).toBe(
    "/api/admin/reports/client-ranking/export?from=2026-11-01&to=2026-11-30&sort=spend",
  );
  fireEvent.change(screen.getByLabelText("Ordenar por"), { target: { value: "visits" } });
  await waitFor(() => expect(requests.at(-1)?.searchParams.get("sort")).toBe("visits"));
  await waitFor(() =>
    expect(
      screen.getByRole("link", { name: /Exportar ranking en CSV/ }).getAttribute("href"),
    ).toContain("sort=visits"),
  );
});
