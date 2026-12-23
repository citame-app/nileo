import { afterEach, expect, mock, test } from "bun:test";
import { fireEvent, screen } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { BookingAccess } from "./booking-access";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
test("editing embedded booking domains preserves the stored Turnstile secret", async () => {
  const writes: unknown[] = [];
  globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
    if (init?.body) writes.push(JSON.parse(String(init.body)));
    return Response.json({
      revision: 1 + writes.length,
      enabled: true,
      siteKey: "public_key",
      hasSecret: true,
      origins: ["https://shop.example.org"],
      serverOrigins: [],
      fromEnvironment: false,
    });
  }) as unknown as typeof fetch;
  renderApp(<BookingAccess />);
  const input = await screen.findByLabelText("Allowed origins");
  fireEvent.change(input, { target: { value: "https://other.example.org" } });
  fireEvent.click(screen.getByRole("button", { name: "Save booking access" }));
  await screen.findByText("Booking access saved.");
  expect(writes).toEqual([
    { revision: 1, origins: ["https://other.example.org"], siteKey: "public_key", enabled: true },
  ]);
});
