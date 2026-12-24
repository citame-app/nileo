import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { ExternalCalendar } from "@sob/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { ExternalCalendars } from "./external-calendars";

const originalFetch = globalThis.fetch;
const STAFF = "0198f5a0-7b1c-7000-8000-000000000201";
const CAL = "0198f5a0-7b1c-7000-8000-000000000601";
const CENTRE = "0198f5a0-7b1c-7000-8000-000000000701";
let calendars: ExternalCalendar[];
let canManage: boolean;
let requests: { method: string; path: string; body: unknown }[];
const google: ExternalCalendar = {
  id: CAL,
  staffId: STAFF,
  label: "Personal",
  host: "calendar.google.com",
  lastSyncedAt: "2026-12-06T09:00:00.000Z",
  lastAttemptAt: "2026-12-06T09:00:00.000Z",
  lastError: null,
  busyCount: 4,
  conflicts: 0,
};

beforeEach(() => {
  calendars = [];
  canManage = true;
  requests = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: url.pathname, body });
    if (url.pathname.endsWith("/admin/chain/centres"))
      return Response.json({
        centres: [
          {
            id: CENTRE,
            name: "Centro 2",
            url: "https://centro2.example",
            keyPrefix: "ctm_abcdefgh",
            scopes: ["chain:staff"],
            address: null,
            showInBooking: true,
            createdAt: "2026-12-01T10:00:00.000Z",
            lastSeenAt: null,
            lastError: null,
          },
        ],
      });
    if (method === "POST" && url.pathname.endsWith("/chain"))
      calendars = [
        { ...google, label: "Centro 2", host: "centro2.example", chainCentreId: CENTRE },
      ];
    if (method === "POST" && url.pathname.endsWith(STAFF)) {
      if (!String(body.url).includes("google"))
        return Response.json(
          {
            error: {
              code: "validation_error",
              message: "That address does not return a calendar in iCal format",
            },
          },
          { status: 400 },
        );
      calendars = [google];
    }
    if (method === "DELETE") calendars = [];
    return Response.json({ calendars, canManage }, { status: method === "POST" ? 201 : 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a staff member imports their Google calendar, sees its state and removes it", async () => {
  renderApp(<ExternalCalendars staffId={STAFF} />, { locale: "es-ES" });
  expect(await screen.findByText("No hay ningún calendario importado.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Importar calendario" }));
  expect(screen.getByText(/Dirección secreta en formato iCal/)).toBeTruthy();
  const submit = screen.getByRole("button", { name: "Importar" }) as HTMLButtonElement;
  fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Personal" } });
  fireEvent.change(screen.getByLabelText("Dirección del calendario (iCal)"), {
    target: { value: "ftp://wrong" },
  });
  expect(submit.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Dirección del calendario (iCal)"), {
    target: { value: "https://example.com/page" },
  });
  fireEvent.click(submit);
  expect(await screen.findByText(/no ha podido leer ese calendario/)).toBeTruthy();

  fireEvent.change(screen.getByLabelText("Dirección del calendario (iCal)"), {
    target: { value: "webcal://calendar.google.com/calendar/ical/x/private-y/basic.ics" },
  });
  fireEvent.click(submit);
  expect(await screen.findByText("Personal")).toBeTruthy();
  expect(
    screen.getByText(/calendar\.google\.com · Actualizado .* · 4 horas ocupadas/),
  ).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Dejar de importar" }));
  await waitFor(() => expect(screen.queryByText("Personal")).toBeNull());
  expect(requests.at(-1)).toMatchObject({
    method: "DELETE",
    path: `/api/admin/staff-calendars/${STAFF}/${CAL}`,
  });
});

test("failures, overlapping appointments and read-only access are explained", async () => {
  calendars = [{ ...google, lastError: "rejected", conflicts: 2 }];
  canManage = false;
  renderApp(<ExternalCalendars staffId={STAFF} />, { locale: "es-ES" });
  expect(await screen.findByText(/se rechazó la dirección/)).toBeTruthy();
  expect(
    screen.getByText("2 citas reservadas coinciden con horas ocupadas de este calendario."),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Actualizar ahora" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Importar calendario" })).toBeNull();
});

test("a professional who also works in another centre gets those appointments blocked here", async () => {
  renderApp(<ExternalCalendars staffId={STAFF} />, { locale: "es-ES" });
  fireEvent.click(await screen.findByRole("button", { name: "También trabaja en otro centro" }));
  fireEvent.change(screen.getByLabelText("Su correo en ese centro"), {
    target: { value: "ana@example.com" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Vincular citas" }));
  expect(await screen.findByText("Citas en Centro 2")).toBeTruthy();
  expect(requests.find((request) => request.path.endsWith("/chain"))?.body).toEqual({
    centreId: CENTRE,
    email: "ana@example.com",
  });
});
