import { expect, test } from "bun:test";
import {
  bookingSubmissionSchema,
  bookingResultSchema,
  bookingCodeVerificationSchema,
} from "./booking-elements";
const submission = {
  requestId: crypto.randomUUID(),
  staffId: crypto.randomUUID(),
  serviceId: crypto.randomUUID(),
  startsAt: "2026-04-04T10:00:00Z",
  review: "a".repeat(64),
  method: "cash",
  accepted: true,
};
test("the public booking command cannot nominate a client, price, waiver or unchecked policy", () => {
  expect(bookingSubmissionSchema.safeParse(submission).success).toBe(true);
  for (const extra of [
    { priceCents: 0 },
    { clientId: crypto.randomUUID() },
    { protectionWaiverReason: "no deposit" },
    { accepted: false },
    { method: "free" },
  ]) {
    expect(bookingSubmissionSchema.safeParse({ ...submission, ...extra }).success).toBe(false);
  }
  expect(
    bookingCodeVerificationSchema.safeParse({ challengeId: crypto.randomUUID(), code: "001234" })
      .success,
  ).toBe(true);
});
test("booking results reject unknown hosted targets and private data", () => {
  const response = {
    id: submission.requestId,
    startsAt: submission.startsAt,
    state: "payment",
    form: null,
  };
  expect(bookingResultSchema.safeParse(response).success).toBe(true);
  expect(bookingResultSchema.safeParse({ ...response, email: "someone@example.org" }).success).toBe(
    false,
  );
  expect(
    bookingResultSchema.safeParse({
      ...response,
      form: { method: "GET", action: "https://checkout.stripe.com.example.org/pay", fields: {} },
    }).success,
  ).toBe(false);
});
