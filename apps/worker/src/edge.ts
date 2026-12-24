import renderer from "#nileo-ssr";
import { createProxy } from "../../web/src/server/proxy";
import { createWebServer } from "../../web/src/server/web-server";
import { parseWidgetOrigins } from "../../web/src/server/widget-policy";
import { bearerMatches } from "../../api/src/security";
import { isDesktopDeviceBearer } from "../../api/src/oauth/desktop-devices";
import { desktopEvents } from "./desktop-stream";
import { operatorAuthorized, transferPath } from "./operator";
import { type Bindings, centres, maxBodyBytes, settings } from "./centres";

declare const NILEO_PUBLIC_FILES: string[];
const publicFiles = new Set(NILEO_PUBLIC_FILES);

const unavailable = () =>
  Response.json(
    { status: "unavailable" },
    {
      status: 503,
      headers: { "cache-control": "no-store", "retry-after": "30" },
    },
  );
const notFound = () => new Response(null, { status: 404 });

export async function boundedRequest(request: Request, limit: number): Promise<Request | null> {
  if (!request.body) return request;
  if (Number(request.headers.get("content-length")) > limit) return null;
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: Buffer.concat(parts),
    redirect: "manual",
  });
}

export default {
  async fetch(inbound: Request, env: Bindings): Promise<Response> {
    try {
      const url = new URL(inbound.url);
      const centre = centres(env.NILEO_CENTRES).find(({ origin }) => origin === url.origin);
      if (!centre) return notFound();
      const values = settings(env, centre);
      const operator = url.pathname === transferPath;
      const metrics = url.pathname === "/_nileo/metrics";
      if (centre.mode === "maintenance" && !operator) return unavailable();
      if (
        metrics &&
        (!values.METRICS_TOKEN ||
          inbound.method !== "GET" ||
          url.search ||
          inbound.headers.has("upgrade") ||
          (inbound.headers.get("origin") ?? centre.origin) !== centre.origin ||
          !bearerMatches(inbound.headers.get("authorization") ?? undefined, values.METRICS_TOKEN))
      )
        return notFound();
      if (operator && !operatorAuthorized(inbound, centre, values.TRANSFER_TOKEN))
        return notFound();
      const ip = inbound.headers.get("cf-connecting-ip");
      const max = operator ? maxBodyBytes : Number(values.HTTP_MAX_BODY_BYTES ?? 1_048_576);
      if (!Number.isSafeInteger(max) || max <= 0 || max > maxBodyBytes) return unavailable();
      const request = await boundedRequest(inbound, max);
      if (!request) return new Response(null, { status: 413 });
      const api = {
        adminOnly: values.NILEO_ADMIN_ONLY === "true",
        origin: centre.origin,
        fetch(req: Request) {
          const upstream = new URL(req.url);
          if (
            upstream.origin !== centre.origin ||
            (upstream.pathname === "/metrics" && !metrics) ||
            (!operator && upstream.pathname.startsWith("/_nileo/"))
          )
            return Promise.resolve(notFound());
          const headers = new Headers(req.headers);
          for (const name of [
            "forwarded",
            "x-forwarded-for",
            "x-real-ip",
            "cf-connecting-ip",
            "x-forwarded-host",
            "x-forwarded-proto",
            "host",
          ])
            headers.delete(name);
          if (ip) headers.set("x-forwarded-for", ip);
          const salon = env.SALONS.get(env.SALONS.idFromName(centre.id));
          if (
            req.method === "GET" &&
            upstream.pathname === "/sync/stream" &&
            !headers.has("upgrade") &&
            !headers.has("origin") &&
            isDesktopDeviceBearer(headers.get("authorization") ?? undefined)
          ) {
            headers.set("upgrade", "websocket");
            return salon
              .fetch(new Request(req, { headers, redirect: "manual" }))
              .then((response) => desktopEvents(response, inbound.signal));
          }
          return salon.fetch(new Request(req, { headers, redirect: "manual" }));
        },
      };
      if (operator) return await api.fetch(request);
      if (metrics)
        return await api.fetch(
          new Request(centre.origin + "/metrics", { headers: request.headers }),
        );
      if (url.pathname.startsWith("/_nileo/")) return notFound();
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (
          request.method !== "GET" ||
          url.pathname !== "/api/sync/stream" ||
          request.headers.get("origin") !== centre.origin
        )
          return new Response(null, { status: 403 });
        return await api.fetch(
          new Request(centre.origin + "/sync/stream", { headers: request.headers }),
        );
      }
      const web = createWebServer({
        clientDir: "/",
        assets: async (req) => {
          if (req.method !== "GET" && req.method !== "HEAD") return null;
          if (!publicFiles.has(new URL(req.url).pathname)) return null;
          const asset = await env.ASSETS.fetch(req);
          return asset.status === 404 ? null : asset;
        },
        api,
        ssr: (req) => renderer.fetch(req),
        proxy: createProxy({
          apiUrl: centre.origin,
          trustProxy: false,
          fetch: (target, init) => api.fetch(new Request(target, init)),
        }),
        hsts: url.protocol === "https:",
        widgetParentOrigins: parseWidgetOrigins(values.BOOKING_WIDGET_ORIGINS),
      });
      return await web.fetch(request, ip ? { address: ip } : null);
    } catch (error) {
      console.error("Nileo edge request failed", error instanceof Error ? error.name : "error");
      return unavailable();
    }
  },
};
