import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { renderApp } from "../../../test/render";
import { HomeAddressField, HomeVisitLine, PlacePicker } from "./home-visit";

const originalFetch = globalThis.fetch;
let requests: string[];

beforeEach(() => {
  requests = [];
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = new URL(String(input), "http://localhost");
    requests.push(`${url.pathname}${url.search}`);
    if (url.pathname.endsWith("/home-visits")) return Response.json({ available: true });
    if (url.pathname.endsWith("/home-visits/quote")) {
      const postcode = url.searchParams.get("postcode");
      if (postcode?.startsWith("28"))
        return Response.json({ postcode, zoneName: "Centro", feeCents: 1500, travelMinutes: 30 });
      return Response.json(
        {
          error: {
            code: "validation_error",
            message: "The salon does not travel to this postcode",
          },
        },
        { status: 400 },
      );
    }
    return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function Harness({ homeVisit = true }: { homeVisit?: boolean }) {
  const [postcode, setPostcode] = useState<string | undefined>();
  return (
    <>
      <PlacePicker services={[{ homeVisit }]} postcode={postcode} onChange={setPostcode} />
      <output data-testid="postcode">{postcode ?? "salon"}</output>
    </>
  );
}

test("a covered postcode switches the booking to a home visit", async () => {
  renderApp(<Harness />, { locale: "es-ES" });
  fireEvent.click(await screen.findByRole("radio", { name: "A domicilio" }));
  const field = screen.getByLabelText("Código postal");
  fireEvent.change(field, { target: { value: "08001" } });
  expect(await screen.findByText(/No nos desplazamos a este código postal/)).toBeTruthy();
  expect(screen.getByTestId("postcode").textContent).toBe("salon");
  fireEvent.change(field, { target: { value: "28013" } });
  await waitFor(() => expect(screen.getByTestId("postcode").textContent).toBe("28013"));
  expect(await screen.findByText(/Centro: desplazamiento 15\s€/)).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: "En el salón" }));
  await waitFor(() => expect(screen.getByTestId("postcode").textContent).toBe("salon"));
});

test("services done only at the salon hide the choice", async () => {
  renderApp(<Harness homeVisit={false} />, { locale: "es-ES" });
  expect(
    await screen.findByText("Alguno de estos servicios solo se hace en el salón."),
  ).toBeTruthy();
  expect(screen.queryByRole("radio")).toBeNull();
});

test("the review asks for the address and shows the travel fee", async () => {
  const onChange = mock(() => undefined);
  renderApp(<HomeAddressField postcode="28013" value="" onChange={onChange} />, {
    locale: "es-ES",
  });
  expect(await screen.findByText("Desplazamiento (Centro)")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Dirección completa"), {
    target: { value: "Calle Mayor 1" },
  });
  expect(onChange).toHaveBeenCalledWith("Calle Mayor 1");
});

test("a booked home visit shows its address and, for the team, the trip", () => {
  renderApp(
    <HomeVisitLine
      showTravel
      visit={{
        address: "Calle Mayor 1",
        postcode: "28013",
        zoneName: "Centro",
        feeCents: 1500,
        travelMinutes: 30,
      }}
    />,
    { locale: "es-ES" },
  );
  expect(screen.getByText(/A domicilio: Calle Mayor 1, 28013/)).toBeTruthy();
  expect(screen.getByText("Centro · 30 min de trayecto en cada sentido")).toBeTruthy();
});
