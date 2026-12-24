import { describe, expect, test } from "bun:test";
import { careWarnings, DEFAULT_CARE_PROFILE, hasCareWarnings } from "./care";
import { giftCardRelation, productPurchases, sortClientGiftCards } from "./client-holdings";
import { CLIENT_IMPORT_MAX_ROWS } from "./client-transfer";
import { bookingInviteChannels, clientBookingInviteSchema } from "./marketing";
import { parseVcards, vcardsToCsv } from "./vcard";

describe("parseVcards", () => {
  test("reads names, the preferred email and phone, and skips cards without a contact", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "N:García;Ana;;;",
      "FN:Ana García",
      "TEL;TYPE=HOME:910 000 000",
      "TEL;TYPE=CELL,PREF:+34 600 000 000",
      "EMAIL:ana@example.com",
      "END:VCARD",
      "BEGIN:VCARD",
      "VERSION:3.0",
      "FN:Sin contacto",
      "END:VCARD",
      "BEGIN:VCARD",
      "VERSION:4.0",
      "N:López;Leo;;;",
      "item1.EMAIL;TYPE=INTERNET:leo@example.com",
      "END:VCARD",
    ].join("\r\n");
    const { contacts, skipped } = parseVcards(text);
    expect(skipped).toBe(1);
    expect(contacts).toEqual([
      { name: "Ana García", email: "ana@example.com", phone: "+34 600 000 000" },
      { name: "Leo López", email: "leo@example.com", phone: null },
    ]);
  });

  test("unfolds lines, unescapes text and decodes quoted-printable 2.1 cards", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:2.1",
      "FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:Mar=C3=ADa Jos=",
      "=C3=A9",
      "TEL;CELL:tel:600111222",
      "END:VCARD",
      "BEGIN:VCARD",
      "FN:Centro\\, Uno",
      "EMAIL:uno@exam",
      " ple.com",
      "END:VCARD",
    ].join("\n");
    expect(parseVcards(text).contacts).toEqual([
      { name: "María José", email: null, phone: "600111222" },
      { name: "Centro, Uno", email: "uno@example.com", phone: null },
    ]);
  });

  test("writes the import CSV with quoted fields and at most one import's rows", () => {
    const { csv, left } = vcardsToCsv([{ name: 'Ana "La" G', email: null, phone: "600" }]);
    expect(csv).toBe('name,email,phone\n"Ana ""La"" G","","600"');
    expect(left).toBe(0);
    const many = Array.from({ length: CLIENT_IMPORT_MAX_ROWS + 3 }, (_, i) => ({
      name: `C ${i}`,
      email: null,
      phone: String(i),
    }));
    expect(vcardsToCsv(many).left).toBe(3);
  });
});

describe("careWarnings", () => {
  const mark = (kind: "precaution" | "tattoo", label: string, note = "") => ({
    id: crypto.randomUUID(),
    region: "face" as const,
    x: 0,
    y: 1.6,
    z: 0.1,
    kind,
    label,
    note,
    avoidIpl: true,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  });

  test("gathers the general precautions and the precaution notes only", () => {
    const warnings = careWarnings({
      profile: { ...DEFAULT_CARE_PROFILE, alerts: "  Alergia al látex " },
      marks: [mark("precaution", "Rosácea", "Evitar calor"), mark("tattoo", "Tatuaje")],
    });
    expect(warnings).toEqual({
      alerts: "Alergia al látex",
      precautions: ["Rosácea: Evitar calor"],
    });
    expect(hasCareWarnings(warnings)).toBe(true);
  });

  test("is empty without alerts or precautions", () => {
    const warnings = careWarnings({ profile: DEFAULT_CARE_PROFILE, marks: [] });
    expect(hasCareWarnings(warnings)).toBe(false);
  });
});

describe("client holdings", () => {
  const line = (
    productId: string | null,
    description: string,
    quantity: number,
    cents: number,
  ) => ({
    id: crypto.randomUUID(),
    kind: "product",
    productId,
    description,
    quantity,
    unitAmountCents: cents,
    taxBasisPoints: 2100,
  });

  test("groups paid product lines by product, newest first", () => {
    const shampoo = crypto.randomUUID();
    const purchases = productPurchases([
      {
        status: "paid",
        createdAt: "2026-11-01T10:00:00.000Z",
        fulfilledAt: "2026-11-01T10:05:00.000Z",
        lines: [
          line(shampoo, "Champú", 1, 1500),
          { ...line(null, "Corte", 1, 2000), kind: "service" },
        ],
      },
      {
        status: "void",
        createdAt: "2026-11-05T10:00:00.000Z",
        lines: [line(shampoo, "Champú", 5, 1500)],
      },
      {
        status: "partially_refunded",
        createdAt: "2026-12-01T10:00:00.000Z",
        fulfilledAt: null,
        lines: [line(shampoo, "Champú 500 ml", 2, 1500), line(null, "Peine", 1, 300)],
      },
    ]);
    expect(purchases.map((p) => [p.name, p.quantity, p.totalCents, p.times])).toEqual([
      ["Champú 500 ml", 3, 4500, 2],
      ["Peine", 1, 300, 1],
    ]);
  });

  test("tells bought cards from received ones and lists spendable ones first", () => {
    const client = crypto.randomUUID();
    expect(giftCardRelation({ buyerClientId: client.toUpperCase() }, client)).toBe("bought");
    expect(giftCardRelation({ buyerClientId: null }, client)).toBe("received");
    const sorted = sortClientGiftCards([
      { availableCents: 0, createdAt: "2026-12-01T00:00:00.000Z" },
      { availableCents: 500, createdAt: "2026-01-01T00:00:00.000Z" },
    ]);
    expect(sorted[0]?.availableCents).toBe(500);
  });
});

describe("bookingInviteChannels", () => {
  const base = {
    channel: "optimized" as const,
    email: "ana@example.com",
    phone: "600000000",
    consent: { email: true, sms: true },
    configured: { email: true, sms: true },
  };

  test("uses every reachable, configured and agreed channel", () => {
    expect(bookingInviteChannels(base)).toEqual({ channels: ["email", "sms"], reason: null });
    expect(
      bookingInviteChannels({ ...base, consent: { email: false, sms: true } }).channels,
    ).toEqual(["sms"]);
  });

  test("says why nothing can be sent", () => {
    expect(bookingInviteChannels({ ...base, channel: "email", email: null }).reason).toBe(
      "no_contact",
    );
    expect(
      bookingInviteChannels({ ...base, configured: { email: false, sms: false } }).reason,
    ).toBe("not_configured");
    expect(bookingInviteChannels({ ...base, consent: { email: false, sms: false } }).reason).toBe(
      "no_consent",
    );
  });

  test("the request needs the booking link", () => {
    const input = {
      requestId: crypto.randomUUID(),
      channel: "email",
      name: "Invitación",
      subject: "Reserva",
      body: "Hola",
    };
    expect(clientBookingInviteSchema.safeParse(input).success).toBe(false);
    expect(
      clientBookingInviteSchema.safeParse({ ...input, body: "Reserva: {{booking_url}}" }).success,
    ).toBe(true);
  });
});
