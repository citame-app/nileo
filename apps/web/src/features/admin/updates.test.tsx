import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "../../../test/render";
import { AdminShell } from "./shell";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

const available = {
  enabled: true,
  provider: "docker",
  current: "1.2.3",
  latest: "1.3.0",
  phase: "available",
  automatic: false,
  hour: 3,
  backup: true,
  error: null,
};

function setup(
  reply: (body?: Record<string, unknown>) => unknown,
  role: "owner" | "staff" = "owner",
) {
  const posts: unknown[] = [];
  let reads = 0;
  globalThis.fetch = (async (input, init) => {
    if (String(input) !== "/api/admin/updates") return Response.json({});
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      return Response.json(reply(body));
    }
    reads++;
    return Response.json(reply());
  }) as typeof fetch;
  const view = renderApp(
    <AdminShell role={role} active="calendar">
      Content
    </AdminShell>,
  );
  return { ...view, posts, reads: () => reads };
}

async function openUpdates() {
  const rail = screen.getByRole("navigation", { name: "Dashboard sections" });
  fireEvent.click(await within(rail).findByRole("button", { name: /Updates/ }));
  return within(await screen.findByRole("dialog", { name: "Nileo updates" }));
}

test("only owners query updates and disabled installations have no controls", async () => {
  const staff = setup(() => available, "staff");
  expect(staff.reads()).toBe(0);
  staff.unmount();
  const owner = setup(() => ({ enabled: false }));
  await waitFor(() => expect(owner.reads()).toBe(1));
  expect(screen.queryByRole("button", { name: /Updates/ })).toBeNull();
});

test("install pins the advertised release, backs up by default and resumes after downtime", async () => {
  let count = 0;
  const view = setup((body) => {
    if (body) return { ...available, phase: "deploying" };
    if (++count === 2) throw new Error("offline");
    return count > 2
      ? { ...available, current: "1.3.0", latest: null, phase: "complete" }
      : available;
  });
  const panel = await openUpdates();
  expect(panel.getByRole("link", { name: "Release notes" })).toHaveAttribute(
    "href",
    "https://github.com/citame-app/nileo/releases/tag/v1.3.0",
  );
  fireEvent.click(panel.getByRole("button", { name: "Install v1.3.0" }));
  await panel.findByText("Deploying update…");
  await panel.findByText(/Reconnecting/, {}, { timeout: 3500 });
  await panel.findByText("Update complete", {}, { timeout: 3500 });
  expect(view.posts).toEqual([{ action: "install", version: "1.3.0", backup: true }]);
}, 9000);

test("checks on demand and saves daily UTC opt-in independently of installation", async () => {
  const view = setup((body) =>
    body ? { ...available, ...body } : { ...available, latest: null, phase: "idle" },
  );
  const panel = await openUpdates();
  fireEvent.click(panel.getByRole("button", { name: "Check for updates" }));
  await panel.findByRole("button", { name: "Install v1.3.0" });
  expect(panel.getByLabelText(/backup/)).toBeChecked();
  const auto = panel.getByLabelText("Update automatically every day");
  expect(auto).not.toBeChecked();
  fireEvent.click(auto);
  fireEvent.change(panel.getByRole("combobox"), { target: { value: "0" } });
  fireEvent.click(panel.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(view.posts).toEqual([
      { action: "check" },
      { action: "schedule", automatic: true, hour: 0 },
    ]),
  );
});

test("a lost install response fetches progress without resending the command", async () => {
  let started = false;
  const view = setup((body) => {
    if (body) {
      started = true;
      throw new Error("connection reset");
    }
    return started ? { ...available, phase: "verifying" } : available;
  });
  const panel = await openUpdates();
  fireEvent.click(panel.getByLabelText("Create a backup before installing"));
  fireEvent.click(panel.getByRole("button", { name: "Install v1.3.0" }));
  await panel.findByText("Verifying installation…");
  expect(panel.queryByRole("alert")).toBeNull();
  expect(view.posts).toEqual([{ action: "install", version: "1.3.0", backup: false }]);
});

test("automatic installs require a backup provider and rollback errors are localized", async () => {
  setup(() => ({ ...available, backup: false, phase: "failed", error: "rolled_back" }));
  const panel = await openUpdates();
  expect(panel.getByLabelText("Update automatically every day")).toBeDisabled();
  expect(panel.getByRole("alert")).toHaveTextContent("The previous version is running again.");
});

test("owner can follow tested main pushes without a daily hour", async () => {
  const view = setup((body) => ({ ...available, channel: "manual", mainSupported: true, ...body }));
  const panel = await openUpdates();
  fireEvent.change(panel.getByLabelText("Update channel"), { target: { value: "main" } });
  expect(panel.queryByLabelText(/UTC/)).toBeNull();
  fireEvent.click(panel.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(view.posts).toEqual([{ action: "schedule", automatic: true, hour: 3, channel: "main" }]),
  );
});
