import type { ChainCentreError, IntegrationScope } from "@sob/contracts";
import type { chainCentre, Database } from "@sob/db";
import type { ZodType, z } from "zod";
import {
  type Fetch,
  type Lookup,
  openText,
  publicHttpsUrl,
  readCapped,
  resolvesPublic,
  sealText,
  systemLookup,
} from "../../outbound";

/** Requests from this centre to the other centres of its chain, with the key each one gave. */
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 8_000;
const PURPOSE = { salt: "sob.chain", info: "chain-centre-key-v1" };

export interface ChainDeps {
  db: Database;
  secret: string;
  now: () => Date;
  /** Origin of this installation, so a centre cannot add itself. */
  ownOrigin?: string;
  fetch?: Fetch;
  local?: (origin: string) => Fetch | undefined;
  lookup?: Lookup;
}

export type Centre = typeof chainCentre.$inferSelect;
export type Remote<T> =
  { data: T } | { error: ChainCentreError; status?: number; code?: string; message?: string };

export const sealKey = (deps: ChainDeps, key: string) => sealText(deps.secret, PURPOSE, key);
export const openKey = (deps: ChainDeps, centre: Centre) =>
  openText(deps.secret, PURPOSE, centre.sealedKey);

/**
 * Calls `/api/integrations/v1/chain/<path>` on another centre. Only public https addresses are
 * reached and redirects are not followed: the address must be the real one.
 */
export async function callCentre<S extends ZodType>(
  deps: ChainDeps,
  origin: string,
  key: string,
  path: string,
  schema: S,
  init: { method?: "GET" | "POST"; query?: Record<string, string>; body?: unknown } = {},
): Promise<Remote<z.infer<S>>> {
  const url = publicHttpsUrl(`${origin}/api/integrations/v1/chain/${path}`);
  if (!url) return { error: "unreachable" };
  if (init.query) url.search = new URLSearchParams(init.query).toString();
  const internal = deps.local?.(url.origin);
  if (!internal && (await resolvesPublic(url, deps.lookup ?? systemLookup)) !== "public")
    return { error: "unreachable" };
  let response: Response;
  try {
    response = await (internal ?? deps.fetch ?? fetch)(url.toString(), {
      method: init.method ?? "GET",
      redirect: "manual",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${key}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { error: "unreachable" };
  }
  let text: string | null;
  try {
    text = await readCapped(response, MAX_BYTES);
  } catch {
    return { error: "unreachable" };
  }
  if (response.status === 401) return { error: "rejected", status: 401 };
  if (!response.ok) {
    let code: string | undefined;
    let message: string | undefined;
    try {
      const body = JSON.parse(text ?? "") as { error?: { code?: string; message?: string } };
      code = body.error?.code;
      message = body.error?.message?.slice(0, 300);
    } catch {}
    if (response.status === 403) return { error: "not_shared", status: 403, code, message };
    return {
      error: response.status >= 500 || !code ? "unreachable" : "invalid",
      status: response.status,
      code,
      message,
    };
  }
  try {
    const parsed = text === null ? null : schema.safeParse(JSON.parse(text));
    return parsed?.success ? { data: parsed.data } : { error: "invalid" };
  } catch {
    return { error: "invalid" };
  }
}

/**
 * The same call with a linked centre's stored key, refusing early when the key lacks the scope.
 * A null scope is for calls any chain key may make.
 */
export async function callLinked<S extends ZodType>(
  deps: ChainDeps,
  centre: Centre,
  scope: IntegrationScope | null,
  path: string,
  schema: S,
  init?: Parameters<typeof callCentre>[5],
): Promise<Remote<z.infer<S>>> {
  if (scope && !centre.scopes.includes(scope)) return { error: "not_shared" };
  let key: string;
  try {
    key = openKey(deps, centre);
  } catch {
    return { error: "invalid" };
  }
  return callCentre(deps, centre.url, key, path, schema, init);
}
