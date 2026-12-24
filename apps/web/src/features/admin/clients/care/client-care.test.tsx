import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { ClientCareResponse } from "@sob/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "../../../../../test/render";
import type { BodyViewerProps } from "./body-viewer";
import { ClientCare } from "./client-care";

const CLIENT = "0198f5a0-7b1c-7000-8000-0000000000c1";
const originalFetch = globalThis.fetch;
let care: ClientCareResponse;
let writes: { method: string; path: string; body: Record<string, unknown> }[];
let conflict: boolean;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const mole = {
  id: "0198f5a0-7b1c-7000-8000-0000000000d1",
  region: "underarm_left" as const,
  x: 0.2,
  y: 1.25,
  z: 0,
  kind: "mole" as const,
  label: "Lunar en relieve",
  note: "",
  avoidIpl: true,
  createdAt: "2026-03-01T10:00:00.000Z",
  updatedAt: "2026-03-01T10:00:00.000Z",
};

beforeEach(() => {
  writes = [];
  conflict = false;
  care = {
    clientId: CLIENT,
    profile: {
      bodyType: "female",
      fitzpatrick: 3,
      hairColor: "dark_brown",
      alerts: "Toma anticonceptivos",
      updatedAt: "2026-03-01T10:00:00.000Z",
    },
    marks: [mole],
    sessions: [
      {
        id: "0198f5a0-7b1c-7000-8000-0000000000e1",
        appointmentId: null,
        performedOn: "2026-02-01",
        region: "underarm_left",
        fitzpatrick: 3,
        hairColor: "dark_brown",
        filterNm: 640,
        fluence: 11.5,
        pulseMs: 15,
        shots: 90,
        reaction: "none",
        nextWeeks: null,
        notes: "",
        createdAt: "2026-02-01T10:00:00.000Z",
        updatedAt: "2026-02-01T10:00:00.000Z",
      },
    ],
    canEdit: true,
  };
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (method === "GET") return json(care);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    writes.push({ method, path: `${url.pathname}${url.search}`, body });
    if (conflict) return json({ error: { code: "version_conflict", message: "Changed" } }, 409);
    return json(care);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Stands in for the WebGL body: one button per action the real viewer offers. */
function FakeViewer({ placing, onPick, onSelect, marks }: BodyViewerProps) {
  return (
    <div>
      <button
        type="button"
        disabled={!placing}
        onClick={() => onPick({ region: "thigh_right", x: -0.1, y: 0.6, z: 0.08 })}
      >
        Pick thigh
      </button>
      {marks.map((mark) => (
        <button key={mark.id} type="button" onClick={() => onSelect(mark.id)}>
          Pin {mark.label}
        </button>
      ))}
    </div>
  );
}

const open = (locale: "en" | "es-ES" = "en") =>
  renderApp(
    <ClientCare
      clientId={CLIENT}
      appointments={[]}
      timeZone="Europe/Madrid"
      today="2026-03-20"
      onDirtyChange={() => {}}
      viewer={FakeViewer}
    />,
    { locale },
  );

test("precautions, notes and the overdue IPL zone are shown first, in Spain Spanish", async () => {
  open("es-ES");
  const alert = await screen.findByRole("note");
  expect(alert).toHaveTextContent("Toma anticonceptivos");
  expect(alert).toHaveTextContent("1 nota del cuerpo que se debe evitar con tratamientos de luz");
  expect(
    within(alert).getByRole("button", { name: "Lunar en relieve · Axila izquierda" }),
  ).toBeTruthy();
  // 1 Feb + 6 weeks (underarm default) = 15 Mar, before today.
  expect(screen.getByRole("button", { name: /IPL · Axila izquierda.*Atrasada/ })).toBeTruthy();
});

test("a note pinned on the body is saved with its region, point and IPL precaution", async () => {
  open();
  const pick = await screen.findByRole("button", { name: "Pick thigh" });
  expect(pick).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Add note" }));
  fireEvent.click(pick);
  expect(await screen.findByRole("dialog", { name: "New body note" })).toBeTruthy();
  expect(screen.getByLabelText("Body area")).toHaveValue("thigh_right");
  const save = screen.getByRole("button", { name: "Save note" });
  expect(save).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Tattoo" }));
  fireEvent.change(screen.getByLabelText(/Short description/), { target: { value: "Rosa" } });
  fireEvent.click(save);
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]?.method).toBe("PUT");
  expect(writes[0]?.path).toMatch(new RegExp(`/admin/clients/${CLIENT}/care/marks/[0-9a-f-]{36}$`));
  expect(writes[0]?.body).toEqual({
    region: "thigh_right",
    x: -0.1,
    y: 0.6,
    z: 0.08,
    kind: "tattoo",
    label: "Rosa",
    note: "",
    avoidIpl: true,
    expectedUpdatedAt: null,
  });
});

test("an IPL session reuses the zone's last settings, warns about notes and reads decimal commas", async () => {
  open();
  fireEvent.click(await screen.findByRole("button", { name: "Record IPL session" }));
  const dialog = await screen.findByRole("dialog", { name: "New IPL session" });
  expect(within(dialog).getByLabelText("Area")).toHaveValue("underarm_left");
  expect(dialog).toHaveTextContent("This area has 1 note to avoid: Lunar en relieve.");
  expect(within(dialog).getByLabelText("Fluence (J/cm²)")).toHaveValue("11,5");
  expect(within(dialog).getByLabelText("Filter (nm)")).toHaveValue("640");
  fireEvent.change(within(dialog).getByLabelText("Fluence (J/cm²)"), { target: { value: "12,5" } });
  fireEvent.change(within(dialog).getByLabelText("Shots"), { target: { value: "abc" } });
  expect(within(dialog).getByRole("button", { name: "Save session" })).toBeDisabled();
  fireEvent.change(within(dialog).getByLabelText("Shots"), { target: { value: "120" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save session" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]?.body).toMatchObject({
    region: "underarm_left",
    performedOn: "2026-03-20",
    fluence: 12.5,
    filterNm: 640,
    shots: 120,
    fitzpatrick: 3,
    hairColor: "dark_brown",
    expectedUpdatedAt: null,
  });
});

test("skin details save against the version read and keep the draft on a conflict", async () => {
  open();
  const alerts = await screen.findByLabelText("General precautions");
  fireEvent.change(alerts, { target: { value: "Embarazada" } });
  // Someone else saved meanwhile: the refreshed record is newer than the one edited here.
  care = { ...care, profile: { ...care.profile, updatedAt: "2026-03-02T10:00:00.000Z" } };
  conflict = true;
  fireEvent.click(screen.getByRole("button", { name: "Save skin and hair" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]?.body).toMatchObject({
    alerts: "Embarazada",
    expectedUpdatedAt: "2026-03-01T10:00:00.000Z",
  });
  expect(await screen.findByText(/Someone else changed this information/)).toBeTruthy();
  expect(screen.getByLabelText("General precautions")).toHaveValue("Embarazada");
  expect(screen.getByRole("button", { name: "Save skin and hair" })).toBeDisabled();
});

test("team members without client editing only read the record", async () => {
  care = { ...care, canEdit: false };
  open();
  fireEvent.click(await screen.findByRole("button", { name: "Pin Lunar en relieve" }));
  const dialog = await screen.findByRole("dialog", { name: "Body note" });
  expect(within(dialog).queryByRole("button", { name: "Save note" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add note" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Record IPL session" })).toBeNull();
});
