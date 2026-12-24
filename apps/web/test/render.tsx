import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { ToastHost } from "../src/components/ui/toast";
import type { Locale } from "../src/i18n";
import { I18nProvider } from "../src/i18n/react";

/** The zone the component fixtures' instants are written for, independent of the product default. */
const FIXTURE_TIME_ZONE = "America/Argentina/Buenos_Aires";

export function renderApp(ui: ReactElement, options: { locale?: Locale; timeZone?: string } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider
          locale={options.locale ?? "en"}
          timeZone={options.timeZone ?? FIXTURE_TIME_ZONE}
        >
          <ToastHost>{ui}</ToastHost>
        </I18nProvider>
      </QueryClientProvider>,
    ),
  };
}
