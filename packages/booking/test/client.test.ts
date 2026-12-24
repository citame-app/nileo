import { afterEach, expect, test } from "bun:test";
import { BookingClient, BookingError, openPayment } from "../src/client.js";
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const origin = "https://agenda.example.com";
const id = crypto.randomUUID();
const field = {
  serviceId: id,
  staffId: id,
  startsAt: "2026-03-09T12:00:00Z",
  requestId: id,
  method: "cash" as const,
  review: "b".repeat(64),
  accepted: true,
};
const code = { challengeId: id, code: "123456" };
test("only HTTPS or local development origins can receive booking details", () => {
  for (const bad of [
    "http://merchant.test",
    "https://private@example.org",
    "https://example.org/a",
    "https://x.test/?leak=1",
    "javascript:alert(1)",
    "https://example.org/#x",
  ]) {
    expect(() => new BookingClient(bad)).toThrow(BookingError);
  }
  for (const ok of [origin, origin + "/", "http://127.0.0.1:4333"])
    expect(() => new BookingClient(ok)).not.toThrow();
});
test("client validates responses and sends an in-memory token only for private requests", async () => {
  const calls: Request[] = [];
  const options: RequestInit[] = [];
  globalThis.fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      options.push(init ?? {});
      const request = new Request(url, init);
      calls.push(request);
      if (request.url.endsWith("/verify")) return Response.json({ token: "a".repeat(43) });
      if (request.url.endsWith("/catalog"))
        return Response.json({ name: "Test", timezone: "UTC", services: [], staff: [] });
      return Response.json({ id, startsAt: field.startsAt, state: "confirmed", form: null });
    },
    { preconnect: original.preconnect },
  );
  const client = new BookingClient(origin);
  await expect(client.book(field)).rejects.toMatchObject({ code: "unauthorized" });
  expect(calls).toHaveLength(0);
  await client.verifyCode(code);
  await client.catalog();
  await client.book(field);
  await client.status(id);
  expect(calls.map((r) => r.url)).toEqual(
    ["verify", "catalog", "bookings", "bookings/" + id].map(
      (path) => origin + "/api/booking/v1/" + path,
    ),
  );
  expect(calls.map((r) => r.headers.has("authorization"))).toEqual([false, false, true, true]);
  expect(
    options.every(
      (r) =>
        r.credentials === "omit" && r.redirect === "error" && r.referrerPolicy === "strict-origin",
    ),
  ).toBe(true);
  expect(JSON.stringify(client)).not.toContain("a".repeat(43));
  client.clear();
  await expect(client.status(id)).rejects.toMatchObject({ code: "unauthorized" });
});
test("malformed server output and arbitrary payment targets are rejected without echoing secrets", async () => {
  globalThis.fetch = Object.assign(async () => Response.json({ name: "secret" }), {
    preconnect: original.preconnect,
  });
  await expect(new BookingClient(origin).catalog()).rejects.toMatchObject({
    code: "invalid_response",
  });
  expect(() => openPayment({ method: "GET", action: "https://evil.example/", fields: {} })).toThrow(
    BookingError,
  );
});
