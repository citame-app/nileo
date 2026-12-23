import { expect, test } from "bun:test";
import { desktopEvents } from "../src/desktop-stream";

test("a slow desktop receives the newest pending cursor without reconnecting", async () => {
  let closed = 0;
  const socket = Object.assign(new EventTarget(), {
    readyState: WebSocket.OPEN,
    accept() {},
    close() {
      closed++;
    },
  });
  const response = Object.assign(new Response(), {
    webSocket: socket as unknown as WebSocket,
  });
  response.headers.set("x-nileo-expires-at", String(Date.now() + 60_000));
  const controller = new AbortController();
  const reader = desktopEvents(response, controller.signal).body!.getReader();
  const send = (seq: number) => {
    const data = JSON.stringify({ seq, generation: "initial" });
    socket.dispatchEvent(new MessageEvent("message", { data }));
  };
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  try {
    for (let seq = 1; seq <= 100; seq++) send(seq);
    expect(closed).toBe(0);
    expect(await read()).toContain("id: 1\n");
    expect(await read()).toContain("id: 100\n");
    send(101);
    expect(await read()).toContain("id: 101\n");
    controller.abort();
    expect((await reader.read()).done).toBe(true);
    expect(closed).toBe(1);
  } finally {
    await reader.cancel();
  }
  expect(closed).toBe(1);
});
