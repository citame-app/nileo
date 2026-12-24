import { timingSafeEqual } from "node:crypto";
import { Controller, releaseVersion, stable } from "./controller";

type Get = (url: string, options: RequestInit) => Promise<Response>;
const options = () => ({
  signal: AbortSignal.timeout(10000),
  redirect: "error" as const,
  headers: { "user-agent": "Nileo-Updater", "cache-control": "no-cache" },
});
export async function latest(get: Get = fetch) {
  const res = await get("https://api.github.com/repos/citame-app/nileo/releases/latest", options());
  if (res.status === 404) return null;
  if (!res.ok) throw Error("Release check failed");
  return releaseVersion(await res.json());
}
export async function readVersion(url: string, get: Get = fetch) {
  const res = await get(url, options());
  const version = res.headers.get("x-nileo-version");
  if (!res.ok || !stable(version) || ((await res.json()) as { status: string }).status !== "ready")
    throw Error("Installation unavailable");
  return version;
}

export function handler(controller: Controller, token: string) {
  const key = Buffer.from("Bearer " + token);
  return async (req: Request) => {
    const reply = (status: number) =>
      Response.json(status < 300 ? controller.status() : { error: "Update request rejected" }, {
        status,
        headers: { "cache-control": "no-store" },
      });
    const auth = Buffer.from(req.headers.get("authorization") ?? "");
    if (auth.length !== key.length || !timingSafeEqual(auth, key)) return reply(401);
    if (new URL(req.url).pathname !== "/updates") return reply(404);
    if (req.method === "GET") return reply(200);
    if (req.method !== "POST") return reply(405);
    if (req.headers.get("content-type")?.split(";")[0] !== "application/json") return reply(415);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return reply(400);
    const count = Object.keys(body).length;
    try {
      if (body.action === "check" && count === 1) {
        await controller.check(true);
        return reply(200);
      }
      if (
        body.action === "schedule" &&
        count === 3 &&
        typeof body.automatic === "boolean" &&
        typeof body.hour === "number"
      ) {
        controller.schedule(body.automatic, body.hour);
        return reply(200);
      }
      if (
        body.action === "install" &&
        count === 3 &&
        stable(body.version) &&
        typeof body.backup === "boolean"
      ) {
        void controller
          .install(body.version, body.backup)
          .catch(() => console.error("Update state unavailable"));
        return reply(202);
      }
      return reply(400);
    } catch {
      return reply(409);
    }
  };
}
