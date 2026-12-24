import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { StaffProfilePanel } from "./staff-profile";

const realFetch = globalThis.fetch;
const id = "0198f5a0-7b1c-7000-8000-000000000100";
const member = {
  id,
  displayName: "Ana",
  active: true,
  userId: null,
  serviceIds: [],
  jobTitle: null,
  bio: null,
};
let patches: Record<string, unknown>[];
beforeEach(() => {
  patches = [];
  globalThis.fetch = mock(async (_input: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (init?.method === "PATCH") patches.push(body);
    return Response.json({ ...member, ...body });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});
test("saves the job title, public description and the agenda and online booking switches", async () => {
  renderApp(<StaffProfilePanel member={member} />);
  fireEvent.change(screen.getByLabelText("Job title"), { target: { value: "Estilista" } });
  fireEvent.change(screen.getByLabelText("Public description"), {
    target: { value: "Cortes y color." },
  });
  fireEvent.click(screen.getByRole("checkbox", { name: /Visible in the calendar/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Bookable online/ }));
  fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
  await waitFor(() =>
    expect(patches).toEqual([
      {
        jobTitle: "Estilista",
        bio: "Cortes y color.",
        calendarVisible: false,
        onlineBookable: false,
      },
    ]),
  );
  expect(await screen.findByText("Profile saved.")).toBeInTheDocument();
});
