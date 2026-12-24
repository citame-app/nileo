import { expect, test } from "bun:test";
import { screen } from "@testing-library/react";
import { renderApp } from "../../../test/render";
import { PaymentReturnNotice } from "./payment-return";

test.each([
  ["en", "Return to your booking", "You can close this tab."],
  ["es-ES", "Vuelve a tu reserva", "Puedes cerrar esta pestaña."],
] as const)(
  "hosted return gives instructions in %s without asserting a payment outcome",
  (locale, title, close) => {
    const { container } = renderApp(<PaymentReturnNotice />, { locale });
    expect(screen.getByRole("heading", { level: 1, name: title })).toBeInTheDocument();
    expect(screen.getByText(close)).toBeInTheDocument();
    expect(container.querySelector("a,form")).toBeNull();
    expect(container).not.toHaveTextContent(/confirmed|paid|confirmad[ao]|pagad[ao]/i);
  },
);
