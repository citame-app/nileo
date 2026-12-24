import { bearerMatches } from "../../api/src/security";
import { transfer, TransferError, type Storage } from "./transfer";
import type { Centre } from "./centres";

export const transferPath = "/_nileo/transfer";
const headers = { "cache-control": "private, no-store" };

export function operatorAuthorized(request: Request, centre: Centre, key?: string) {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  return (
    centre.mode === "maintenance" &&
    url.origin === centre.origin &&
    (!origin || origin === centre.origin) &&
    request.method === "POST" &&
    url.pathname === transferPath &&
    !url.search &&
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ===
      "application/json" &&
    !!key &&
    key.length >= 32 &&
    !/\s/.test(key) &&
    bearerMatches(request.headers.get("authorization") ?? undefined, key)
  );
}

export async function operatorRequest(
  storage: Storage,
  request: Request,
  centre: Centre,
  key?: string,
) {
  if (!operatorAuthorized(request, centre, key))
    return new Response(null, { status: 404, headers });
  try {
    const input = await request.json();
    const result = await transfer(
      storage,
      { salonId: centre.id, generation: centre.generation },
      input,
    );
    return Response.json(result, { headers });
  } catch (error) {
    const code = error instanceof TransferError ? error.code : "transfer_failed";
    return Response.json({ error: code }, { status: 409, headers });
  }
}
