import type { LiveSource } from "./live-connection";

const streamPath = "/api/sync/stream";

export function openLiveSource(): LiveSource {
  const events = () => new EventSource(streamPath);
  if (import.meta.env.VITE_NILEO_SYNC !== "websocket" || typeof WebSocket === "undefined")
    return events();
  const url = new URL(streamPath, location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  try {
    return connectSocket(new WebSocket(url), events);
  } catch {
    return events();
  }
}

type Socket = Pick<WebSocket, "addEventListener" | "readyState" | "close">;

export function connectSocket(socket: Socket, fallback: () => LiveSource): LiveSource {
  let stopped = false;
  let events: LiveSource | undefined;
  let change: ((event: MessageEvent<string>) => void) | undefined;
  const source: LiveSource = {
    get readyState() {
      if (stopped) return 2;
      return events?.readyState ?? (socket.readyState === 1 ? 1 : 0);
    },
    onopen: null,
    onerror: null,
    addEventListener(_type, listener) {
      change = listener;
    },
    close() {
      if (stopped) return;
      stopped = true;
      if (events) events.close();
      else socket.close();
    },
  };
  socket.addEventListener("open", (event) => {
    if (!stopped && !events) source.onopen?.(event);
  });
  socket.addEventListener("message", (event) => {
    if (!stopped && !events) change?.(event);
  });
  socket.addEventListener("close", (event) => {
    if (stopped || events) return;
    source.onerror?.(event);
    if (stopped) return;
    events = fallback();
    events.onopen = (event) => {
      if (!stopped) source.onopen?.(event);
    };
    events.onerror = (event) => {
      if (!stopped) source.onerror?.(event);
    };
    events.addEventListener("change", (event) => {
      if (!stopped) change?.(event);
    });
  });
  return source;
}
