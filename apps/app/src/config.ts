import { APP_CLIENT_ID, APP_SIGN_IN_SCOPE } from "@sob/contracts";

/** The app's OAuth client (ADR 0033): a public client, so PKCE stands in for a secret. */
export const OAUTH_CLIENT_ID = APP_CLIENT_ID;
export const OAUTH_SCOPE = APP_SIGN_IN_SCOPE;
/** Phones get the sign-in result through the `citame` scheme (`nsh.json` `"schemes"`). */
export const OAUTH_REDIRECT_URI = "citame://oauth/callback";
/**
 * The desktops get it through a one-shot listener on `127.0.0.1` (`citame-native`'s `Loopback`):
 * `http://127.0.0.1:<port>` and this path.
 */
export const LOOPBACK_CALLBACK_PATH = "/callback";

/** Whether `os` signs in through the loopback redirect (the desktops) rather than the scheme. */
export const usesLoopbackSignIn = (os: string) =>
  os === "macos" || os === "windows" || os === "linux";

/** Hosts reachable over plain HTTP: a server on this machine, or on the host of an Android emulator. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "10.0.2.2", "[::1]"]);

/**
 * The salon's Nileo address as typed ("salon.example.com", "https://salon.example.com/"),
 * as an origin (`https://salon.example.com`), or null when it cannot be one. Only local hosts
 * may use HTTP: a token never crosses the network in the clear.
 */
export function normalizeServer(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)) return url.origin;
  return null;
}
