import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { CheckoutInvoices, FiscalInvoice, FiscalSettings } from "@sob/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../test/render";
import { CheckoutInvoices as CheckoutInvoicesView } from "./checkout-invoices";
import { FiscalSettingsPanel } from "./fiscal-settings";
import { printableInvoice } from "./invoice-print";

const originalFetch = globalThis.fetch;
const CHECKOUT = "0198f5a0-7b1c-7000-8000-000000000701";
let requests: { method: string; path: string; body: unknown }[];
let settings: FiscalSettings;
let receipt: CheckoutInvoices;

const simplified: FiscalInvoice = {
  id: "0198f5a0-7b1c-7000-8000-000000000801",
  kind: "F2",
  number: "T2026-000001",
  checkoutId: CHECKOUT,
  refundId: null,
  corrects: null,
  replacedBy: null,
  issuedAt: "2026-12-06T10:00:00.000Z",
  issueDate: "2026-12-06",
  issuer: { name: "Peluquería Prueba SL", taxId: "12345678Z", address: "Calle Mayor 1, Madrid" },
  taxRegime: "iva",
  recipient: null,
  lines: [
    {
      description: "Corte",
      quantity: 1,
      unitAmountCents: 2420,
      discountCents: 0,
      amountCents: 2420,
      taxBasisPoints: 2100,
      taxCents: 420,
    },
  ],
  breakdown: [{ taxBasisPoints: 2100, baseCents: 2000, taxCents: 420 }],
  totalCents: 2420,
  taxCents: 420,
  hash: "A".repeat(64),
  previousHash: null,
  recordTimestamp: "2026-12-06T11:00:00+01:00",
  qrUrl:
    "https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=12345678Z&numserie=T2026-000001&fecha=06-12-2026&importe=24.20",
  aeatStatus: "not_sent",
};

beforeEach(() => {
  requests = [];
  settings = {
    enabled: false,
    legalName: "",
    taxId: "",
    address: "",
    simplifiedSeries: "T",
    fullSeries: "F",
    rectifyingSeries: "R",
    environment: "test",
    enabledAt: null,
    submission: "off",
    invoicesIssued: 0,
    canManage: true,
  };
  receipt = { enabled: true, pending: false, invoices: [simplified], canIssueFull: true };
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: url.pathname, body });
    if (url.pathname === "/api/admin/fiscal/certificate/transfer")
      return Response.json({ fingerprint: null });
    if (url.pathname === "/api/admin/fiscal/certificate")
      return Response.json({ current: null, external: false });
    if (
      url.pathname === "/api/admin/fiscal/settings" ||
      url.pathname === "/admin/fiscal/settings"
    ) {
      if (method === "PUT")
        settings = { ...settings, ...body, enabledAt: "2026-12-06T10:00:00.000Z" };
      return Response.json(settings);
    }
    if (url.pathname.endsWith("/full")) {
      receipt = {
        ...receipt,
        canIssueFull: false,
        invoices: [
          { ...simplified, replacedBy: "F2026-000001" },
          {
            ...simplified,
            id: "0198f5a0-7b1c-7000-8000-000000000802",
            kind: "F3",
            number: "F2026-000001",
            corrects: "T2026-000001",
            recipient: body,
          },
        ],
      };
      return Response.json(receipt, { status: 201 });
    }
    if (url.pathname.includes("/fiscal/checkouts/")) return Response.json(receipt);
    return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("the owner switches invoicing on only with a valid issuer", async () => {
  renderApp(<FiscalSettingsPanel />, { locale: "es-ES" });
  fireEvent.click(await screen.findByRole("switch", { name: /Emitir factura en cada venta/ }));
  const save = screen.getByRole("button", { name: "Guardar" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Razón social o nombre"), {
    target: { value: "Peluquería Prueba SL" },
  });
  fireEvent.change(screen.getByLabelText("Domicilio fiscal"), {
    target: { value: "Calle Mayor 1, Madrid" },
  });
  fireEvent.change(screen.getByLabelText("NIF"), { target: { value: "12345678A" } });
  expect(screen.getByText("Revisa el NIF: la letra de control no coincide.")).toBeTruthy();
  expect(save.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("NIF"), { target: { value: "12345678-z" } });
  expect(save.disabled).toBe(false);
  expect(screen.getByText(/Elegir el entorno del QR no activa el envío/)).toBeTruthy();
  fireEvent.click(save);
  await waitFor(() => expect(requests.some((r) => r.method === "PUT")).toBe(true));
  expect(requests.find((r) => r.method === "PUT")?.body).toMatchObject({
    enabled: true,
    taxId: "12345678Z",
    legalName: "Peluquería Prueba SL",
  });
});

test("a receipt lists its invoices and issues a full one replacing the simplified one", async () => {
  renderApp(<CheckoutInvoicesView checkoutId={CHECKOUT} mode="admin" refundsKey="" />, {
    locale: "es-ES",
  });
  expect(await screen.findByText("Factura simplificada T2026-000001")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Factura completa" }));
  fireEvent.change(screen.getByLabelText("Nombre o razón social de quien recibe la factura"), {
    target: { value: "Ana López" },
  });
  fireEvent.change(screen.getByLabelText("NIF, NIE o CIF de quien recibe la factura"), {
    target: { value: "x1234567l" },
  });
  fireEvent.change(screen.getByLabelText("Domicilio de quien recibe la factura"), {
    target: { value: "Calle Sol 2, Sevilla" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Emitir factura completa" }));
  expect(
    await screen.findByText("Factura en sustitución de simplificada F2026-000001"),
  ).toBeTruthy();
  expect(screen.getByText("Sustituida por F2026-000001")).toBeTruthy();
  expect(requests.find((r) => r.path.endsWith("/full"))?.body).toEqual({
    name: "Ana López",
    taxId: "X1234567L",
    address: "Calle Sol 2, Sevilla",
  });
});

test("clients see their invoices but cannot issue a full one", async () => {
  receipt = { ...receipt, canIssueFull: false };
  renderApp(<CheckoutInvoicesView checkoutId={CHECKOUT} mode="client" refundsKey="" />, {
    locale: "es-ES",
  });
  expect(await screen.findByText("Factura simplificada T2026-000001")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Factura completa" })).toBeNull();
  expect(requests[0]?.path).toContain(`/me/fiscal/checkouts/${CHECKOUT}`);
});

test("nothing shows while invoicing is off", async () => {
  receipt = { enabled: false, pending: false, invoices: [], canIssueFull: false };
  const { container } = renderApp(
    <CheckoutInvoicesView checkoutId={CHECKOUT} mode="admin" refundsKey="" />,
    { locale: "es-ES" },
  );
  await waitFor(() => expect(requests.length).toBe(1));
  await waitFor(() => expect(container.querySelector("section")).toBeNull());
});

test("a test QR never claims AEAT verification", () => {
  const t = (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key} ${JSON.stringify(vars)}` : key;
  const html = printableInvoice(
    document,
    simplified,
    "data:image/png;base64,AAAA",
    "es-ES",
    t as never,
  );
  expect(html.textContent).not.toContain("VERI*FACTU");
  expect(html.textContent).toContain("fiscal.testQr");
  for (const aeatStatus of ["not_sent", "pending", "rejected", "accepted"] as const) {
    const page = printableInvoice(
      document,
      {
        ...simplified,
        kind: "F3",
        corrects: simplified.number,
        aeatStatus,
        qrUrl: simplified.qrUrl.replace("prewww2.aeat.es", "www2.agenciatributaria.gob.es"),
      },
      "data:image/png;base64,AAAA",
      "es-ES",
      t as never,
    );
    expect(page.textContent).toContain("fiscal.replaces");
    expect(page.textContent?.includes("VERI*FACTU")).toBe(aeatStatus === "accepted");
  }
  expect(html.textContent).toContain("NIF 12345678Z");
  expect(html.textContent).toContain("T2026-000001");
  expect(html.textContent).toContain("A".repeat(64));
  expect(html.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
});

test("the printed invoice ends with the salon receipt footer", () => {
  const t = (key: string) => key;
  const html = printableInvoice(
    document,
    simplified,
    "data:image/png;base64,AAAA",
    "es-ES",
    t as never,
    "Gracias por tu visita",
  );
  expect(html.lastElementChild?.textContent).toBe("Gracias por tu visita");
});

test("imports an optional certificate and clears its password", async () => {
  renderApp(<FiscalSettingsPanel />, { locale: "es-ES" });
  const file = await screen.findByLabelText("Certificado digital (opcional)", {
    selector: "input",
  });
  const password = screen.getByLabelText("Contraseña del certificado") as HTMLInputElement;
  fireEvent.change(file, { target: { files: [new File(["abc"], "test.pfx")] } });
  fireEvent.change(password, { target: { value: "sample" } });
  fireEvent.submit(password.closest("form")!);
  await screen.findByText("Certificado importado.");
  expect(password.value).toBe("");
  expect(
    requests.find((r) => r.path.endsWith("/certificate") && r.method === "POST")?.body,
  ).toEqual({ bundle: "YWJj", password: "sample", expected: null });
});

test("a QR handoff requires confirmation before claiming the ticket, without sending a key", async () => {
  const ticket = "X".repeat(43);
  window.sessionStorage.setItem("nileo.fiscal.transfer", "certificate=" + ticket);
  renderApp(<FiscalSettingsPanel />, { locale: "es-ES" });
  const button = await screen.findByText("Continuar importación");
  expect(requests.some((r) => r.path.endsWith("/transfer"))).toBe(false);
  expect(window.sessionStorage.getItem("nileo.fiscal.transfer")).toBeNull();
  fireEvent.click(button);
  await screen.findByLabelText("Contraseña del certificado");
  expect(requests.filter((r) => r.path.endsWith("/transfer")).map((r) => r.body)).toEqual([
    { ticket },
  ]);
});
