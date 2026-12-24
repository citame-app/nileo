import { afterEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { Integrations } from "./integrations";

const fetchBefore = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchBefore;
});

const key = {
  id: "01965683-0000-7000-8000-000000000001",
  name: "Centralita",
  prefix: "ctm_abcdefgh",
  scopes: ["catalog:read", "bookings:write"],
  createdAt: "2026-03-02T12:00:00.000Z",
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
};

function serve() {
  const sent: { method: string; path: string; body?: unknown }[] = [];
  let keys: unknown[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(url), "http://localhost").pathname;
    if (method !== "GET")
      sent.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path.endsWith("/booking-access"))
      return Response.json({
        revision: 0,
        enabled: false,
        siteKey: "",
        hasSecret: false,
        origins: [],
        serverOrigins: [],
        fromEnvironment: true,
      });
    if (path.endsWith("/payment-gateways"))
      return Response.json({
        revision: 0,
        active: "none",
        providers: ["stripe", "redsys", "addon"].map((provider) => ({
          provider,
          source: "none",
          environment: null,
          notificationUrl: "https://example.com/api/payments/" + provider + "/notify",
        })),
      });
    if (method === "POST") {
      keys = [key];
      return Response.json({ ...key, secret: "ctm_only-shown-once" }, { status: 201 });
    }
    if (method === "DELETE") {
      keys = [{ ...key, revokedAt: "2026-03-02T13:00:00.000Z" }];
      return new Response(null, { status: 204 });
    }
    return Response.json({ keys });
  }) as unknown as typeof fetch;
  return sent;
}

test("creates a key with the chosen permissions and shows its secret once", async () => {
  const sent = serve();
  renderApp(<Integrations />);
  fireEvent.input(await screen.findByLabelText("Key name"), { target: { value: "Centralita" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Look up a caller's appointments" }));
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));

  expect(await screen.findByDisplayValue("ctm_only-shown-once")).toBeInTheDocument();
  expect(sent).toEqual([
    {
      method: "POST",
      path: "/api/admin/api-keys",
      body: { name: "Centralita", scopes: ["catalog:read", "bookings:read", "bookings:write"] },
    },
  ]);
  fireEvent.click(screen.getByRole("button", { name: "I have saved it" }));
  expect(screen.queryByDisplayValue("ctm_only-shown-once")).not.toBeInTheDocument();
});

test("revoking asks first", async () => {
  const sent = serve();
  renderApp(<Integrations />);
  fireEvent.input(await screen.findByLabelText("Key name"), { target: { value: "Centralita" } });
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  fireEvent.click(await screen.findByRole("button", { name: "I have saved it" }));

  fireEvent.click(await screen.findByRole("button", { name: "Revoke Centralita" }));
  expect(sent.filter((call) => call.method === "DELETE")).toHaveLength(0);
  fireEvent.click(await screen.findByRole("button", { name: "Revoke key" }));
  await waitFor(() => expect(screen.getByText("Revoked")).toBeInTheDocument());
  expect(sent.at(-1)).toMatchObject({ method: "DELETE", path: `/api/admin/api-keys/${key.id}` });
});

test("owners can start connecting a payment gateway in Integrations", async () => {
  serve();
  renderApp(<Integrations />, { locale: "es-ES" });
  expect(await screen.findByRole("heading", { name: "Pasarelas de pago" })).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", { name: "Configurar Stripe" }));
  expect(screen.getByLabelText("Clave secreta de Stripe")).toHaveAttribute("type", "password");
  expect(screen.getByLabelText("Secreto de firma del webhook")).toHaveValue("");
});
