import { afterEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { PaymentGateways } from "./payment-gateways";

const fetchBefore = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchBefore;
});
function serve() {
  const writes: unknown[] = [];
  let active = "redsys";
  let revision = 1;
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    if (init?.body) {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      if (String(url).endsWith("/check"))
        return Response.json({
          provider: body.provider,
          environment: body.environment ?? "live",
          verification: body.provider === "stripe" ? "remote" : "local",
        });
      active = body.active;
      revision++;
    }
    return Response.json({
      revision,
      active,
      providers: ["stripe", "redsys", "addon"].map((provider) => ({
        provider,
        source: provider === "stripe" && revision === 1 ? "none" : "dashboard",
        environment:
          provider === "stripe" && revision === 1 ? null : provider === "redsys" ? "test" : "live",
        notificationUrl: "https://example.com/api/payments/" + provider + "/notify",
      })),
    });
  }) as unknown as typeof fetch;
  return writes;
}

test("Stripe requires a fresh check and explicit live confirmation without retaining credentials", async () => {
  const writes = serve();
  const { queryClient } = renderApp(<PaymentGateways />);
  fireEvent.click(await screen.findByRole("button", { name: "Set up Stripe" }));
  expect(screen.getByLabelText("Notification URL")).toHaveValue(
    "https://example.com/api/payments/stripe/notify",
  );
  const input = screen.getByLabelText("Stripe secret key");
  const secretKey = "sk_live_123456789abcdefghijkl";
  const webhookSecret = "whsec_123456789abcdefghijkl";
  fireEvent.input(input, { target: { value: secretKey } });
  fireEvent.input(screen.getByLabelText("Webhook signing secret"), {
    target: { value: webhookSecret },
  });
  const check = () => fireEvent.click(screen.getByRole("button", { name: "Check credentials" }));
  check();
  const save = () => screen.getByRole("button", { name: "Save and activate" });
  await waitFor(() => expect(save()).toBeDisabled());
  fireEvent.input(input, { target: { value: secretKey + "2" } });
  expect(screen.queryByRole("button", { name: "Save and activate" })).not.toBeInTheDocument();
  check();
  fireEvent.click(await screen.findByRole("checkbox", { name: /real payments/ }));
  fireEvent.click(save());
  expect(await screen.findByText("Payment settings saved.")).toBeInTheDocument();
  expect(writes).toEqual([
    { provider: "stripe", secretKey, webhookSecret },
    { provider: "stripe", secretKey: secretKey + "2", webhookSecret },
    {
      revision: 1,
      active: "stripe",
      credentials: { provider: "stripe", secretKey: secretKey + "2", webhookSecret },
      confirmLive: true,
    },
  ]);
  expect(screen.queryByDisplayValue(webhookSecret)).not.toBeInTheDocument();
  expect(
    JSON.stringify([
      ...queryClient.getQueriesData({}),
      ...queryClient
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ]),
  ).not.toContain(secretKey);
});
test("switches to stored live credentials and confirms disabling new payments", async () => {
  const writes = serve();
  renderApp(<PaymentGateways />);
  fireEvent.click(await screen.findByRole("button", { name: "Set up Addon Payments" }));
  const activate = screen.getByRole("button", { name: "Activate Addon Payments" });
  expect(activate).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox", { name: /real payments/ }));
  fireEvent.click(activate);
  await screen.findByText("Payment settings saved.");
  fireEvent.click(screen.getByRole("button", { name: "Disable online payments" }));
  expect(writes).toEqual([{ revision: 1, active: "addon", confirmLive: true }]);
  fireEvent.click(
    (await screen.findAllByRole("button", { name: "Disable online payments" })).at(-1)!,
  );
  expect(await screen.findByText("Online payments are off.")).toBeInTheDocument();
  expect(writes.at(-1)).toEqual({ revision: 2, active: "none" });
});

test("Redsys checks terminal details locally and preserves leading zeros and Bizum", async () => {
  const writes = serve();
  renderApp(<PaymentGateways />);
  fireEvent.click(await screen.findByRole("button", { name: "Set up Redsys" }));
  fireEvent.click(screen.getByRole("button", { name: "Replace credentials" }));
  expect(screen.getByLabelText("Redsys signing key")).toHaveValue("");
  fireEvent.input(screen.getByLabelText("Merchant code (FUC)"), { target: { value: "012345678" } });
  fireEvent.input(screen.getByLabelText("Terminal"), { target: { value: "001" } });
  fireEvent.input(screen.getByLabelText("Redsys signing key"), { target: { value: "bank-key" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /Bizum/ }));
  fireEvent.click(screen.getByRole("button", { name: "Check credentials" }));
  expect(await screen.findByText(/Format checked/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Save and activate" }));
  await screen.findByText("Payment settings saved.");
  const credentials = {
    provider: "redsys",
    merchantCode: "012345678",
    terminal: "001",
    secret: "bank-key",
    environment: "test",
    bizumEnabled: true,
  };
  expect(writes).toEqual([credentials, { revision: 1, active: "redsys", credentials }]);
});

test("Addon rejects malformed credentials before checking and defaults to the internet sub-account", async () => {
  const writes = serve();
  renderApp(<PaymentGateways />);
  fireEvent.click(await screen.findByRole("button", { name: "Set up Addon Payments" }));
  fireEvent.click(screen.getByRole("button", { name: "Replace credentials" }));
  const merchant = screen.getByLabelText("Merchant ID");
  fireEvent.input(merchant, { target: { value: "bad id" } });
  fireEvent.input(screen.getByLabelText("Shared secret"), { target: { value: "secret" } });
  fireEvent.click(screen.getByRole("button", { name: "Check credentials" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Check the credentials");
  expect(writes).toEqual([]);
  fireEvent.input(merchant, { target: { value: "shop" } });
  fireEvent.click(screen.getByRole("button", { name: "Check credentials" }));
  await screen.findByText(/Format checked/);
  expect(writes).toEqual([
    {
      provider: "addon",
      merchantId: "shop",
      account: "internet",
      sharedSecret: "secret",
      environment: "test",
    },
  ]);
});
