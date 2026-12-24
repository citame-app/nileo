import { afterEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { TimeClock } from "./time-clock";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const ANA = "0198f5a0-7b1c-7000-8000-000000000101";
const ENTRY = "0198f5a0-7b1c-7000-8000-000000000201";
const entry = {
  id: ENTRY,
  staffId: ANA,
  staffName: "Ana",
  startedAt: "2026-11-30T08:00:00.000Z",
  endedAt: "2026-11-30T14:30:00.000Z",
  minutes: 390,
  source: "web",
  note: null,
  correction: null,
  version: 2,
};

function serve(canManage: boolean) {
  const requests: { method: string; url: URL; body: unknown }[] = [];
  let open = false;
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    requests.push({ method, url, body });
    if (url.pathname === "/api/admin/time-clock")
      return Response.json({
        staffId: ANA,
        open: open ? { ...entry, endedAt: null, minutes: null, version: 1 } : null,
        todayMinutes: 0,
        timezone: "Europe/Madrid",
        canManage,
      });
    if (url.pathname === "/api/admin/time-clock/clock-in") {
      open = true;
      return Response.json({ ...entry, endedAt: null, minutes: null }, { status: 201 });
    }
    if (url.pathname === "/api/admin/time-clock/entries")
      return Response.json({
        from: url.searchParams.get("from"),
        to: url.searchParams.get("to"),
        timezone: "Europe/Madrid",
        entries: [entry],
        totals: [{ staffId: ANA, staffName: "Ana", minutes: 390, days: 1, open: 0 }],
        total: 1,
        page: 1,
        pageSize: 25,
      });
    if (url.pathname === `/api/admin/time-clock/entries/${ENTRY}`)
      return Response.json({ ...entry, correction: body.reason, version: 3 });
    if (url.pathname === "/api/admin/staff")
      return Response.json({
        staff: [{ id: ANA, displayName: "Ana", active: true, userId: null }],
      });
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return requests;
}

test("a professional clocks in from the web and sees the hours worked", async () => {
  const requests = serve(false);
  renderApp(<TimeClock />, { locale: "es-ES" });
  expect(await screen.findByText("No has fichado la entrada.")).toBeTruthy();
  expect((await screen.findAllByText("6 h 30 min")).length).toBeGreaterThan(0);
  expect(screen.queryByText("Corregir")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Fichar entrada" }));
  await waitFor(() =>
    expect(requests.find((r) => r.url.pathname.endsWith("/clock-in"))?.body).toEqual({
      source: "web",
    }),
  );
  expect(await screen.findByRole("button", { name: "Fichar salida" })).toBeTruthy();
});

test("a manager corrects an entry with a reason", async () => {
  const requests = serve(true);
  renderApp(<TimeClock />, { locale: "es-ES" });
  const [correct] = await screen.findAllByRole("button", { name: "Corregir" });
  if (!correct) throw new Error("missing correct button");
  fireEvent.click(correct);
  const save = await screen.findByRole("button", { name: "Guardar" });
  expect((save as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Entrada"), { target: { value: "2026-11-30T09:30" } });
  fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "Llegó tarde" } });
  fireEvent.click(save);
  await waitFor(() =>
    expect(requests.find((r) => r.method === "PUT")?.body).toEqual({
      startedAt: "2026-11-30T08:30:00.000Z",
      endedAt: "2026-11-30T14:30:00.000Z",
      reason: "Llegó tarde",
      version: 2,
    }),
  );
});
