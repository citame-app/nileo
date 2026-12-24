import type { Checkout } from "@sob/contracts";
import type { Translator } from "~/i18n";
import { formatMoney } from "~/lib/format";
import { paymentMethodName } from "./payment-method";

/** Short, readable receipt reference: the last six characters of its identifier. */
export function receiptNumber(id: string): string {
  return id.replaceAll("-", "").slice(-6).toUpperCase();
}

/** Build only receipt data. Do not clone the admin page, cash drawer or payment forms. */
export function printableReceipt(
  doc: Document,
  sale: Checkout,
  locale: string,
  t: Translator,
  timeZone = "UTC",
  footer: string | null = null,
  salonName: string | null = null,
): HTMLElement {
  const main = doc.createElement("main");
  main.style.cssText =
    "font:14px/1.6 system-ui,sans-serif;color:#171717;background:#fff;padding:24px;max-width:720px;margin:auto";
  const text = (tag: string, value: string) => {
    const node = doc.createElement(tag);
    node.textContent = value;
    return node;
  };
  // The centre's own name heads its receipts.
  if (salonName) main.append(text("h1", salonName));
  main.append(
    text(
      "h2",
      `${t("commerce.receipt")} ${t("commerce.receiptNumber", { number: receiptNumber(sale.id) })}`,
    ),
    text(
      "p",
      new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(
        new Date(sale.createdAt),
      ),
    ),
    text("p", t(`commerce.status.${sale.status}`)),
  );
  if (sale.lines.some((line) => line.pricePending))
    main.append(text("p", t("services.price.pending")));
  const table = doc.createElement("table");
  table.style.width = "100%";
  for (const line of sale.lines) {
    const row = doc.createElement("tr");
    row.append(
      text("td", `${line.description} × ${line.quantity}`),
      text(
        "td",
        line.pricePending
          ? t("services.price.variable")
          : formatMoney(line.quantity * line.unitAmountCents, sale.currency, locale),
      ),
    );
    table.append(row);
  }
  main.append(table);
  const totals = [
    ["commerce.discount", -sale.discountCents],
    ["commerce.tip", sale.tipCents],
    ["commerce.tax", sale.taxCents],
    ["commerce.total", sale.totalCents],
    ["commerce.paid", sale.paidCents],
    ["commerce.refunded", sale.refundedCents],
    ["commerce.balance", sale.balanceCents],
  ] as const;
  for (const [key, amount] of totals) {
    if (!amount && !["commerce.total", "commerce.paid", "commerce.balance"].includes(key)) continue;
    const row = doc.createElement("p");
    row.style.cssText = "display:flex;justify-content:space-between;gap:16px";
    row.append(
      text("span", t(key)),
      text(
        "strong",
        key === "commerce.discount"
          ? `−${formatMoney(Math.abs(amount), sale.currency, locale)}`
          : formatMoney(amount, sale.currency, locale),
      ),
    );
    main.append(row);
  }
  if (sale.reward) {
    main.append(
      text("h3", sale.reward.kind === "points" ? t("loyalty.pointsOption") : sale.reward.name),
    );
    if (sale.reward.code) main.append(text("p", sale.reward.code));
    if (sale.reward.pointsUsed)
      main.append(text("p", t("loyalty.used", { points: sale.reward.pointsUsed })));
    if (sale.reward.returnedPoints)
      main.append(text("p", t("loyalty.returned", { points: sale.reward.returnedPoints })));
  }
  for (const payment of sale.payments.filter((p) => p.status === "succeeded")) {
    const row = doc.createElement("p");
    row.style.cssText = "display:flex;justify-content:space-between;gap:16px";
    row.append(
      text("span", paymentMethodName(t, payment.method, payment.methodLabel)),
      text("span", formatMoney(payment.amountCents, sale.currency, locale)),
    );
    main.append(row);
  }
  const reference = text("p", `${t("commerce.reference")}: ${sale.id}`);
  reference.style.cssText = "font-size:11px;color:#666;margin-top:16px";
  main.append(reference);
  if (footer) {
    const note = text("p", footer);
    note.style.cssText =
      "white-space:pre-wrap;margin-top:24px;border-top:1px solid #ddd;padding-top:12px";
    main.append(note);
  }
  return main;
}
export function printReceipt(
  sale: Checkout,
  locale: string,
  t: Translator,
  timeZone: string,
  footer: string | null = null,
  salonName: string | null = null,
) {
  printDocument(`${t("commerce.receipt")} ${sale.id}`, locale, (doc) =>
    printableReceipt(doc, sale, locale, t, timeZone, footer, salonName),
  );
}
export function printDocument(
  title: string,
  locale: string,
  build: (doc: Document) => HTMLElement,
) {
  document.querySelectorAll("iframe[data-sob-print-frame]").forEach((frame) => {
    frame.remove();
  });
  const active = document.activeElement;
  const frame = document.createElement("iframe");
  frame.dataset.sobPrintFrame = "";
  frame.title = title;
  frame.setAttribute("aria-hidden", "true");
  frame.sandbox.add("allow-same-origin", "allow-modals");
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:210mm;height:297mm;border:0";
  document.body.append(frame);
  const doc = frame.contentDocument;
  const target = frame.contentWindow;
  if (!doc || !target) {
    frame.remove();
    return;
  }
  doc.title = title;
  doc.documentElement.lang = locale;
  doc.body.append(build(doc));
  const cleanup = () => {
    frame.remove();
    if (active instanceof HTMLElement) active.focus();
  };
  target.addEventListener("afterprint", cleanup, { once: true });
  window.setTimeout(cleanup, 60_000);
  try {
    target.focus();
    target.print();
  } catch {
    cleanup();
  }
}
