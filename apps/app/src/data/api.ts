/**
 * The typed API client (`@sob/api-client`, shared with the web), authenticated with the device's
 * short-lived bearer tokens. The web's `/api` proxy forwards `Authorization` to the API, so the
 * app talks to the salon's public address as the browser does.
 */
import { ApiError, createApiClient, createEndpoints, NetworkError } from "@sob/api-client";
import { computed } from "nsh";
import { accessToken, account } from "../auth/session";

export type Api = ReturnType<typeof createEndpoints>;

export const api = computed((): Api | null => {
  const current = account();
  if (!current) return null;
  return createEndpoints(
    createApiClient({
      restBase: `${current.server}/api`,
      authBase: current.server,
      credentials: "omit",
      getAuthorization: async ({ refresh }) => {
        const token = await accessToken(refresh);
        return token ? `Bearer ${token}` : null;
      },
    }),
  );
});

/** The API client, for code that only runs signed in. */
export function requireApi(): Api {
  const client = api();
  if (!client) throw new Error("Signed out");
  return client;
}

export type FailureKind =
  "offline" | "conflict" | "forbidden" | "not_found" | "rate_limited" | "busy" | "other";

/** What went wrong with a request, as the screens explain it. */
export function failureKind(error: unknown): FailureKind {
  if (error instanceof NetworkError) return "offline";
  if (error instanceof ApiError) {
    if (error.status === 409 || error.code === "version_conflict") return "conflict";
    if (error.status === 403) return "forbidden";
    if (error.status === 404) return "not_found";
    if (error.status === 429) return "rate_limited";
    if (error.code === "busy") return "busy";
  }
  return "other";
}
