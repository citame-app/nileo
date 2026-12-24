import { type ErrorCode, errorCodeSchema } from "@sob/contracts";
import type { ZodType, z } from "zod";

/** Codes the client derives from Better Auth's own error bodies (`/api/auth/*`). */
export type AuthErrorCode =
  | "invalid_credentials"
  | "email_taken"
  | "weak_password"
  | "invalid_email"
  | "email_not_verified"
  | "invalid_token"
  | "invalid_code"
  | "code_expired"
  | "unknown";

export type ApiErrorCode = ErrorCode | AuthErrorCode;

/** The API answered with a non-2xx status. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  constructor(
    readonly code: ApiErrorCode,
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

/** The connection failed before the full API response could be read. */
export class NetworkError extends Error {
  override readonly name = "NetworkError";
  constructor(cause?: unknown) {
    super("Network request failed", { cause });
  }
}

/** The API answered 2xx but the body does not match the shared contract. */
export class ResponseShapeError extends Error {
  override readonly name = "ResponseShapeError";
  constructor(
    readonly path: string,
    readonly issues: string,
  ) {
    super(`Unexpected response from ${path}: ${issues}`);
  }
}

export type RequestFailure = ApiError | NetworkError | ResponseShapeError;

const BETTER_AUTH_CODES: Record<string, AuthErrorCode> = {
  INVALID_EMAIL_OR_PASSWORD: "invalid_credentials",
  USER_ALREADY_EXISTS: "email_taken",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "email_taken",
  PASSWORD_TOO_SHORT: "weak_password",
  PASSWORD_TOO_LONG: "weak_password",
  INVALID_EMAIL: "invalid_email",
  EMAIL_NOT_VERIFIED: "email_not_verified",
  INVALID_TOKEN: "invalid_token",
  INVALID_OTP: "invalid_code",
  OTP_EXPIRED: "code_expired",
  TOO_MANY_ATTEMPTS: "code_expired",
};

export interface ApiClientOptions {
  /** Where REST paths (`/services`, `/appointments`) are sent. `/api` in the browser (BFF). */
  restBase: string;
  /** Where `/api/auth/*` paths are sent. Empty in the browser, the internal API URL on the server. */
  authBase: string;
  fetch?: typeof fetch;
  /** Extra headers on every request, e.g. the visitor's cookie while rendering on the server. */
  headers?: () => Record<string, string>;
  /**
   * The fetch credentials mode. Defaults to `"include"`: the web authenticates with its session
   * cookie. A client that authenticates with `getAuthorization` passes `"omit"`.
   */
  credentials?: RequestInit["credentials"];
  /**
   * Bearer authentication for clients without a cookie jar (the app). Called before every request;
   * the value (e.g. `Bearer <token>`) is sent as the `authorization` header, and `null` sends none.
   * When the API answers 401 it is called once more with `{ refresh: true }`, so the caller can
   * obtain a fresh token, and the request is retried once with it. Concurrent refreshes are the
   * caller's to coalesce.
   */
  getAuthorization?: (context: { refresh: boolean }) => Promise<string | null>;
  /** Called when a request ends in 401 (after the retry, if any), before the ApiError is thrown. */
  onUnauthorized?: () => void | Promise<void>;
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  signal?: AbortSignal;
  cache?: RequestInit["cache"];
  reviewedGeneration?: string;
  headers?: RequestInit["headers"];
}

function toApiError(status: number, body: unknown, retryAfter: string | null): ApiError {
  const retryAfterSeconds = retryAfter ? Number.parseInt(retryAfter, 10) : undefined;
  const retry = Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : undefined;

  const envelope = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const parsedCode = errorCodeSchema.safeParse(envelope?.code);
  if (parsedCode.success) {
    return new ApiError(
      parsedCode.data,
      status,
      typeof envelope?.message === "string" ? envelope.message : parsedCode.data,
      retry,
    );
  }

  const betterAuth = body as { code?: unknown; message?: unknown } | null;
  if (typeof betterAuth?.code === "string") {
    const mapped = BETTER_AUTH_CODES[betterAuth.code] ?? "unknown";
    const message = typeof betterAuth.message === "string" ? betterAuth.message : betterAuth.code;
    // Better Auth never answers our 429 envelope, but keep the semantic if a proxy added one.
    return new ApiError(status === 429 ? "rate_limited" : mapped, status, message, retry);
  }
  return new ApiError(status === 429 ? "rate_limited" : "unknown", status, `HTTP ${status}`, retry);
}

/**
 * The abort the caller asked for. `DOMException` is checked when the runtime has it (browsers, Bun);
 * runtimes without it (QuickJS) are matched on the error's name.
 */
function isAbortError(error: unknown): boolean {
  if (typeof DOMException !== "undefined")
    return error instanceof DOMException && error.name === "AbortError";
  return error instanceof Error && error.name === "AbortError";
}

/** Extra attempts after a `busy` answer before the error reaches the screen. */
const BUSY_RETRIES = 2;

function isBusy(response: Response, body: unknown) {
  return (
    response.status === 503 &&
    (body as { error?: { code?: unknown } } | null)?.error?.code === "busy"
  );
}

/** `Retry-After` (capped at 5 s), growing per attempt, with jitter so a burst does not return in step. */
export function busyDelayMs(retryAfter: string | null, retry: number, random = Math.random) {
  const seconds = Number.parseInt(retryAfter ?? "", 10);
  const base = Math.min(Number.isFinite(seconds) && seconds >= 0 ? seconds : 1, 5) * 1000;
  return base * (retry + 1) * (0.5 + random());
}

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createApiClient(options: ApiClientOptions) {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  function urlFor(path: string, query?: RequestOptions["query"]): string {
    const base = path.startsWith("/api/auth") ? options.authBase : options.restBase;
    const joined = `${base}${path}`;
    if (!query) return joined;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, String(value));
    }
    const qs = params.toString();
    return qs ? `${joined}?${qs}` : joined;
  }

  async function request<S extends ZodType>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    schema: S,
    body?: unknown,
    requestOptions: RequestOptions = {},
  ): Promise<z.infer<S>> {
    const send = async (
      authorization: string | null,
    ): Promise<{ response: Response; text: string }> => {
      const headers = new Headers(options.headers?.());
      if (authorization !== null) headers.set("authorization", authorization);
      if (requestOptions.headers)
        new Headers(requestOptions.headers).forEach((value, name) => {
          headers.set(name, value);
        });
      headers.set("accept", "application/json");
      if (body !== undefined) headers.set("content-type", "application/json");
      if (requestOptions.reviewedGeneration !== undefined)
        headers.set("x-citame-generation", requestOptions.reviewedGeneration);

      try {
        const response = await doFetch(urlFor(path, requestOptions.query), {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          credentials: options.credentials ?? "include",
          signal: requestOptions.signal,
          ...(requestOptions.cache ? { cache: requestOptions.cache } : {}),
        });
        return { response, text: await response.text() };
      } catch (error) {
        if (requestOptions.signal?.aborted && isAbortError(error)) throw error;
        throw new NetworkError(error);
      }
    };

    const getAuthorization = options.getAuthorization;
    const attempt = async () => {
      let { response, text } = await send(
        getAuthorization ? await getAuthorization({ refresh: false }) : null,
      );
      if (response.status === 401 && getAuthorization) {
        const refreshed = await getAuthorization({ refresh: true });
        if (refreshed !== null) ({ response, text } = await send(refreshed));
      }
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      return { response, parsed };
    };

    let { response, parsed } = await attempt();
    // `busy` means the server rolled everything back, so sending the same request again is safe.
    for (let retry = 0; retry < BUSY_RETRIES && isBusy(response, parsed); retry++) {
      await pause(busyDelayMs(response.headers.get("retry-after"), retry), requestOptions.signal);
      ({ response, parsed } = await attempt());
    }
    if (response.status === 401) await options.onUnauthorized?.();

    if (!response.ok) {
      throw toApiError(response.status, parsed, response.headers.get("retry-after"));
    }
    const result = schema.safeParse(parsed);
    if (!result.success) {
      throw new ResponseShapeError(
        path,
        result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
      );
    }
    return result.data;
  }

  return {
    get: <S extends ZodType>(path: string, schema: S, requestOptions?: RequestOptions) =>
      request("GET", path, schema, undefined, requestOptions),
    post: <S extends ZodType>(path: string, body: unknown, schema: S, o?: RequestOptions) =>
      request("POST", path, schema, body, o),
    patch: <S extends ZodType>(path: string, body: unknown, schema: S, o?: RequestOptions) =>
      request("PATCH", path, schema, body, o),
    put: <S extends ZodType>(path: string, body: unknown, schema: S, o?: RequestOptions) =>
      request("PUT", path, schema, body, o),
    delete: <S extends ZodType>(path: string, schema: S, o?: RequestOptions) =>
      request("DELETE", path, schema, undefined, o),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
