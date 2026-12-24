import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../test/render";

mock.module("~/features/auth/use-auth", () => ({
  useAuth: () => ({ signOut: async () => {} }),
}));
const { DeskLock } = await import("./desk-lock");
const { deskOperator } = await import("~/lib/desk-operator");

const ANA = { staffId: "0198f5a0-7b1c-7000-8000-000000000201", displayName: "Ana" };
const realFetch = globalThis.fetch;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let enabled: boolean;
let unlocks: unknown[];

beforeEach(() => {
  enabled = true;
  unlocks = [];
  deskOperator.lock();
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/admin/desk/settings") return json({ enabled, idleMinutes: 2 });
    if (url.pathname === "/api/admin/desk/unlock") {
      const { pin } = JSON.parse(String(init?.body));
      unlocks.push(pin);
      return pin === "1234" ? json(ANA) : json({ error: { code: "forbidden" } }, 403);
    }
    return json({});
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  deskOperator.lock();
});

const page = () => <p>Calendar of the salon</p>;

describe("the front-desk lock on the web", () => {
  test("does nothing while the mode is off", async () => {
    enabled = false;
    renderApp(<DeskLock>{page()}</DeskLock>);
    await waitFor(() => expect(screen.getByText("Calendar of the salon")).toBeTruthy());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("covers the page until a PIN is typed, then acts as whoever owns it", async () => {
    const { container } = renderApp(<DeskLock>{page()}</DeskLock>);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    // The page behind stays unreachable while locked.
    expect(container.querySelector("[inert]")).toBeTruthy();

    for (const digit of ["1", "2", "3", "4"]) {
      fireEvent.click(screen.getByRole("button", { name: `Digit ${digit}` }));
    }
    await waitFor(() => expect(unlocks).toEqual(["1234"]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText(/Ana/)).toBeTruthy();
    expect(deskOperator.get().operator?.displayName).toBe("Ana");
  });

  test("a wrong PIN says so, clears the digits and stays locked", async () => {
    renderApp(<DeskLock>{page()}</DeskLock>);
    await screen.findByRole("dialog");
    for (const digit of ["9", "9", "9", "9"]) {
      fireEvent.click(screen.getByRole("button", { name: `Digit ${digit}` }));
    }
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Wrong PIN"));
    expect((screen.getByDisplayValue("") as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(deskOperator.get().operator).toBeNull();
  });

  test("locks again after the idle minutes", async () => {
    deskOperator.unlock(ANA, Date.now() - 3 * 60_000);
    renderApp(<DeskLock>{page()}</DeskLock>);
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });
});
