import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { InventoryExpiry } from "./inventory-expiry";

const originalFetch = globalThis.fetch;
const LOT = "01a24d33-2b93-7082-9c6d-5b15abe81f01";
const PRODUCT = "01a24d33-2b95-7727-a51b-d2b0f71239e1";
let requests: { url: string; body?: unknown }[];

const lot = {
  id: LOT,
  productId: PRODUCT,
  productName: "Tinte castaño",
  unitLabel: "tubos",
  code: "A-100",
  expiresOn: "2026-11-30",
  receivedQuantity: 6,
  quantity: 2,
  receiptId: null,
  createdAt: "2026-06-01T10:00:00.000Z",
};

beforeEach(() => {
  requests = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (init?.method === "POST") return Response.json({ id: PRODUCT });
    return Response.json({ lots: [lot], today: "2026-12-06", warningDays: 30, canManage: true });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("an expired lot is shown as expired and written off", async () => {
  renderApp(<InventoryExpiry canWrite />, { locale: "es-ES" });
  expect(await screen.findByText(/Caducó el/)).toBeTruthy();
  expect(screen.getByText(/Quedan 2 de 6 \(tubos\)/)).toBeTruthy();
  expect(requests[0]?.url).toContain("expiring=true");
  fireEvent.click(screen.getByRole("button", { name: "Dar de baja" }));
  expect((screen.getByLabelText("Motivo") as HTMLInputElement).value).toBe("Lote caducado");
  fireEvent.click(screen.getByRole("button", { name: "Retirar del stock" }));
  await waitFor(() =>
    expect(requests.find((request) => request.url.includes("/discard"))?.body).toMatchObject({
      quantity: 2,
      reason: "Lote caducado",
    }),
  );
});
