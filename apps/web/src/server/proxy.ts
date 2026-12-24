/**
 * Same-origin BFF: the web server forwards `/api/*` to the Hono API so the browser only talks
 * to its own origin (first-party cookies, no CORS).
 *
 * - `/api/auth/*` is forwarded unchanged (Better Auth is mounted there in the API).
 * - every other `/api/<path>` is forwarded as `/<path>` (the API's REST routes live at the root).
 * - the desktop's `/me` and sync paths are also accepted at the same origin.
 * - `/mcp` and `/.well-known/*` are forwarded unchanged. The OAuth issuer and the MCP resource
 *   are public URLs on this origin (ADR 0009), and RFC 8414 / RFC 9728 put their metadata under
 *   the origin's `/.well-known/`, so the browser-facing origin has to serve them.
 *
 * TRUST_PROXY: the API reads the client IP from the LAST `X-Forwarded-For` entry when it runs with
 * `TRUST_PROXY=true`. This proxy is that single trusted hop, so it REPLACES the header with one
 * entry: the address it determined for the visitor. Inbound `X-Forwarded-For` values are never
 * passed through, so a visitor cannot choose the identity the API rate-limits. When the web
 * server itself sits behind an edge proxy you operate, set `WEB_TRUST_PROXY=true` and the visitor
 * is the last inbound entry instead of the socket address.
 */
import { DESKTOP_PROXY_ROUTE } from "@sob/contracts";
import { visitorAddress } from "./client-address";

export { DESKTOP_PROXY_ROUTE };

const UPSTREAM_IDLE_TIMEOUT_MS = 20_000;

const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
];

export interface ProxyOptions {
  /** Internal URL of the Hono API, e.g. `http://api:3000`. */
  apiUrl: string;
  /** The web server is behind an edge proxy that appends to `X-Forwarded-For`. */
  trustProxy: boolean;
  /** Idle deadline while forwarding the body and waiting for response headers. */
  upstreamIdleTimeoutMs?: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export function createProxy({
  apiUrl,
  trustProxy,
  upstreamIdleTimeoutMs = UPSTREAM_IDLE_TIMEOUT_MS,
  fetch: doFetch = fetch,
}: ProxyOptions) {
  const base = apiUrl.replace(/\/+$/, "");

  function isPassthrough(url: URL): boolean {
    return (
      url.pathname === "/mcp" ||
      url.pathname.startsWith("/mcp/") ||
      url.pathname.startsWith("/.well-known/") ||
      DESKTOP_PROXY_ROUTE.test(url.pathname)
    );
  }

  /** Operational endpoints of the API that must never be reachable from the public origin. */
  function isInternalOnly(url: URL): boolean {
    return url.pathname === "/api/metrics" || url.pathname.startsWith("/api/metrics/");
  }

  function matches(url: URL): boolean {
    return url.pathname === "/api" || url.pathname.startsWith("/api/") || isPassthrough(url);
  }

  function targetFor(url: URL): string {
    if (isPassthrough(url)) return `${base}${url.pathname}${url.search}`;
    const path = url.pathname.slice("/api".length) || "/";
    const upstreamPath = path.startsWith("/auth/") || path === "/auth" ? `/api${path}` : path;
    return `${base}${upstreamPath}${url.search}`;
  }

  async function handle(request: Request, socketAddress: string | null): Promise<Response> {
    const url = new URL(request.url);
    if (isInternalOnly(url)) {
      return Response.json(
        { error: { code: "not_found", message: "Route not found" } },
        { status: 404 },
      );
    }
    const headers = new Headers(request.headers);
    for (const name of HOP_BY_HOP) headers.delete(name);
    // The API is on the internal network: skip compression so the body streams back untouched.
    headers.set("accept-encoding", "identity");
    const address = visitorAddress(request, socketAddress, trustProxy);
    if (address) headers.set("x-forwarded-for", address);
    headers.set("x-forwarded-host", url.host);
    headers.set("x-forwarded-proto", url.protocol.replace(":", ""));

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const deadline = new AbortController();
    const expire = () => deadline.abort();
    let timeout: ReturnType<typeof setTimeout> | undefined = setTimeout(
      expire,
      upstreamIdleTimeoutMs,
    );
    function recordProgress() {
      if (timeout === undefined) return;
      clearTimeout(timeout);
      timeout = setTimeout(expire, upstreamIdleTimeoutMs);
    }
    try {
      const body = hasBody
        ? request.body?.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                controller.enqueue(chunk);
                if (chunk.byteLength > 0) recordProgress();
              },
              flush: recordProgress,
            }),
          )
        : undefined;
      const upstream = await doFetch(targetFor(url), {
        method: request.method,
        headers,
        body,
        redirect: "manual",
        // Let an accepted write finish when the downstream client disconnects.
        signal: hasBody ? deadline.signal : AbortSignal.any([request.signal, deadline.signal]),
        // Required by the fetch spec when streaming a request body.
        ...(hasBody ? { duplex: "half" } : {}),
      } as RequestInit);
      const responseHeaders = new Headers(upstream.headers);
      responseHeaders.delete("content-length");
      responseHeaders.delete("content-encoding");
      responseHeaders.delete("transfer-encoding");
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      if (!hasBody && request.signal.aborted) return new Response(null, { status: 503 });
      const timedOut = deadline.signal.aborted;
      console.error(
        JSON.stringify({
          time: new Date().toISOString(),
          level: "error",
          msg: timedOut ? "api proxy timed out before response headers" : "api proxy failed",
          component: "web",
          requestId: headers.get("x-request-id"),
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
      return Response.json(
        { error: { code: "internal_error", message: "The API is unavailable" } },
        { status: timedOut ? 504 : 502, headers: { "cache-control": "no-store" } },
      );
    } finally {
      // A deadline for headers must never cancel an established event stream.
      clearTimeout(timeout);
      timeout = undefined;
    }
  }

  return { matches, handle };
}
