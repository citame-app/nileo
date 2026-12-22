import type { ClientImportPreview, CounterPaymentMethod } from "@sob/contracts";
import { describe, expect, test } from "nsh/test";
import { bookingFilterCount, cleanBookingFilter } from "./screens/clients/BookingFilter";
import { inviteConsentChannels } from "./screens/clients/ClientForm";
import { inviteOutcome, messageDraft } from "./screens/clients/Clients";
import { initialSelection } from "./screens/clients/ContactsImport";
import { isCredited } from "./screens/money/Receipt";
import { typedDiscount } from "./screens/money/SaleDraft";
import { renamedTo } from "./screens/settings/Counter";

test("services, products and free lines are credited to a professional, gift cards are not", () => {
  const kinds = ["service", "product", "gift_card", "custom"] as const;
  expect(kinds.filter((kind) => isCredited({ kind }))).toEqual(["service", "product", "custom"]);
});

test("a discount is an amount or a percentage of what is charged", () => {
  expect(typedDiscount("", "percent", 3333)).toBe(0);
  expect(typedDiscount("5", "fixed", 3333)).toBe(500);
  expect(typedDiscount("12,5 %", "percent", 3333)).toBe(417);
  expect(typedDiscount("100", "percent", 3333)).toBe(3333);
  expect(typedDiscount("101", "percent", 3333)).toBeNull();
  expect(typedDiscount("diez", "percent", 3333)).toBeNull();
});

describe("counter methods", () => {
  const cash = { builtin: "cash", name: null } as unknown as CounterPaymentMethod;
  const own = { builtin: null, name: "Bizum" } as unknown as CounterPaymentMethod;

  test("a built-in's own name restores it; blanks and unchanged names send nothing", () => {
    expect(renamedTo(cash, "Efectivo", "Efectivo")).toBeUndefined();
    expect(renamedTo(cash, "Caja", "Efectivo")).toBe("Caja");
    expect(renamedTo({ ...cash, name: "Caja" }, " ", "Efectivo")).toBeNull();
    expect(renamedTo(own, "  Bizum ", "")).toBeUndefined();
    expect(renamedTo(own, "", "")).toBeUndefined();
  });
});

describe("booking search", () => {
  test("counts the parts that are set and puts the dates in order", () => {
    expect(bookingFilterCount({})).toBe(0);
    expect(bookingFilterCount({ bookedFrom: "2026-01-01", staffId: "s" })).toBe(2);
    expect(
      cleanBookingFilter({ bookedFrom: "2026-03-01", bookedTo: "2026-01-01", serviceId: "" }),
    ).toEqual({ bookedFrom: "2026-01-01", bookedTo: "2026-03-01" });
  });
});

describe("Añadir e invitar", () => {
  const values = { email: "ana@example.com", phone: " " };

  test("asks consent only for reachable channels, and only when given", () => {
    expect(inviteConsentChannels({ channel: "optimized", consent: true }, values)).toEqual([
      "email",
    ]);
    expect(inviteConsentChannels({ channel: "sms", consent: true }, values)).toEqual([]);
    expect(inviteConsentChannels({ channel: "email", consent: false }, values)).toEqual([]);
  });

  test("every answer reads as a message", () => {
    const skipped = (reason: "no_consent" | "no_contact" | "not_configured") =>
      inviteOutcome({ status: "skipped", reason, campaignId: null, channel: null });
    const texts = [
      inviteOutcome({ status: "queued", reason: null, campaignId: "c", channel: "email" }),
      skipped("no_consent"),
      skipped("no_contact"),
      skipped("not_configured"),
    ];
    expect(new Set(texts).size).toBe(4);
  });
});

describe("Enviar mensaje a N", () => {
  test("picked rows become the audience; a search sends its filter", () => {
    const rows = messageDraft({ kind: "rows", ids: ["a", "b"] }, {});
    expect(rows.audience.clientIds).toEqual(["a", "b"]);
    expect(rows.trigger).toBe("manual");
    const filtered = messageDraft({ kind: "filter", count: 40 }, { search: "ana" });
    expect(filtered.audience.clientIds).toBeUndefined();
    expect(filtered.audience.filter).toEqual({ search: "ana" });
  });
});

describe("contacts import", () => {
  test("a fresh review selects every new contact", () => {
    const preview = {
      rows: [
        { row: 2, status: "create" },
        { row: 3, status: "duplicate" },
        { row: 4, status: "create" },
        { row: 5, status: "invalid" },
      ],
    } as unknown as ClientImportPreview;
    expect(initialSelection(preview)).toEqual([2, 4]);
  });
});
