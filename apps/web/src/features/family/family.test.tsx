import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { FamilyMember } from "@sob/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { renderApp } from "../../../test/render";
import { AttendeeLine, AttendeePicker, FamilyManager } from "./family";

const originalFetch = globalThis.fetch;
const MARTA = "0198f5a0-7b1c-7000-8000-000000000501";
const JORGE = "0198f5a0-7b1c-7000-8000-000000000502";
let members: FamilyMember[];
let requests: { method: string; path: string; body: unknown }[];

beforeEach(() => {
  members = [{ id: MARTA, name: "Marta", relationship: "child" }];
  requests = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: url.pathname, body });
    if (method === "POST") members = [...members, { id: JORGE, ...body }];
    if (method === "PUT") members = members.map((m) => (m.id === MARTA ? { ...m, ...body } : m));
    if (method === "DELETE") members = members.filter((m) => !url.pathname.endsWith(m.id));
    return Response.json({ members }, { status: method === "POST" ? 201 : 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a client adds, renames and removes the people they book for", async () => {
  renderApp(<FamilyManager scope="own" />, { locale: "es-ES" });
  expect(await screen.findByText("Marta")).toBeTruthy();
  expect(screen.getByText("Hijo o hija")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Añadir persona" }));
  fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "  Jorge " } });
  fireEvent.change(screen.getByLabelText("Relación"), { target: { value: "partner" } });
  fireEvent.click(screen.getByRole("button", { name: "Añadir persona" }));
  expect(await screen.findByText("Jorge")).toBeTruthy();
  expect(requests).toContainEqual({
    method: "POST",
    path: "/api/me/family",
    body: { name: "Jorge", relationship: "partner" },
  });

  const marta = screen.getByText("Marta").closest("li") as HTMLElement;
  fireEvent.click(within(marta).getByRole("button", { name: "Editar" }));
  fireEvent.change(within(marta).getByLabelText("Nombre"), { target: { value: "Marta López" } });
  fireEvent.click(within(marta).getByRole("button", { name: "Guardar" }));
  expect(await screen.findByText("Marta López")).toBeTruthy();

  const row = screen.getByText("Marta López").closest("li") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "Quitar" }));
  await waitFor(() => expect(screen.queryByText("Marta López")).toBeNull());
  expect(requests.at(-1)).toMatchObject({ method: "DELETE", path: `/api/me/family/${MARTA}` });
});

test("the salon sees a client's people read-only without editing rights", async () => {
  renderApp(<FamilyManager scope={{ clientId: MARTA }} editable={false} />, { locale: "es-ES" });
  expect(await screen.findByText("Personas para las que reserva")).toBeTruthy();
  expect(await screen.findByText("Marta")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Añadir persona" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Quitar" })).toBeNull();
  expect(requests[0]?.path).toBe(`/api/admin/client-family/${MARTA}`);
});

function PickerHarness() {
  const [value, setValue] = useState("");
  return (
    <>
      <AttendeePicker scope="own" value={value} onChange={setValue} />
      <output>{value || "self"}</output>
    </>
  );
}

test("while booking, the client picks someone saved or adds a new person and selects them", async () => {
  renderApp(<PickerHarness />, { locale: "es-ES" });
  expect(screen.getByText("self")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Para otra persona" }));
  const select = (await screen.findByLabelText("¿Para quién es la cita?", {
    selector: "select",
  })) as HTMLSelectElement;
  expect([...select.options].map((o) => o.text)).toEqual(["Marta"]);
  await waitFor(() => expect(screen.getByText(MARTA)).toBeTruthy());

  fireEvent.click(screen.getByRole("button", { name: "Añadir una persona" }));
  fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Jorge" } });
  fireEvent.click(screen.getByRole("button", { name: "Añadir persona" }));
  expect(await screen.findByText(JORGE)).toBeTruthy();
});

test("appointments booked for someone else say who comes and who booked", () => {
  renderApp(<AttendeeLine attendee={{ name: "Marta" }} clientName="Lucía" />, {
    locale: "es-ES",
  });
  expect(screen.getByText("Para Marta · reserva de Lucía")).toBeTruthy();
});
