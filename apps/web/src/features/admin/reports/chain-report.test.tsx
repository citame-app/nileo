import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { ChainReport } from "./chain-report";

const originalFetch = globalThis.fetch;
const CENTRE = "01a24d33-2b93-7082-9c6d-5b15abe81f01";
let requests: { url: string; method: string; body?: unknown }[];

const summary = (salon: string, completed: number) => ({
  salon,
  timezone: "Europe/Madrid",
  from: "2026-12-01",
  to: "2026-12-07",
  appointments: completed + 1,
  byStatus: { booked: 1, completed, cancelled: 0, no_show: 0 },
  revenueCents: completed * 3000,
  netCollectedCents: completed * 3000,
  visitingClients: completed,
  noShowRate: 0,
  occupancyRate: 0.5,
  lowStockProducts: 1,
  topServices: [{ name: "Corte", count: completed, revenueCents: completed * 3000 }],
});

beforeEach(() => {
  requests = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === "POST" && url.endsWith("/sign-in"))
      return Response.json({
        ticket: "a".repeat(43),
        enterUrl: "https://centro2.example/api/chain/enter",
      });
    if (method === "POST")
      return Response.json(
        { error: { code: "validation_error", message: "The other centre did not answer" } },
        { status: 400 },
      );
    if (url.includes("/admin/chain/settlement"))
      return Response.json({
        from: "2026-12-01",
        to: "2026-12-07",
        timezone: "Europe/Madrid",
        centres: [
          {
            centreId: CENTRE,
            name: "Centro 2",
            owedToUsCents: 5000,
            owedToUsCount: 2,
            owedByUsCents: 2000,
            owedByUsCount: 1,
            netCents: 3000,
          },
        ],
        totals: { owedToUsCents: 5000, owedByUsCents: 2000, netCents: 3000 },
        reversing: 1,
      });
    if (url.includes("/admin/chain/centres"))
      return Response.json({
        centres: [
          {
            id: CENTRE,
            name: "Centro 2",
            url: "https://centro2.example",
            keyPrefix: "ctm_abcdefgh",
            scopes: ["chain:read", "chain:sign-in"],
            address: "Calle Mayor 2",
            showInBooking: true,
            createdAt: "2026-12-01T10:00:00.000Z",
            lastSeenAt: null,
            lastError: "rejected",
          },
        ],
      });
    return Response.json({
      from: "2026-12-01",
      to: "2026-12-07",
      centres: [
        {
          centreId: null,
          name: "Centro 1",
          url: null,
          summary: summary("Centro 1", 4),
          error: null,
        },
        {
          centreId: CENTRE,
          name: "Centro 2",
          url: "https://centro2.example",
          summary: null,
          error: "rejected",
        },
      ],
      totals: {
        centres: 1,
        appointments: 5,
        byStatus: { booked: 1, completed: 4, cancelled: 0, no_show: 0 },
        revenueCents: 12000,
        netCollectedCents: 12000,
        visitingClients: 4,
        noShowRate: 0,
        lowStockProducts: 1,
      },
    });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("the chain shows each centre, the totals and which centre refused its key", async () => {
  renderApp(
    <ChainReport range={{ from: "2026-12-01", to: "2026-12-07" }} onRangeChange={() => {}} />,
    {
      locale: "es-ES",
    },
  );
  expect(await screen.findByText("Han respondido 1 de 2 centros")).toBeTruthy();
  const table = screen.getAllByRole("table")[0] as HTMLElement;
  expect(within(table).getByText("Centro 1 (este centro)")).toBeTruthy();
  expect(within(table).getByText(/Ha rechazado la clave/)).toBeTruthy();
  expect(await within(table).findByRole("button", { name: "Entrar en Centro 2" })).toBeTruthy();
  expect(requests.some((request) => request.url.includes("overview?from=2026-12-01"))).toBe(true);
});

test("linking a centre that cannot be read explains what to check", async () => {
  renderApp(
    <ChainReport range={{ from: "2026-12-01", to: "2026-12-07" }} onRangeChange={() => {}} />,
    {
      locale: "es-ES",
    },
  );
  fireEvent.change(await screen.findByLabelText("Nombre"), { target: { value: "Centro 3" } });
  fireEvent.change(screen.getByLabelText("Dirección"), { target: { value: "centro3.example" } });
  fireEvent.change(screen.getByLabelText("Clave del otro centro"), {
    target: { value: "ctm_secret" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Vincular centro" }));
  expect(await screen.findByText(/No hemos podido leer ese centro/)).toBeTruthy();
  await waitFor(() =>
    expect(requests.find((request) => request.method === "POST")?.body).toEqual({
      name: "Centro 3",
      url: "centro3.example",
      apiKey: "ctm_secret",
    }),
  );
});

test("an owner signs in to another centre with a one-time pass", async () => {
  const submitted: { action: string; ticket: string }[] = [];
  const submit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function (this: HTMLFormElement) {
    const ticket = this.querySelector("input")?.value ?? "";
    submitted.push({ action: this.action, ticket });
  };
  try {
    renderApp(
      <ChainReport range={{ from: "2026-12-01", to: "2026-12-07" }} onRangeChange={() => {}} />,
      { locale: "es-ES" },
    );
    expect(await screen.findByText(/Permite: .*Dejar que la propiedad/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Entrar en Centro 2" }));
    await waitFor(() =>
      expect(submitted).toEqual([
        { action: "https://centro2.example/api/chain/enter", ticket: "a".repeat(43) },
      ]),
    );
  } finally {
    HTMLFormElement.prototype.submit = submit;
  }
});

test("the settlement shows what each centre owes for balances spent in the other", async () => {
  renderApp(
    <ChainReport range={{ from: "2026-12-01", to: "2026-12-07" }} onRangeChange={() => {}} />,
    {
      locale: "es-ES",
    },
  );
  const table = await screen.findByRole("region", { name: "Liquidación entre centros" });
  expect(within(table).getByText("2 cobros")).toBeTruthy();
  expect(within(table).getAllByText(/^\+30\s€$/).length).toBe(2);
  expect(
    within(table).getByText("1 devolución espera a que el otro centro recupere el saldo."),
  ).toBeTruthy();
});
