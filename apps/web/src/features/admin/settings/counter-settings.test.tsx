import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { CounterSettings } from "./counter-settings";

const originalFetch = globalThis.fetch;
const cashId = "01900000-0000-7000-8000-000000000001";
const cardId = "01900000-0000-7000-8000-000000000002";
let requests: { method: string; url: string; body: unknown }[];
let settings: Record<string, unknown>;

beforeEach(() => {
  requests = [];
  settings = {
    name: "Nileo",
    timezone: "Europe/Madrid",
    slotGranularityMinutes: 15,
    minNoticeMinutes: 60,
    maxDaysAhead: 60,
    reminderFirstLeadMinutes: 1440,
    reminderSecondLeadMinutes: 120,
    defaultServiceTaxBasisPoints: 2100,
    defaultProductTaxBasisPoints: 2100,
    tipsEnabled: true,
    receiptFooter: null,
  };
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== "GET") requests.push({ method, url, body });
    if (url.includes("/terminal")) {
      if (url.endsWith("/test")) return Response.json({ ok: false, status: 502, error: "http" });
      return Response.json(
        method === "PUT" ? { url: body.url, secret: "whsec_terminal" } : { url: null },
      );
    }
    if (url.includes("/payment-hooks"))
      return method === "POST"
        ? Response.json(
            { id: cashId, enabled: true, deliveries: [], secret: "whsec_hook", ...body },
            { status: 201 },
          )
        : Response.json({ hooks: [] });
    if (url.includes("/counter-methods")) {
      if (method === "POST")
        return Response.json(
          {
            id: "01900000-0000-7000-8000-000000000003",
            builtin: null,
            enabled: true,
            position: 2,
            ...body,
          },
          { status: 201 },
        );
      if (method === "PATCH") return Response.json({});
      return Response.json({
        methods: [
          { id: cashId, builtin: "cash", name: null, kind: "cash", enabled: true, position: 0 },
          {
            id: cardId,
            builtin: "external_card",
            name: null,
            kind: "card",
            enabled: true,
            position: 1,
          },
        ],
      });
    }
    if (method === "PATCH" || method === "PUT") settings = { ...settings, ...body };
    return Response.json(settings);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("the owner turns tips off and writes a receipt footer", async () => {
  renderApp(<CounterSettings />, { locale: "es-ES" });
  const tips = (await screen.findByRole("switch", {
    name: /Ofrecer propina en el mostrador/,
  })) as HTMLInputElement;
  expect(tips.checked).toBe(true);
  fireEvent.click(tips);
  fireEvent.change(screen.getByLabelText("Pie del recibo"), {
    target: { value: "Gracias por tu visita" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Guardar los ajustes del mostrador" }));
  await waitFor(() =>
    expect(requests.at(-1)?.body).toMatchObject({
      tipsEnabled: false,
      receiptFooter: "Gracias por tu visita",
    }),
  );
});

test("the owner adds Bizum and turns the card off", async () => {
  renderApp(<CounterSettings />, { locale: "es-ES" });
  const card = await screen.findByRole("switch", { name: /Activo: Tarjeta/ });
  fireEvent.click(card);
  await waitFor(() =>
    expect(requests).toContainEqual({
      method: "PATCH",
      url: expect.stringContaining(`/counter-methods/${cardId}`),
      body: { enabled: false },
    }),
  );
  const names = screen.getAllByLabelText("Nombre");
  fireEvent.change(names.at(-1) as HTMLElement, { target: { value: "Bizum" } });
  fireEvent.click(screen.getByRole("button", { name: "Añadir método" }));
  await waitFor(() =>
    expect(requests).toContainEqual({
      method: "POST",
      url: expect.stringContaining("/counter-methods"),
      body: { name: "Bizum", kind: "other" },
    }),
  );
});

test("the owner connects the card terminal, copies its secret and tests it", async () => {
  renderApp(<CounterSettings />, { locale: "es-ES" });
  const [, card] = await screen.findAllByText("Conectar un TPV o una caja de cobro");
  const details = card?.closest("details");
  if (!details) throw new Error("Missing terminal section");
  details.open = true;
  fireEvent(details, new Event("toggle"));
  await screen.findByText(/^Al elegir este método/);
  const [address] = screen.getAllByLabelText("Dirección del endpoint");
  if (!address) throw new Error("Missing address");
  fireEvent.change(address, { target: { value: "https://tpv.example/cobro" } });
  fireEvent.click(screen.getByRole("button", { name: "Conectar" }));
  await screen.findByDisplayValue("whsec_terminal");
  expect(requests.at(-1)).toMatchObject({
    method: "PUT",
    url: expect.stringContaining(`/counter-methods/${cardId}/terminal`),
    body: { url: "https://tpv.example/cobro" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Enviar una prueba" }));
  await screen.findByText("Ha respondido con un error (502)");
});

test("the owner adds an address that is told about payments only", async () => {
  renderApp(<CounterSettings />, { locale: "es-ES" });
  await screen.findByText("Todavía no se avisa a ninguna dirección");
  fireEvent.change(screen.getByLabelText("Nombre del aviso"), {
    target: { value: "Contabilidad" },
  });
  fireEvent.change(screen.getByLabelText("Dirección del endpoint"), {
    target: { value: "https://conta.example/nileo" },
  });
  fireEvent.click(screen.getByLabelText("Devoluciones"));
  fireEvent.click(screen.getByRole("button", { name: "Añadir dirección" }));
  await screen.findByDisplayValue("whsec_hook");
  expect(requests.at(-1)?.body).toEqual({
    name: "Contabilidad",
    url: "https://conta.example/nileo",
    events: ["payment.succeeded"],
  });
});
