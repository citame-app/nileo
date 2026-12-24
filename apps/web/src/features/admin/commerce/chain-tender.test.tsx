import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { ChainTender } from "./chain-tender";

const originalFetch = globalThis.fetch;
const CENTRE = "01a24d33-2b93-7082-9c6d-5b15abe81f01";
const CHECKOUT = "01a24d33-2b95-7727-a51b-d2b0f71239e1";
const CLIENT = "01a24d33-2b95-7727-a51b-d2b0f71239e2";
const REF = "01a24d33-2b95-7727-a51b-d2b0f71239e3";
const PASS = "01a24d33-2b95-7727-a51b-d2b0f71239e4";
const CODE = "SOB-1234-5678-9ABC-DEF0-1234-5678";
let requests: { url: string; method: string; body?: unknown }[];
let outcome: Record<string, unknown>;

beforeEach(() => {
  requests = [];
  outcome = { status: "redeemed", valueCents: 2000, lastError: null };
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/redeem/centres"))
      return Response.json({ centres: [{ id: CENTRE, name: "Centro 2" }] });
    if (url.includes(`/admin/clients/${CLIENT}`))
      return Response.json({
        client: {
          id: CLIENT,
          name: "Marta",
          phone: "+34600112233",
          email: null,
          notes: null,
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-01T10:00:00.000Z",
          appointmentCount: 0,
          lastVisitAt: null,
        },
        appointments: [],
      });
    if (url.endsWith("/clients/search"))
      return Response.json({
        centres: [
          {
            centreId: CENTRE,
            centreName: "Centro 2",
            error: null,
            clients: [
              {
                ref: REF,
                name: "Marta",
                phone: "+34600112233",
                email: null,
                birthday: null,
                visits: 2,
                lastVisit: null,
                upcoming: [],
                history: [],
                passes: [{ ref: PASS, name: "Bono 5 cortes", availableUses: 3, endsAt: null }],
                points: 120,
                pointsValueCents: 1200,
              },
            ],
          },
        ],
      });
    return Response.json(
      {
        id: crypto.randomUUID(),
        centreId: CENTRE,
        centreName: "Centro 2",
        checkoutId: CHECKOUT,
        paymentId: outcome.status === "redeemed" ? crypto.randomUUID() : null,
        kind: "gift_card",
        label: "5678",
        requestedCents: 2000,
        createdAt: "2026-12-06T10:00:00.000Z",
        ...outcome,
      },
      { status: 201 },
    );
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const paid = () => requests.find((request) => request.url.endsWith("/admin/chain/payments"))?.body;

test("a gift card of another centre pays the receipt", async () => {
  renderApp(<ChainTender checkoutId={CHECKOUT} clientId={null} payableCents={2000} />, {
    locale: "es-ES",
  });
  fireEvent.change(await screen.findByLabelText("Código de la tarjeta regalo de Centro 2"), {
    target: { value: CODE },
  });
  fireEvent.click(screen.getByRole("button", { name: "Canjear tarjeta regalo" }));
  await waitFor(() =>
    expect(paid()).toMatchObject({
      kind: "gift_card",
      code: CODE,
      centreId: CENTRE,
      checkoutId: CHECKOUT,
      amountCents: 2000,
    }),
  );
});

test("a pass or the points of the client in the other centre pay the receipt", async () => {
  renderApp(<ChainTender checkoutId={CHECKOUT} clientId={CLIENT} payableCents={3000} />, {
    locale: "es-ES",
  });
  fireEvent.click(await screen.findByRole("button", { name: "Buscar bonos y puntos en Centro 2" }));
  expect(await screen.findByRole("button", { name: /Usar 120 puntos/ })).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Usar 1 sesión de Bono 5 cortes (quedan 3)" }),
  );
  await waitFor(() =>
    expect(paid()).toMatchObject({
      kind: "pass",
      clientRef: REF,
      passRef: PASS,
      amountCents: 3000,
    }),
  );
});

test("a centre that does not answer is explained, and nothing is charged", async () => {
  outcome = { status: "reversing", valueCents: null, lastError: "unreachable" };
  renderApp(<ChainTender checkoutId={CHECKOUT} clientId={null} payableCents={2000} />, {
    locale: "es-ES",
  });
  fireEvent.change(await screen.findByLabelText("Código de la tarjeta regalo de Centro 2"), {
    target: { value: CODE },
  });
  fireEvent.click(screen.getByRole("button", { name: "Canjear tarjeta regalo" }));
  expect(
    await screen.findByText(
      "Centro 2 no ha respondido. No se ha cobrado nada; si llegó a descontar el saldo, se le devolverá.",
    ),
  ).toBeTruthy();
});
