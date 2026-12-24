import { expect, mock, test } from "bun:test";
import type { LiveSource } from "./live-connection";
import { connectSocket } from "./live-source";

class Socket extends EventTarget {
  readyState: WebSocket["readyState"] = 0;
  close = mock(() => {
    this.dispatchEvent(new Event("close"));
  });
}

function fixture() {
  const socket = new Socket();
  let deliver: ((event: MessageEvent<string>) => void) | undefined;
  const events: LiveSource = {
    readyState: 1,
    onopen: null,
    onerror: null,
    close: mock(),
    addEventListener: (_, listener) => {
      deliver = listener;
    },
  };
  const fallback = mock(() => events);
  const source = connectSocket(socket, fallback);
  const hints: string[] = [];
  source.addEventListener("change", (message) => hints.push(message.data));
  source.onopen = mock();
  source.onerror = mock();
  return {
    socket,
    source,
    events,
    hints,
    fallback,
    nudge: () => deliver?.(new MessageEvent("change", { data: "2" })),
  };
}

test("a dropped socket switches to SSE once and retains the calendar cursor listener", () => {
  const { socket, source, events, hints, fallback, nudge } = fixture();
  expect(source.readyState).toBe(0);
  socket.readyState = 1;
  socket.dispatchEvent(new Event("open"));
  expect(source.readyState).toBe(1);
  socket.dispatchEvent(new MessageEvent("message", { data: "1" }));
  socket.readyState = 3;
  socket.dispatchEvent(new Event("close"));
  socket.dispatchEvent(new Event("close"));
  expect(fallback).toHaveBeenCalledTimes(1);
  expect(source.onerror).toHaveBeenCalledTimes(1);
  events.onopen?.(new Event("open"));
  expect(source.onopen).toHaveBeenCalledTimes(2);
  nudge();
  source.close();
  nudge();
  expect(hints).toEqual(["1", "2"]);
  expect(events.close).toHaveBeenCalledTimes(1);
  expect(source.readyState).toBe(2);
});

test("sign-out closes the socket without opening a new stream", () => {
  const { socket, source, fallback, hints } = fixture();
  source.close();
  source.close();
  socket.dispatchEvent(new MessageEvent("message", { data: "private" }));
  expect(hints).toEqual([]);
  expect(fallback).not.toHaveBeenCalled();
  expect(socket.close).toHaveBeenCalledTimes(1);
});
