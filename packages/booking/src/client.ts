import type { ZodType } from "zod";
import {
  bookingAvailabilitySchema,
  bookingCatalogSchema,
  bookingChallengeSchema,
  bookingCodeRequestSchema,
  bookingCodeVerificationSchema,
  bookingQuoteSchema,
  bookingResultSchema,
  bookingSelectionSchema,
  bookingSlotQuerySchema,
  bookingSubmissionSchema,
  bookingTokenSchema,
} from "../../contracts/src/booking-elements.js";
import { idSchema } from "../../contracts/src/common.js";
import { hostedPaymentFormSchema } from "../../contracts/src/hosted-payment.js";
import type {
  BookingAvailability,
  BookingCatalog,
  BookingCodeRequest,
  BookingCodeVerification,
  BookingQuote,
  BookingResult,
  BookingSelection,
  BookingSlotQuery,
  BookingSubmission,
  HostedPaymentForm,
} from "./types.js";
export type * from "./types.js";

export class BookingError extends Error {
  constructor(
    readonly code: string,
    readonly status = 0,
  ) {
    super(code);
    this.name = "BookingError";
  }
}

function parse<T>(schema: ZodType<T>, raw: unknown, code = "validation_error"): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new BookingError(code);
  return result.data;
}

function instanceOrigin(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BookingError("invalid_origin");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.href !== url.origin + "/"
  )
    throw new BookingError("invalid_origin");
  return url.origin;
}

/** One client per booking flow. Session credentials never leave this instance. */
export class BookingClient {
  readonly #base: string;
  #token?: string;
  #generation = 0;
  constructor(baseUrl: string) {
    this.#base = instanceOrigin(baseUrl) + "/api/booking/v1";
  }
  clear(): void {
    this.#generation++;
    this.#token = undefined;
  }

  async #request<T>(
    path: string,
    schema: ZodType<T>,
    signal?: AbortSignal,
    body?: unknown,
    authenticated = false,
  ): Promise<T> {
    const headers = new Headers({ Accept: "application/json" });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (authenticated) {
      if (!this.#token) throw new BookingError("unauthorized");
      headers.set("Authorization", "Bearer " + this.#token);
    }
    const timeout = AbortSignal.timeout(30000);
    let response: Response;
    let data: unknown;
    try {
      response = await fetch(this.#base + path, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "strict-origin",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      data = await response.json().catch(() => null);
    } catch {
      signal?.throwIfAborted();
      throw new BookingError("network_error");
    }
    if (!response.ok) {
      const code = (data as { error?: { code?: unknown } } | null)?.error?.code;
      throw new BookingError(
        typeof code === "string" && /^[a-z_]{1,60}$/.test(code) ? code : "network_error",
        response.status,
      );
    }
    return parse(schema, data, "invalid_response");
  }
  catalog(signal?: AbortSignal): Promise<BookingCatalog> {
    return this.#request("/catalog", bookingCatalogSchema, signal);
  }
  async slots(input: BookingSlotQuery, signal?: AbortSignal): Promise<BookingAvailability> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(parse(bookingSlotQuerySchema, input)))
      if (value !== undefined) query.set(key, value);
    return this.#request("/slots?" + query, bookingAvailabilitySchema, signal);
  }
  async quote(input: BookingSelection, signal?: AbortSignal): Promise<BookingQuote> {
    return this.#request(
      "/quote",
      bookingQuoteSchema,
      signal,
      parse(bookingSelectionSchema, input),
    );
  }
  async requestCode(
    input: BookingCodeRequest,
    signal?: AbortSignal,
  ): Promise<{ challengeId: string }> {
    this.clear();
    return this.#request(
      "/code",
      bookingChallengeSchema,
      signal,
      parse(bookingCodeRequestSchema, input),
    );
  }
  async verifyCode(input: BookingCodeVerification, signal?: AbortSignal): Promise<void> {
    this.clear();
    const generation = this.#generation;
    const { token } = await this.#request(
      "/verify",
      bookingTokenSchema,
      signal,
      parse(bookingCodeVerificationSchema, input),
    );
    if (generation !== this.#generation) throw new BookingError("unauthorized");
    this.#token = token;
  }
  async book(input: BookingSubmission, signal?: AbortSignal): Promise<BookingResult> {
    const result = await this.#request(
      "/bookings",
      bookingResultSchema,
      signal,
      parse(bookingSubmissionSchema, input),
      true,
    );
    if (result.id !== input.requestId) throw new BookingError("invalid_response");
    return result;
  }
  async status(id: string, signal?: AbortSignal): Promise<BookingResult> {
    const result = await this.#request(
      "/bookings/" + parse(idSchema, id),
      bookingResultSchema,
      signal,
      undefined,
      true,
    );
    if (result.id !== id) throw new BookingError("invalid_response");
    return result;
  }
}

/** Invoke directly from a user gesture. The bank's return is never proof of payment. */
export function openPayment(input: HostedPaymentForm): void {
  const payment = parse(hostedPaymentFormSchema, input, "invalid_response");
  if (payment.method === "GET") {
    window.open(payment.action, "_blank", "noopener,noreferrer");
    return;
  }
  const form = document.createElement("form");
  form.action = payment.action;
  form.method = "post";
  form.target = "_blank";
  form.rel = "noopener noreferrer";
  form.hidden = true;
  for (const [name, value] of Object.entries(payment.fields)) {
    const field = document.createElement("input");
    field.type = "hidden";
    field.name = name;
    field.value = value;
    form.append(field);
  }
  document.body.append(form);
  try {
    HTMLFormElement.prototype.submit.call(form);
  } finally {
    Element.prototype.remove.call(form);
  }
}
