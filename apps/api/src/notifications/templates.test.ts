import { describe, expect, test } from "bun:test";
import { buildIcs, type MessageData, renderEmail, renderSms } from "./templates";

const data = (over: Partial<MessageData> = {}): MessageData => ({
  kind: "confirmation",
  locale: "en",
  salonName: "Nileo",
  timeZone: "America/Argentina/Buenos_Aires",
  startsAt: new Date("2026-03-09T12:00:00Z"),
  endsAt: new Date("2026-03-09T13:00:00Z"),
  version: 1,
  services: ["Haircut", "Color"],
  staffName: "Ana",
  appointmentId: "0190aaaa-0000-7000-8000-000000000001",
  manageUrl: "https://salon.example/account",
  rescheduleUrl: "https://salon.example/account/appointments/x/reschedule",
  optOutUrl: "https://salon.example/notifications/opt-out?token=abc",
  ...over,
});

describe("renderEmail", () => {
  test("shows the local time in the SALON timezone, not the server's", () => {
    const { text } = renderEmail(data());
    expect(text).toContain("9:00");
    expect(text).toContain("Monday, March 9, 2026");
  });

  test("renders Spain Spanish when the locale asks for it", () => {
    const { subject, text, html } = renderEmail(data({ locale: "es-ES" }));
    expect(subject).toContain("Cita confirmada");
    expect(text).toContain("lunes");
    expect(html).toContain('lang="es-ES"');
  });

  test("names the family member the client booked for, and nobody otherwise", () => {
    const booked = renderEmail(data({ locale: "es-ES", attendeeName: "Marta <3" }));
    expect(booked.text).toContain("Para: Marta <3");
    expect(booked.html).toContain("Marta &lt;3");
    expect(renderEmail(data({ locale: "es-ES" })).text).not.toContain("Para:");
  });

  test("includes services, staff, salon and the manage links", () => {
    const { text, html } = renderEmail(data());
    for (const part of ["Haircut", "Color", "Ana", "Nileo", "/account"]) {
      expect(text).toContain(part);
      expect(html).toContain(part);
    }
    expect(text).toContain("/reschedule");
  });

  test("escapes HTML in interpolated values", () => {
    const { html } = renderEmail(data({ staffName: "<script>alert(1)</script>" }));
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  test("html is accessible: lang, title, a heading and descriptive links", () => {
    const { html } = renderEmail(data());
    expect(html).toContain('<html lang="en">');
    expect(html).toMatch(/<title>[^<]+<\/title>/);
    expect(html).toContain("<h1");
    expect(html).not.toMatch(/>\s*click here\s*</i);
  });

  test("reminders carry the opt-out link and transactional messages do not", () => {
    const reminder = renderEmail(data({ kind: "reminder_24h" }));
    expect(reminder.text).toContain("token=abc");
    expect(reminder.html).toContain("token=abc");
    const confirmation = renderEmail(data());
    expect(confirmation.text).not.toContain("opt-out");
  });

  test.each(["reminder_24h", "reminder_2h"] as const)(
    "%s uses the centre date and time even when delivery crosses midnight",
    (kind) => {
      const booking = {
        kind,
        timeZone: "Europe/Madrid",
        startsAt: new Date("2026-11-24T23:30:00Z"),
        endsAt: new Date("2026-11-25T00:30:00Z"),
      };
      const english = renderEmail(data(booking));
      const spanish = renderEmail(data({ ...booking, locale: "es-ES" }));
      expect(english.subject).toContain("Nov 25, 12:30 AM");
      expect(english.text).toContain("Wednesday, November 25");
      expect(spanish.subject).toMatch(/25 (?:de )?nov.*(?:\b0{1,2}:30\b|\b12:30\s*a\.\s*m\.)/i);
      expect(spanish.text).toContain("miércoles, 25 de noviembre");
      expect(english.subject + english.text).not.toMatch(/today|tomorrow|about two hours/i);
      expect(spanish.subject + spanish.text).not.toMatch(/hoy|mañana|unas dos horas/i);
    },
  );

  test("attaches a calendar entry for confirmations and reschedules only", () => {
    expect(renderEmail(data()).ics).toContain("BEGIN:VEVENT");
    expect(renderEmail(data({ kind: "rescheduled" })).ics).toContain("BEGIN:VEVENT");
    expect(renderEmail(data({ kind: "reminder_2h" })).ics).toBeUndefined();
    expect(renderEmail(data({ kind: "cancellation" })).ics).toBeUndefined();
  });

  test("cancellation says so and offers to rebook", () => {
    const { subject, text } = renderEmail(data({ kind: "cancellation" }));
    expect(subject.toLowerCase()).toContain("cancel");
    expect(text).toContain("https://salon.example/account");
  });
});

describe("renderSms", () => {
  test("is short, localized and mentions STOP in reminders", () => {
    const body = renderSms(data({ kind: "reminder_2h", locale: "es-ES" }));
    expect(body.length).toBeLessThan(320);
    expect(body).toContain("STOP");
    expect(body).toContain("Nileo");
  });

  test("inserts the salon name literally, even when it looks like a replacement pattern", () => {
    const body = renderSms(data({ kind: "confirmation", salonName: "Tom & Jerry $& $1 {when}" }));
    expect(body).toContain("Tom & Jerry $& $1 {when}");
    // `{when}` inside the name must not be expanded on a second pass either.
    expect(body.match(/\{when\}/g)).toHaveLength(1);
  });
});

describe("buildIcs", () => {
  test("uses stable UID, SEQUENCE and UTC times, with CRLF and escaping", () => {
    const ics = buildIcs(data({ services: ["Cut, wash; style"], version: 3 }));
    expect(ics).toContain("UID:0190aaaa-0000-7000-8000-000000000001@sistersofbeauty");
    expect(ics).toContain("SEQUENCE:2");
    expect(ics).toContain("DTSTART:20260309T120000Z");
    expect(ics).toContain("DTEND:20260309T130000Z");
    expect(ics).toContain("Cut\\, wash\\; style");
    expect(ics.split("\r\n").every((l) => new TextEncoder().encode(l).length <= 75)).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
  });

  test("a salon or service name cannot inject calendar properties (CR, LF or lone CR)", () => {
    for (const evil of [
      "x\r\nATTENDEE:mailto:evil@example.com",
      "x\rATTENDEE:evil",
      "x\nBEGIN:VALARM",
    ]) {
      const ics = buildIcs(data({ salonName: evil, services: [evil], staffName: evil }));
      const lines = ics.split("\r\n");
      expect(lines.some((l) => l.startsWith("ATTENDEE"))).toBe(false);
      expect(lines.some((l) => l.startsWith("BEGIN:VALARM"))).toBe(false);
      expect(ics.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    }
  });
});

describe("salon message to the client", () => {
  test("a cancellation carries the salon's note in email and SMS, escaped in HTML", () => {
    const d = data({ kind: "cancellation", locale: "es-ES", salonMessage: "Ana está <enferma>" });
    const { text, html } = renderEmail(d);
    expect(text).toContain("Mensaje del centro: Ana está <enferma>");
    expect(html).toContain("Ana está &lt;enferma&gt;");
    expect(renderSms(d)).toContain("Ana está <enferma>");
  });

  test("a confirmation carries the message given when booking", () => {
    const d = data({ salonMessage: "Bring your old prescription" });
    expect(renderEmail(d).text).toContain("Message from the salon: Bring your old prescription");
    expect(renderSms(d)).toContain("Bring your old prescription");
  });

  test("without a message nothing is added", () => {
    expect(renderEmail(data()).text).not.toContain("Message from the salon");
    expect(renderSms(data({ kind: "cancellation" }))).not.toContain("undefined");
  });
});
