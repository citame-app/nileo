// The edge owns the SSE heartbeat. No timer or open HTTP response keeps the salon awake.
export function desktopEvents(upstream: Response, signal: AbortSignal): Response {
  const socket = upstream.webSocket;
  if (!socket) return upstream;
  const expiresAt = Number(upstream.headers.get("x-nileo-expires-at"));
  const encoder = new TextEncoder();
  let closed = false;
  let timer: ReturnType<typeof setTimeout>;
  let end: () => void;
  let pending: Uint8Array | undefined;
  const stop = () => {
    if (closed) return;
    closed = true;
    pending = undefined;
    signal.removeEventListener("abort", end);
    clearTimeout(timer);
    if (socket.readyState === WebSocket.OPEN) socket.close(1000);
  };
  const flush = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (Date.now() >= expiresAt) return end();
    if (pending && controller.desiredSize) {
      const frame = pending;
      pending = undefined;
      controller.enqueue(frame);
    }
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      end = () => {
        if (closed) return;
        stop();
        controller.close();
      };
      function heartbeat() {
        const remaining = expiresAt - Date.now();
        if (!(remaining > 0)) return end();
        timer = setTimeout(
          () => {
            if (closed) return;
            if (Date.now() >= expiresAt) return end();
            if (controller.desiredSize && !pending)
              controller.enqueue(encoder.encode(": ping\n\n"));
            heartbeat();
          },
          Math.min(15_000, remaining),
        );
      }
      socket.addEventListener("close", end);
      socket.addEventListener("error", end);
      socket.addEventListener("message", ({ data }) => {
        if (closed) return;
        if (typeof data !== "string") return end();
        const { seq, generation } = JSON.parse(data);
        const change = JSON.stringify({ seq, generation });
        // A cursor only triggers /sync/pull. One pending head covers the whole burst.
        pending = encoder.encode(`event: change\nid: ${seq}\ndata: ${change}\n\n`);
        flush(controller);
      });
      socket.accept();
      if (signal.aborted) return end();
      signal.addEventListener("abort", end, { once: true });
      heartbeat();
    },
    pull: flush,
    cancel: stop,
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "private, no-store",
      "x-accel-buffering": "no",
    },
  });
}
