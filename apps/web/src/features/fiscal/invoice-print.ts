import { type FiscalInvoice, TAX_NAMES } from "@sob/contracts";
import { printDocument } from "~/features/admin/commerce/print-receipt";
import type { Translator } from "~/i18n";
import { formatMoney, formatTaxRate } from "~/lib/format";

/** The AEAT verification QR, drawn locally: the invoice data never goes to a QR service. */
export async function invoiceQr(url: string): Promise<string> {
  const qr = await import("qrcode");
  // The AEAT asks for error correction level M and a printed size between 30 and 40 mm.
  return qr.toDataURL(url, { width: 320, margin: 2, errorCorrectionLevel: "M" });
}

const percent = formatTaxRate;

export function printableInvoice(
  doc: Document,
  invoice: FiscalInvoice,
  qr: string,
  locale: string,
  t: Translator,
  footer: string | null = null,
): HTMLElement {
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const main = doc.createElement("main");
  main.style.cssText =
    "font:13px/1.5 system-ui,sans-serif;color:#171717;background:#fff;padding:24px;max-width:720px;margin:auto";
  const text = (tag: string, value: string, css = "") => {
    const node = doc.createElement(tag);
    node.textContent = value;
    if (css) node.style.cssText = css;
    return node;
  };
  const header = doc.createElement("header");
  header.style.cssText =
    "display:flex;justify-content:space-between;gap:24px;align-items:flex-start";
  const issuer = doc.createElement("div");
  issuer.append(
    text("h1", invoice.issuer.name, "font-size:18px;margin:0"),
    text("p", `NIF ${invoice.issuer.taxId}`, "margin:0"),
    text("p", invoice.issuer.address, "margin:0"),
  );
  const code = doc.createElement("figure");
  code.style.cssText = "margin:0;text-align:center;width:36mm";
  const image = doc.createElement("img");
  image.src = qr;
  image.alt = t("fiscal.qr", { number: invoice.number });
  image.style.cssText = "width:36mm;height:36mm";
  const production = invoice.qrUrl.startsWith(
    "https://www2.agenciatributaria.gob.es/wlpl/TIKE-CONT/ValidarQR?",
  );
  const verified = production && invoice.aeatStatus === "accepted";
  if (verified) code.append(text("p", "VERI*FACTU", "margin:0;font-weight:600"));
  code.append(
    image,
    text(
      "figcaption",
      t(verified ? "fiscal.verifiable" : production ? "fiscal.unconfirmed" : "fiscal.testQr"),
      "font-size:10px",
    ),
  );
  header.append(issuer, code);
  main.append(header);
  main.append(
    text("h2", `${t(`fiscal.kind.${invoice.kind}`)} ${invoice.number}`, "font-size:16px"),
    text(
      "p",
      `${t("fiscal.date")}: ${new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(new Date(`${invoice.issueDate}T00:00:00Z`))}`,
    ),
  );
  if (invoice.corrects)
    main.append(
      text(
        "p",
        t(invoice.kind === "F3" ? "fiscal.replaces" : "fiscal.corrects", {
          number: invoice.corrects,
        }),
      ),
    );
  if (invoice.recipient)
    main.append(
      text("h3", t("fiscal.recipient"), "font-size:14px;margin-bottom:0"),
      text("p", invoice.recipient.name, "margin:0"),
      text("p", `NIF ${invoice.recipient.taxId}`, "margin:0"),
      text("p", invoice.recipient.address, "margin:0"),
    );
  const table = doc.createElement("table");
  table.style.cssText = "width:100%;border-collapse:collapse;margin-top:16px";
  for (const line of invoice.lines) {
    const row = doc.createElement("tr");
    row.style.borderBottom = "1px solid #ddd";
    row.append(
      text("td", `${line.description} × ${line.quantity}`),
      text("td", percent(line.taxBasisPoints, locale), "text-align:right"),
      text("td", money(line.amountCents), "text-align:right"),
    );
    table.append(row);
  }
  main.append(table);
  for (const part of invoice.breakdown) {
    main.append(
      text(
        "p",
        `${t("fiscal.base")} ${money(part.baseCents)} · ${t("fiscal.taxRate", { tax: TAX_NAMES[invoice.taxRegime], rate: percent(part.taxBasisPoints, locale) })} ${money(part.taxCents)}${part.exemption ? ` · ${t("fiscal.exempt", { code: part.exemption })}` : ""}`,
        "margin:8px 0 0;text-align:right",
      ),
    );
  }
  main.append(
    text(
      "p",
      `${t("fiscal.total")} ${money(invoice.totalCents)}`,
      "font-size:16px;font-weight:700;text-align:right",
    ),
    text(
      "p",
      `${t("fiscal.hash")}: ${invoice.hash}`,
      "font-size:9px;word-break:break-all;color:#555",
    ),
  );
  if (footer)
    main.append(text("p", footer, "white-space:pre-line;text-align:center;margin-top:16px"));
  return main;
}

export async function printInvoice(
  invoice: FiscalInvoice,
  locale: string,
  t: Translator,
  footer: string | null = null,
) {
  const qr = await invoiceQr(invoice.qrUrl);
  printDocument(`${t(`fiscal.kind.${invoice.kind}`)} ${invoice.number}`, locale, (doc) =>
    printableInvoice(doc, invoice, qr, locale, t, footer),
  );
}
