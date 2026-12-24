import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { ChainClientFinder, ChainClientPanel } from "./chain-clients";

const originalFetch = globalThis.fetch;
const CENTRE = "01a24d33-2b93-7082-9c6d-5b15abe81f01";
const REF = "01a24d33-2b95-7727-a51b-d2b0f71239e1";
const COPY = "01a24d33-2b95-7727-a51b-d2b0f71239e2";
let requests: { url: string; method: string; body?: unknown }[];
let centres: { id: string; name: string }[];

const marta = {
  ref: REF,
  name: "Marta",
  phone: "+34600112233",
  email: null,
  birthday: null,
  visits: 3,
  lastVisit: "2026-11-20",
  upcoming: [{ startsAt: "2026-12-15T09:00:00.000Z", services: ["Corte"] }],
  history: [{ date: "2026-11-20", services: ["Corte", "Peinado"], staff: "Ana" }],
  passes: [{ name: "Bono 5 cortes", availableUses: 2, endsAt: null }],
  points: 120,
};

beforeEach(() => {
  requests = [];
  centres = [{ id: CENTRE, name: "Centro 2" }];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/clients/centres")) return Response.json({ centres });
    if (url.endsWith("/clients/search"))
      return Response.json({
        centres: [{ centreId: CENTRE, centreName: "Centro 2", clients: [marta], error: null }],
      });
    return Response.json(
      {
        id: COPY,
        name: "Marta",
        phone: "+34600112233",
        email: null,
        notes: null,
        createdAt: "2026-12-06T10:00:00.000Z",
        updatedAt: "2026-12-06T10:00:00.000Z",
        appointmentCount: 0,
        lastVisitAt: null,
      },
      { status: 201 },
    );
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a client's profile shows what the other centres know, only when asked", async () => {
  renderApp(<ChainClientPanel phone="+34600112233" email={null} />, { locale: "es-ES" });
  fireEvent.click(await screen.findByRole("button", { name: "Buscar en la cadena" }));
  expect(
    await screen.findByText("3 visitas · Última visita: vie, 20 nov 2026 · 120 puntos"),
  ).toBeTruthy();
  expect(screen.getByText("Bono 5 cortes: quedan 2")).toBeTruthy();
  expect(requests.find((request) => request.url.endsWith("/clients/search"))?.body).toEqual({
    phone: "+34600112233",
  });
});

test("outside a chain the profile shows nothing", async () => {
  centres = [];
  const { container } = renderApp(<ChainClientPanel phone="+34600112233" email={null} />);
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(container.textContent).toBe("");
});

test("a client of another centre is copied here and opened", async () => {
  const opened = mock((_id: string) => {});
  renderApp(<ChainClientFinder initial="600 11 22 33" canImport onImported={opened} />, {
    locale: "es-ES",
  });
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Copiar la ficha de Marta de Centro 2 a este centro",
    }),
  );
  await waitFor(() => expect(opened).toHaveBeenCalledWith(COPY));
  const copy = requests.find((request) => request.url.endsWith("/clients/import"));
  expect(copy?.body).toMatchObject({ centreId: CENTRE, ref: REF });
});
