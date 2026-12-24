import { afterEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../test/render";
import { InstagramImport } from "./instagram-import";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function openPanel() {
  const details = screen.getByText("Importar desde Instagram").closest("details");
  if (!details) throw new Error("missing details");
  details.open = true;
  fireEvent(details, new Event("toggle"));
}

test("the owner links the account, then imports a post as a private draft", async () => {
  const requests: { method: string; path: string; body: unknown }[] = [];
  let connected = false;
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    requests.push({ method, path: url.pathname, body });
    const status = () => ({
      connected,
      username: connected ? "salon.fixture" : null,
      expiresAt: null,
      canManage: true,
    });
    if (url.pathname === "/api/admin/portfolio/instagram") {
      if (method === "PUT") connected = true;
      return Response.json(status());
    }
    if (url.pathname === "/api/admin/portfolio/instagram/media")
      return Response.json({
        media: [
          {
            id: "18000000000000001",
            caption: "Balayage cobrizo",
            kind: "image",
            imageUrl: "https://scontent.cdninstagram.com/thumb.jpg",
            permalink: null,
            postedAt: "2026-11-20T10:00:00.000Z",
          },
        ],
        next: null,
      });
    if (url.pathname === "/api/admin/portfolio/instagram/import")
      return Response.json(
        {
          id: "0198f5a0-7b1c-7000-8000-000000000501",
          caption: body.caption,
          alt: body.alt,
          serviceId: null,
          serviceName: null,
          width: 1024,
          height: 1024,
          bytes: 90000,
          status: "draft",
          version: 1,
          publishedAt: null,
          createdAt: "2026-12-06T10:00:00.000Z",
        },
        { status: 201 },
      );
    if (url.pathname === "/api/services") return Response.json([]);
    return Response.json({});
  }) as unknown as typeof fetch;
  renderApp(<InstagramImport />, { locale: "es-ES" });
  openPanel();
  const token = await screen.findByLabelText("Token de acceso de Instagram");
  fireEvent.change(token, { target: { value: "IGAAFixtureLongLivedToken0123456789" } });
  fireEvent.click(screen.getByRole("button", { name: "Vincular cuenta" }));
  expect(await screen.findByText("Cuenta vinculada: @salon.fixture")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Importar" }));
  const submit = await screen.findByRole("button", { name: "Importar como borrador privado" });
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Descripción de la imagen"), {
    target: { value: "Melena con mechas cobrizas" },
  });
  fireEvent.click(submit);
  await waitFor(() =>
    expect(requests.find((r) => r.path.endsWith("/import"))?.body).toMatchObject({
      mediaId: "18000000000000001",
      caption: "Balayage cobrizo",
      alt: "Melena con mechas cobrizas",
      serviceId: null,
    }),
  );
});
