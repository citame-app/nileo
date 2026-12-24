import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { CheckoutPanel } from "./checkout-panel";

const id = "0198f5a0-7b1c-7000-8000-000000000100";
const next = "0198f5a0-7b1c-7000-8000-000000000101";
const card = "01900000-0000-7000-8000-000000000002";
const realFetch = globalThis.fetch;
let requests: { method: string; path: string; body: unknown }[];
let charge: Record<string, unknown> | null;
let paid: boolean;
let eligible: unknown[];
let over: Record<string, unknown>;
const receipt = (over: Record<string, unknown> = {}) => ({
  id,
  pricingVersion: 1,
  appointmentId: "0198f5a0-7b1c-7000-8000-000000000200",
  clientId: null,
  currency: "EUR",
  status: paid ? "paid" : "open",
  subtotalCents: 4500,
  discountCents: 0,
  manualDiscountCents: 0,
  tipCents: 0,
  taxCents: 0,
  totalCents: 4500,
  paidCents: paid ? 4500 : 0,
  refundedCents: 0,
  overpaidCents: 0,
  balanceCents: paid ? 0 : 4500,
  lines: [
    {
      id,
      kind: "service",
      serviceId: card,
      description: "Corte",
      quantity: 1,
      unitAmountCents: 4500,
      taxBasisPoints: 0,
      extra: false,
    },
  ],
  payments: [],
  refunds: [],
  createdAt: "2026-03-09T12:00:00.000Z",
  ...over,
});
const chargeOf = (status: string, over: Record<string, unknown> = {}) => ({
  id: next,
  checkoutId: id,
  counterMethodId: card,
  amountCents: 4500,
  status,
  reference: null,
  message: null,
  paymentId: null,
  createdAt: "2026-03-09T12:00:00.000Z",
  expiresAt: "2026-03-09T12:05:00.000Z",
  ...over,
});

const member = (memberId: string, displayName: string) => ({
  id: memberId,
  displayName,
  active: true,
  userId: null,
  serviceIds: [],
});

beforeEach(() => {
  requests = [];
  charge = null;
  paid = false;
  eligible = [];
  over = {};
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== "GET") requests.push({ method, path, body });
    if (path.endsWith("/capabilities"))
      return Response.json({
        provider: "none",
        environment: null,
        card: false,
        bizum: false,
        currency: "EUR",
        counterMethods: [
          {
            id: card,
            builtin: null,
            name: "TPV",
            kind: "card",
            enabled: true,
            position: 0,
            terminal: true,
          },
        ],
      });
    if (path.endsWith("/terminal-charges/current")) return Response.json({ charge });
    if (path.endsWith("/terminal-charges")) {
      charge = chargeOf("waiting");
      return Response.json(charge, { status: 201 });
    }
    if (path.endsWith("/cancel")) {
      charge = chargeOf("cancelled");
      return Response.json(charge);
    }
    if (path.endsWith("/resolve")) {
      charge = chargeOf("resolved");
      return Response.json(charge);
    }
    if (path.endsWith("/revise"))
      return Response.json(receipt({ id: next, totalCents: 6000 }), { status: 201 });
    if (path.endsWith("/payments"))
      return Response.json(
        {
          payment: {
            id,
            status: "succeeded",
            method: "external_card",
            amountCents: 4500,
            order: null,
          },
          form: null,
        },
        { status: 201 },
      );
    if (path.endsWith(`/checkouts/${id}`)) return Response.json(receipt(over));
    if (path.endsWith("/eligible")) return Response.json({ eligible });
    if (path.endsWith("/attribution")) {
      over = { lines: receipt().lines.map((line) => ({ ...line, staffId: next })) };
      return Response.json(receipt(over));
    }
    if (path.endsWith("/admin/staff"))
      return Response.json({ staff: [member(id, "Ana"), member(next, "Bea")] });
    if (path.endsWith("/services")) return Response.json({ services: [] });
    return Response.json({ sessions: [], products: [], staff: [] });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});
const show = (onReplaced?: (id: string) => void) =>
  renderApp(<CheckoutPanel id={id} mode="admin" role="owner" onReplaced={onReplaced} />, {
    locale: "es-ES",
  });
const button = (name: RegExp) => screen.findByRole("button", { name });

test("the amount goes to the terminal and the receipt waits for its answer", async () => {
  show();
  fireEvent.click(await button(/^Enviar 45/));
  await screen.findByText(/Esperando el pago de 45/);
  expect(requests[0]).toMatchObject({
    path: `/api/admin/commerce/checkouts/${id}/terminal-charges`,
    body: { counterMethodId: card, amountCents: 4500 },
  });
  expect(screen.queryByRole("button", { name: /^Enviar 45/ })).toBeNull();
  paid = true;
  charge = chargeOf("approved", { paymentId: id });
  await waitFor(() => expect(screen.queryByText(/Esperando el pago/)).toBeNull(), {
    timeout: 4000,
  });
  await screen.findByText("Pagado");
});

test("a sent amount can be cancelled and recorded by hand", async () => {
  show();
  fireEvent.click(await button(/^Enviar 45/));
  fireEvent.click(await button(/^Cancelar$/));
  await screen.findByText("Se ha cancelado el envío al terminal");
  fireEvent.click(await button(/^Registrar sin enviar$/));
  await waitFor(() =>
    expect(requests.at(-1)).toMatchObject({
      path: `/api/admin/commerce/checkouts/${id}/payments`,
      body: { method: "external_card", counterMethodId: card, amountCents: 4500 },
    }),
  );
});

test("money the receipt could not take stays visible until someone reviews it", async () => {
  charge = chargeOf("unrecorded", { message: "amount_mismatch", reference: "OP-7" });
  show();
  await screen.findByText(/ha cobrado un importe distinto/);
  expect(screen.queryByRole("button", { name: "Registrar ahora" })).toBeNull();
  fireEvent.click(await button(/^Marcar como revisado$/));
  await waitFor(() => expect(screen.queryByText(/importe distinto/)).toBeNull());
});

test("an unpaid appointment receipt takes a custom item, a percentage and a tip", async () => {
  const replaced = mock((_: string) => {});
  show(replaced);
  fireEvent.click(await button(/^Modificar recibo/));
  fireEvent.change(await screen.findByLabelText("Producto o servicio"), {
    target: { value: "Laca" },
  });
  fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "15" } });
  fireEvent.click(screen.getByRole("button", { name: "Añadir al recibo" }));
  fireEvent.change(screen.getByLabelText("Descuento"), { target: { value: "5" } });
  fireEvent.change(screen.getByLabelText("Propina"), { target: { value: "2,50" } });
  fireEvent.click(screen.getByRole("button", { name: "Actualizar recibo" }));
  await waitFor(() => expect(replaced).toHaveBeenCalledWith(next));
  expect(requests[0]).toMatchObject({
    path: `/api/admin/commerce/checkouts/${id}/revise`,
    body: {
      lines: [{ kind: "custom", description: "Laca", quantity: 1, unitAmountCents: 1500 }],
      discountCents: 500,
      tipCents: 250,
    },
  });
});

test("a booked service can change its price, and nothing else is sent", async () => {
  const replaced = mock((_: string) => {});
  show(replaced);
  fireEvent.click(await button(/^Modificar recibo/));
  const price = await screen.findByLabelText("Precio de Corte");
  fireEvent.change(price, { target: { value: "abc" } });
  await screen.findByText("Escribe un precio válido");
  expect(screen.getByRole("button", { name: "Actualizar recibo" })).toBeDisabled();
  fireEvent.change(price, { target: { value: "30" } });
  fireEvent.click(screen.getByRole("button", { name: "Actualizar recibo" }));
  await waitFor(() => expect(replaced).toHaveBeenCalledWith(next));
  expect(requests[0]?.body).toMatchObject({
    booked: [{ id, unitAmountCents: 3000 }],
    lines: [],
    discountCents: 0,
  });
});

test("the payment can be split in equal parts", async () => {
  show();
  fireEvent.click(await button(/^Una de 2 partes/));
  await screen.findByText(/^Quedarán 22,50/);
  fireEvent.click(await button(/^Enviar 22,50/));
  await waitFor(() => expect(requests[0]?.body).toMatchObject({ amountCents: 2250 }));
});

test("each line shows who did it and can be corrected in place", async () => {
  over = { staffId: id };
  show();
  await screen.findByText("Ana");
  fireEvent.click(await button(/^Cambiar profesional de Corte$/));
  fireEvent.change(screen.getByLabelText("Profesional"), { target: { value: next } });
  await waitFor(() =>
    expect(requests[0]).toMatchObject({
      path: `/api/admin/commerce/checkouts/${id}/attribution`,
      body: { lines: [{ id, staffId: next }] },
    }),
  );
  await waitFor(() => expect(screen.queryByLabelText("Profesional")).toBeNull());
  await screen.findByText("Bea");
});

test("a client's pass is one more method and comes first", async () => {
  over = { clientId: id };
  eligible = [
    {
      passId: id,
      name: "Bono de cinco",
      kind: "package",
      period: {
        id,
        contractId: id,
        index: 0,
        checkoutId: id,
        status: "active",
        priceCents: 1000,
        startsAt: "2026-11-01T00:00:00.000Z",
        endsAt: null,
        availableUses: 2,
        usedUses: 1,
        heldUses: 0,
        returnedUses: 0,
        remainingAllocationCents: 666,
        version: 1,
      },
      lines: [{ id, description: "Corte", amountCents: 4500 }],
    },
  ];
  show();
  expect(await screen.findByRole("radio", { name: "Bono o suscripción" })).toBeChecked();
  fireEvent.click(await button(/^Usar visita prepagada$/));
  await waitFor(() =>
    expect(requests[0]).toMatchObject({
      path: `/api/admin/commerce/checkouts/${id}/payments`,
      body: { method: "package", amountCents: 4500 },
    }),
  );
  fireEvent.click(screen.getByRole("radio", { name: "TPV" }));
  await button(/^Enviar 45/);
});
