import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ApiError, busyDelayMs, createApiClient, NetworkError, ResponseShapeError } from "./client";

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });

interface Call {
  url: string;
  init: RequestInit;
}

function clientWith(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const client = createApiClient({
    restBase: "/api",
    authBase: "",
    fetch: (async (url: string, init: RequestInit = {}) => {
      const call = { url, init };
      calls.push(call);
      return respond(call);
    }) as unknown as typeof fetch,
  });
  return { client, calls };
}

const thing = z.object({ id: z.number() });

const busy = () =>
  json(
    { error: { code: "busy", message: "The centre is very busy right now." } },
    { status: 503, headers: { "content-type": "application/json", "retry-after": "0" } },
  );

describe("busy answers", () => {
  test("a busy server is asked again and the second answer wins", async () => {
    let n = 0;
    const { client, calls } = clientWith(() =>
      n++ === 0 ? busy() : json({ id: 7 }, { status: 201 }),
    );
    expect(await client.post("/appointments", { a: 1 }, thing)).toEqual({ id: 7 });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.init.body).toBe(calls[0]?.init.body as string);
  });
  test("after two retries the busy error reaches the caller", async () => {
    const { client, calls } = clientWith(busy);
    const error = await client.post("/appointments", {}, thing).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("busy");
    expect((error as ApiError).status).toBe(503);
    expect(calls).toHaveLength(3);
  });
  test("other 503 answers are not retried", async () => {
    const { client, calls } = clientWith(() =>
      json({ error: { code: "payment_unavailable", message: "x" } }, { status: 503 }),
    );
    await client.post("/x", {}, thing).catch(() => undefined);
    expect(calls).toHaveLength(1);
  });
  test("the wait follows Retry-After, grows per attempt and is capped", () => {
    expect(busyDelayMs("1", 0, () => 0.5)).toBe(1000);
    expect(busyDelayMs("1", 1, () => 0.5)).toBe(2000);
    expect(busyDelayMs("60", 0, () => 0.5)).toBe(5000);
    expect(busyDelayMs(null, 0, () => 0)).toBe(500);
  });
});

describe("api client requests", () => {
  test("fresh source checks explicitly bypass HTTP caches", async () => {
    const { client, calls } = clientWith(() => json({ id: 7 }));
    await client.get("/services", thing, { cache: "no-store" });
    expect(calls[0]?.init.cache).toBe("no-store");
  });
  test("prefixes REST paths with the same-origin base and validates the response", async () => {
    const { client, calls } = clientWith(() => json({ id: 7 }));
    expect(await client.get("/services", thing)).toEqual({ id: 7 });
    expect(calls[0]?.url).toBe("/api/services");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.credentials).toBe("include");
  });

  test("auth paths are not prefixed twice", async () => {
    const { client, calls } = clientWith(() => json({ id: 1 }));
    await client.post("/api/auth/sign-in/email", { email: "a@b.co" }, thing);
    expect(calls[0]?.url).toBe("/api/auth/sign-in/email");
  });

  test("serializes query parameters and drops undefined ones", async () => {
    const { client, calls } = clientWith(() => json({ id: 1 }));
    await client.get("/availability", thing, {
      query: { serviceIds: "a,b", staffId: undefined, date: "2026-03-09" },
    });
    expect(calls[0]?.url).toBe("/api/availability?serviceIds=a%2Cb&date=2026-03-09");
  });

  test("sends JSON bodies with a content type", async () => {
    const { client, calls } = clientWith(() => json({ id: 2 }));
    await client.patch("/appointments/x", { version: 1 }, thing);
    expect(calls[0]?.init.method).toBe("PATCH");
    expect(calls[0]?.init.body).toBe('{"version":1}');
    expect(new Headers(calls[0]?.init.headers).get("content-type")).toBe("application/json");
  });

  test("an absolute server base is used as is for REST and auth", async () => {
    const calls: string[] = [];
    const client = createApiClient({
      restBase: "http://api:3000",
      authBase: "http://api:3000",
      fetch: (async (url: string) => {
        calls.push(url);
        return json({ id: 1 });
      }) as unknown as typeof fetch,
    });
    await client.get("/me", thing);
    await client.post("/api/auth/sign-out", {}, thing);
    expect(calls).toEqual(["http://api:3000/me", "http://api:3000/api/auth/sign-out"]);
  });

  test("forwards extra headers such as the session cookie during SSR", async () => {
    const calls: Call[] = [];
    const client = createApiClient({
      restBase: "http://api:3000",
      authBase: "http://api:3000",
      headers: () => ({ cookie: "session=abc" }),
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return json({ id: 1 });
      }) as unknown as typeof fetch,
    });
    await client.get("/me", thing);
    expect(new Headers(calls[0]?.init.headers).get("cookie")).toBe("session=abc");
  });
});

describe("api client errors", () => {
  test("maps the stable error envelope to a typed ApiError", async () => {
    const { client } = clientWith(() =>
      json({ error: { code: "slot_taken", message: "Slot already booked" } }, { status: 409 }),
    );
    const error = await client.post("/appointments", {}, thing).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("slot_taken");
    expect(error.status).toBe(409);
    expect(error.message).toBe("Slot already booked");
  });

  test("reads Retry-After on a 429", async () => {
    const { client } = clientWith(() =>
      json(
        { error: { code: "rate_limited", message: "Too many requests" } },
        { status: 429, headers: { "retry-after": "42", "content-type": "application/json" } },
      ),
    );
    const error = await client.get("/services", thing).catch((e) => e);
    expect(error.code).toBe("rate_limited");
    expect(error.retryAfterSeconds).toBe(42);
  });

  test("maps Better Auth error bodies to stable auth codes", async () => {
    const { client } = clientWith(() =>
      json(
        { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" },
        { status: 401 },
      ),
    );
    const error = await client.post("/api/auth/sign-in/email", {}, thing).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("invalid_credentials");
    expect(error.status).toBe(401);
  });

  test("maps the verification and token errors Better Auth raises", async () => {
    for (const [code, expected] of [
      ["EMAIL_NOT_VERIFIED", "email_not_verified"],
      ["INVALID_TOKEN", "invalid_token"],
    ] as const) {
      const { client } = clientWith(() => json({ code, message: code }, { status: 403 }));
      const error = await client.post("/api/auth/sign-in/email", {}, thing).catch((e) => e);
      expect(error.code).toBe(expected);
    }
  });

  test("maps duplicate email and weak password from Better Auth", async () => {
    for (const [code, expected] of [
      ["USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", "email_taken"],
      ["USER_ALREADY_EXISTS", "email_taken"],
      ["PASSWORD_TOO_SHORT", "weak_password"],
      ["PASSWORD_TOO_LONG", "weak_password"],
    ] as const) {
      const { client } = clientWith(() => json({ code, message: "x" }, { status: 422 }));
      const error = await client.post("/api/auth/sign-up/email", {}, thing).catch((e) => e);
      expect(error.code).toBe(expected);
    }
  });

  test("an unknown error body still yields an ApiError with the status", async () => {
    const { client } = clientWith(() => new Response("Bad Gateway", { status: 502 }));
    const error = await client.get("/services", thing).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("unknown");
    expect(error.status).toBe(502);
  });

  test("a 200 that breaks the contract is a ResponseShapeError", async () => {
    const { client } = clientWith(() => json({ id: "not a number" }));
    const error = await client.get("/services", thing).catch((e) => e);
    expect(error).toBeInstanceOf(ResponseShapeError);
  });

  test("a failing fetch is a NetworkError, distinct from API errors", async () => {
    const client = createApiClient({
      restBase: "/api",
      authBase: "",
      fetch: (async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch,
    });
    const error = await client.get("/services", thing).catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error).not.toBeInstanceOf(ApiError);
  });
});

describe("api client bearer authentication", () => {
  const unauthorized = () =>
    json({ error: { code: "unauthorized", message: "Sign in first" } }, { status: 401 });

  function bearerClient(
    respond: (call: Call) => Response | Promise<Response>,
    tokens: string[],
    onUnauthorized?: () => void,
  ) {
    const calls: Call[] = [];
    const asked: boolean[] = [];
    let current = 0;
    const client = createApiClient({
      restBase: "https://nileo.example/api",
      authBase: "https://nileo.example",
      credentials: "omit",
      getAuthorization: async ({ refresh }) => {
        asked.push(refresh);
        if (refresh) current += 1;
        const token = tokens[current];
        return token ? `Bearer ${token}` : null;
      },
      onUnauthorized,
      fetch: (async (url: string, init: RequestInit = {}) => {
        const call = { url, init };
        calls.push(call);
        return respond(call);
      }) as unknown as typeof fetch,
    });
    return { client, calls, asked };
  }

  const authorization = (call: Call | undefined) =>
    new Headers(call?.init.headers).get("authorization");

  test("sends the bearer token and omits cookies", async () => {
    const { client, calls, asked } = bearerClient(() => json({ id: 1 }), ["first"]);
    expect(await client.get("/me", thing)).toEqual({ id: 1 });
    expect(calls[0]?.url).toBe("https://nileo.example/api/me");
    expect(calls[0]?.init.credentials).toBe("omit");
    expect(authorization(calls[0])).toBe("Bearer first");
    expect(asked).toEqual([false]);
  });

  test("asks for the token on every request", async () => {
    const { client, asked } = bearerClient(() => json({ id: 1 }), ["first"]);
    await client.get("/me", thing);
    await client.post("/appointments", { a: 1 }, thing);
    expect(asked).toEqual([false, false]);
  });

  test("a 401 refreshes the token once and retries the request with it", async () => {
    let unauthorizedCalls = 0;
    const { client, calls, asked } = bearerClient(
      (call) => (authorization(call) === "Bearer second" ? json({ id: 2 }) : unauthorized()),
      ["first", "second"],
      () => {
        unauthorizedCalls += 1;
      },
    );
    expect(await client.post("/appointments", { a: 1 }, thing)).toEqual({ id: 2 });
    expect(calls.map(authorization)).toEqual(["Bearer first", "Bearer second"]);
    expect(calls[1]?.init.body).toBe('{"a":1}');
    expect(calls[1]?.init.method).toBe("POST");
    expect(asked).toEqual([false, true]);
    expect(unauthorizedCalls).toBe(0);
  });

  test("a second 401 is an unauthorized ApiError and calls onUnauthorized", async () => {
    let unauthorizedCalls = 0;
    const { client, calls } = bearerClient(unauthorized, ["first", "second"], () => {
      unauthorizedCalls += 1;
    });
    const error = await client.get("/me", thing).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("unauthorized");
    expect(error.status).toBe(401);
    expect(calls).toHaveLength(2);
    expect(unauthorizedCalls).toBe(1);
  });

  test("no token after the refresh gives up without retrying", async () => {
    const { client, calls } = bearerClient(unauthorized, ["first"]);
    const error = await client.get("/me", thing).catch((e) => e);
    expect(error.code).toBe("unauthorized");
    expect(calls).toHaveLength(1);
  });

  test("without a token no authorization header is sent", async () => {
    const { client, calls } = bearerClient(() => json({ id: 1 }), []);
    await client.get("/public/salon", thing);
    expect(authorization(calls[0])).toBeNull();
  });

  test("the cookie client does not retry a 401", async () => {
    const { client, calls } = clientWith(unauthorized);
    const error = await client.get("/me", thing).catch((e) => e);
    expect(error.code).toBe("unauthorized");
    expect(calls).toHaveLength(1);
    expect(authorization(calls[0])).toBeNull();
  });

  test("an abort is rethrown as is, not wrapped in a NetworkError", async () => {
    const controller = new AbortController();
    const client = createApiClient({
      restBase: "/api",
      authBase: "",
      fetch: (async () => {
        controller.abort();
        throw new DOMException("The operation was aborted.", "AbortError");
      }) as unknown as typeof fetch,
    });
    const error = await client
      .get("/services", thing, { signal: controller.signal })
      .catch((e) => e);
    expect(error).toBeInstanceOf(DOMException);
    expect(error.name).toBe("AbortError");
  });
});
