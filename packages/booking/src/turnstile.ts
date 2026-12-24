import { BookingError } from "./client.js";
interface Turnstile {
  render(node: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
}
const unavailable = () => new BookingError("challenge_failed");
let loading: Promise<Turnstile> | undefined;
function load() {
  const current = () => (window as Window & { turnstile?: Turnstile }).turnstile;
  const existing = current();
  if (existing) return Promise.resolve(existing);
  if (loading) return loading;
  loading = new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    function fail() {
      clearTimeout(timer);
      script.remove();
      loading = undefined;
      reject(unavailable());
    }
    const timer = setTimeout(fail, 15000);
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onerror = fail;
    script.onload = () => {
      clearTimeout(timer);
      const api = current();
      if (api) resolve(api);
      else fail();
    };
    document.head.append(script);
  });
  return loading;
}

/** One new challenge per send. Keep Cloudflare's iframe outside the shadow root. */
export async function challenge(
  host: HTMLElement,
  sitekey: string,
  language: string,
  signal: AbortSignal,
) {
  const api = await load();
  signal.throwIfAborted();
  const node = document.createElement("div");
  node.slot = "challenge";
  host.append(node);
  let id: string | undefined;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
  try {
    return await new Promise<string>((resolve, reject) => {
      const fail = () => reject(unavailable());
      timeout.addEventListener("abort", fail, { once: true });
      id = api.render(node, {
        sitekey,
        language,
        action: "nileo_booking",
        size: host.clientWidth < 380 ? "compact" : "normal",
        callback: resolve,
        "error-callback": fail,
        "expired-callback": fail,
        "timeout-callback": fail,
        retry: "never",
        "response-field": false,
      });
      node.scrollIntoView({ block: "nearest" });
    });
  } catch {
    throw unavailable();
  } finally {
    if (id) api.remove(id);
    node.remove();
  }
}
