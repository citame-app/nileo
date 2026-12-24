import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { LowStockAlertsPanel } from "./low-stock-alerts";

const originalFetch = globalThis.fetch;
let state: { enabled: boolean; canManage: boolean };
let bodies: unknown[];

beforeEach(() => {
  state = { enabled: true, canManage: true };
  bodies = [];
  globalThis.fetch = mock(async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { enabled: boolean };
      bodies.push(body);
      state = { ...state, enabled: body.enabled };
    }
    return Response.json(state);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("the owner turns the low-stock emails off", async () => {
  renderApp(<LowStockAlertsPanel />, { locale: "es-ES" });
  const toggle = (await screen.findByRole("switch", {
    name: /Enviar avisos de stock bajo por correo/,
  })) as HTMLInputElement;
  expect(toggle.checked).toBe(true);
  fireEvent.click(toggle);
  await waitFor(() => expect(bodies).toEqual([{ enabled: false }]));
  await waitFor(() => expect(toggle.checked).toBe(false));
});

test("managers see the setting without changing it", async () => {
  state = { enabled: true, canManage: false };
  renderApp(<LowStockAlertsPanel />, { locale: "es-ES" });
  const toggle = (await screen.findByRole("switch")) as HTMLInputElement;
  expect(toggle.disabled).toBe(true);
  expect(screen.getByText("Solo la propiedad del centro puede cambiar este ajuste.")).toBeTruthy();
});
