import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { HomeVisitZone } from "@sob/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { HomeVisitZonesPanel } from "./home-visit-zones";

const originalFetch = globalThis.fetch;
let zones: HomeVisitZone[];
let bodies: unknown[];

beforeEach(() => {
  zones = [];
  bodies = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      zones = [{ id: "0198f5a0-7b1c-7000-8000-000000000901", sortOrder: 0, ...body }];
    }
    return Response.json({ zones, canManage: true }, { status: method === "POST" ? 201 : 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("the owner adds a travel zone by postcode", async () => {
  renderApp(<HomeVisitZonesPanel />, { locale: "es-ES" });
  expect(await screen.findByText(/Todavía no hay zonas/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Añadir zona" }));
  fireEvent.change(screen.getByLabelText("Nombre de la zona"), { target: { value: "Centro" } });
  fireEvent.change(screen.getByLabelText("Códigos postales"), { target: { value: "28013, 1" } });
  expect(screen.getByText("Usa de 2 a 5 cifras en cada código postal.")).toBeTruthy();
  const save = screen.getByRole("button", { name: "Guardar zona" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Códigos postales"), {
    target: { value: "28013, 2801" },
  });
  fireEvent.change(screen.getByLabelText("Precio del desplazamiento (€)"), {
    target: { value: "15" },
  });
  fireEvent.click(save);
  await waitFor(() => expect(bodies).toHaveLength(1));
  expect(bodies[0]).toEqual({
    name: "Centro",
    postcodes: ["28013", "2801"],
    feeCents: 1500,
    travelMinutes: 30,
    active: true,
  });
  expect(await screen.findByText(/30 min por trayecto · 28013, 2801/)).toBeTruthy();
});
