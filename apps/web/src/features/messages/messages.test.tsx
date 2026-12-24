import { afterEach, expect, mock, test } from "bun:test";
import type { Message } from "@sob/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { renderApp } from "../../../test/render";
import { MessageInbox } from "./inbox";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const CLIENT = "0198f5a0-7b1c-7000-8000-000000000301";

function InboxHarness() {
  const [selected, setSelected] = useState<string>();
  return <MessageInbox selected={selected} onSelect={setSelected} />;
}

test("the salon opens an unread conversation, marks it read and answers", async () => {
  const requests: { method: string; path: string; body: unknown }[] = [];
  let unread = 1;
  const messages: Message[] = [
    {
      id: "0198f5a0-7b1c-7000-8000-000000000401",
      author: "client",
      staffName: null,
      body: "¿Tenéis hueco el sábado?",
      createdAt: "2026-12-05T10:00:00.000Z",
    },
  ];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    requests.push({ method, path: url.pathname, body });
    if (url.pathname === "/api/admin/messages")
      return Response.json({
        threads: [
          {
            clientId: CLIENT,
            clientName: "Lucía",
            lastAuthor: "client",
            preview: messages.at(-1)?.body,
            lastAt: "2026-12-05T10:00:00.000Z",
            unread,
          },
        ],
        total: 1,
        page: 1,
        pageSize: 25,
        unreadThreads: unread ? 1 : 0,
      });
    if (url.pathname === `/api/admin/messages/${CLIENT}/read`) unread = 0;
    if (url.pathname === `/api/admin/messages/${CLIENT}` && method === "POST")
      messages.push({
        id: "0198f5a0-7b1c-7000-8000-000000000402",
        author: "staff",
        staffName: "Ana",
        body: body.body,
        createdAt: "2026-12-05T10:05:00.000Z",
      });
    if (url.pathname.startsWith(`/api/admin/messages/${CLIENT}`))
      return Response.json({ messages, hasEarlier: false, unread, clientName: "Lucía" });
    return Response.json({});
  }) as unknown as typeof fetch;
  renderApp(<InboxHarness />, { locale: "es-ES" });
  fireEvent.click(await screen.findByRole("button", { name: /Lucía/ }));
  expect(await screen.findByText("¿Tenéis hueco el sábado?", { selector: "p" })).toBeTruthy();
  await waitFor(() =>
    expect(requests.some((r) => r.path === `/api/admin/messages/${CLIENT}/read`)).toBe(true),
  );
  fireEvent.change(screen.getByLabelText("Mensaje"), { target: { value: "Sí, a las 11:00." } });
  fireEvent.click(screen.getByRole("button", { name: "Enviar" }));
  expect(await screen.findByText("Sí, a las 11:00.")).toBeTruthy();
  expect(
    requests.find((r) => r.method === "POST" && r.path === `/api/admin/messages/${CLIENT}`)?.body,
  ).toMatchObject({ body: "Sí, a las 11:00." });
});
