import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "../../../test/render";
import { AdminShell } from "./shell";

const originalFetch = globalThis.fetch;
let requests: { url: string; method: string }[];

const centre = (id: string, name: string, url: string, scopes: string[]) => ({
  id,
  name,
  url,
  keyPrefix: "ctm_abcdefgh",
  scopes,
  address: null,
  showInBooking: true,
  createdAt: "2026-12-01T10:00:00.000Z",
  lastSeenAt: null,
  lastError: null,
});

beforeEach(() => {
  requests = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    requests.push({ url, method });
    if (method === "POST" && url.endsWith("/sign-in"))
      return Response.json({
        ticket: "a".repeat(43),
        enterUrl: "https://centro2.example/api/chain/enter",
      });
    if (url.includes("/admin/chain/centres"))
      return Response.json({
        centres: [
          centre("01a24d33-2b93-7082-9c6d-5b15abe81f01", "Centro 2", "https://centro2.example", [
            "chain:read",
            "chain:sign-in",
          ]),
          centre("01a24d33-2b93-7082-9c6d-5b15abe81f02", "Centro 3", "https://centro3.example", [
            "chain:read",
          ]),
        ],
      }) as Response;
    return Response.json({}) as Response;
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("the owner switches to another centre from the sidebar", async () => {
  renderApp(
    <AdminShell role="owner" active="calendar">
      <p>content</p>
    </AdminShell>,
  );
  const sidebar = screen.getByRole("navigation", {
    name: "Dashboard sections",
  });
  fireEvent.click(await within(sidebar).findByRole("button", { name: "Switch centre" }));
  const list = await screen.findByRole("list", { name: "Your other centres" });
  expect(within(list).getByRole("link", { name: "Open Centro 3" })).toHaveAttribute(
    "href",
    "https://centro3.example/admin",
  );
  fireEvent.click(within(list).getByRole("button", { name: "Sign in to Centro 2" }));
  await waitFor(() =>
    expect(
      requests.some(
        (request) =>
          request.method === "POST" &&
          request.url.endsWith("/admin/chain/centres/01a24d33-2b93-7082-9c6d-5b15abe81f01/sign-in"),
      ),
    ).toBe(true),
  );
});

test("staff never see the switcher nor ask for the chain", async () => {
  renderApp(
    <AdminShell role="staff" active="calendar">
      <p>content</p>
    </AdminShell>,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByRole("button", { name: "Switch centre" })).toBeNull();
  expect(requests.some((request) => request.url.includes("/admin/chain/"))).toBe(false);
});
