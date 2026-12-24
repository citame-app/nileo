/// <reference types="vite/client" />

import loraLatin from "@fontsource-variable/lora/files/lora-latin-wght-normal.woff2?url";
import nunitoLatin from "@fontsource-variable/nunito-sans/files/nunito-sans-latin-wght-normal.woff2?url";
import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  HeadContent,
  Outlet,
  redirect,
  Scripts,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef } from "react";
import { Footer, Header, SkipLink } from "~/components/layout";
import { OfflineBanner } from "~/components/ui/states";
import { ToastHost } from "~/components/ui/toast";
import { createTranslator, DEFAULT_LOCALE, type Locale } from "~/i18n";
import { I18nProvider } from "~/i18n/react";
import { currentRequestContext } from "~/lib/api/request-context";
import { adminOnlyRedirect, isPaymentReturn } from "~/lib/auth/access";
import { buildCsp, isWhatsAppSettingsPath } from "~/lib/csp";
import { salonQuery } from "~/lib/queries";
import { useRenderedPathname } from "~/lib/rendered-pathname";
import { pageMeta } from "~/lib/seo";
import { skinOf } from "~/lib/skin";
import type { Theme } from "~/lib/theme";
import { bootstrapQuery, publicBootstrapQuery } from "~/server/request";
import appCss from "~/styles/app.css?url";

const FALLBACK_SALON = {
  name: "Nileo",
  timezone: "Europe/Madrid",
  slotGranularityMinutes: 15,
  minNoticeMinutes: 60,
  maxDaysAhead: 60,
  onlineBookingEnabled: true,
};

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
  documentAllowsMetaPopup?: boolean;
}>()({
  // Session-dependent HTML must never be cached by a shared cache.
  // Annotated by hand: reading `ssr` from the inferred context makes it depend on `beforeLoad`.
  headers: ({ ssr }: { ssr?: { nonce?: string } }) => ({
    "Cache-Control": "private, no-store",
    ...(ssr?.nonce
      ? {
          "Content-Security-Policy": buildCsp({
            nonce: ssr.nonce,
            https: (
              currentRequestContext()?.api?.origin ??
              process.env.PUBLIC_URL ??
              ""
            ).startsWith("https://"),
            socketOrigin: currentRequestContext()?.api?.origin,
          }),
        }
      : {}),
  }),
  beforeLoad: async ({ context, location }) => {
    // CSP and COOP belong to the original response. Crossing this route boundary in either
    // direction needs a fresh document, even when navigation did not originate from a Link.
    if (
      context.documentAllowsMetaPopup !== undefined &&
      context.documentAllowsMetaPopup !== isWhatsAppSettingsPath(location.pathname)
    ) {
      throw redirect({ href: location.href, reloadDocument: true });
    }
    const [bootstrap, salon] = await Promise.all([
      context.queryClient.ensureQueryData(
        location.pathname === "/widget" ? publicBootstrapQuery : bootstrapQuery,
      ),
      context.queryClient.ensureQueryData(salonQuery).catch(() => FALLBACK_SALON),
    ]);
    if (bootstrap.adminOnly) {
      const to = adminOnlyRedirect(location.pathname, bootstrap.session);
      if (to) throw redirect({ to, replace: true });
    }
    return {
      adminOnly: bootstrap.adminOnly,
      locale: bootstrap.locale,
      theme: bootstrap.theme,
      themeId: bootstrap.session?.themeId,
      session: bootstrap.session,
      salon,
    };
  },
  head: ({ match, matches }) => {
    const locale = (match.context as { locale?: Locale }).locale ?? DEFAULT_LOCALE;
    const salon = (match.context as { salon?: typeof FALLBACK_SALON }).salon ?? FALLBACK_SALON;
    const t = createTranslator(locale);
    const pathname = matches.at(-1)?.pathname ?? "/";
    const inAdmin = pathname === "/admin" || pathname.startsWith("/admin/");
    return {
      meta: [
        { charSet: "utf-8" },
        { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
        { name: "page-type", content: "place" },
        { name: "site-kind", content: "other" },
        { name: "page-kind", content: "place" },
        ...themeColors((match.context as { themeId?: string }).themeId),
        ...pageMeta({
          title: salon.name,
          description: t("seo.home.description", { name: salon.name }),
          siteName: salon.name,
          locale,
        }),
      ],
      links: [
        {
          rel: "preload",
          href: nunitoLatin,
          as: "font",
          type: "font/woff2",
          crossOrigin: "anonymous",
        },
        ...(inAdmin
          ? []
          : [
              {
                rel: "preload",
                href: loraLatin,
                as: "font",
                type: "font/woff2",
                crossOrigin: "anonymous" as const,
              },
            ]),
        { rel: "stylesheet", href: appCss },
        { rel: "stylesheet", href: "/taste/motion/motion.css" },
        { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
        { rel: "icon", href: "/favicon-32.png", type: "image/png", sizes: "32x32" },
        { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
        { rel: "manifest", href: "/site.webmanifest" },
      ],
    };
  },
  shellComponent: RootDocument,
  component: RootLayout,
});

/** Browser chrome follows the page background. */
function themeColors(themeId: string | undefined) {
  const { theme, skin } = skinOf(themeId, undefined);
  if (skin) return [{ name: "theme-color", content: (theme.light ?? theme.dark)?.bg }];
  return [
    { name: "theme-color", content: theme.light?.bg, media: "(prefers-color-scheme: light)" },
    { name: "theme-color", content: theme.dark?.bg, media: "(prefers-color-scheme: dark)" },
  ];
}

function RootDocument({ children }: { children: ReactNode }) {
  const pathname = useRenderedPathname();
  const inAdmin = pathname === "/admin" || pathname.startsWith("/admin/");
  const state = useRouterState({ select: (s) => s.matches[0]?.context }) as
    { locale?: Locale; theme?: "light" | "dark"; themeId?: string } | undefined;
  const appearance = skinOf(state?.themeId, state?.theme);
  return (
    <html
      lang={state?.locale ?? DEFAULT_LOCALE}
      data-theme={appearance.mode}
      data-skin={appearance.skin}
      data-type={inAdmin ? "software" : "place"}
      data-radius="soft"
      data-buttons="block"
      data-motion="true"
      suppressHydrationWarning
    >
      <head>
        <HeadContent />
        <script src="/taste-head.js" />
      </head>
      <body className="flex min-h-dvh flex-col">
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootLayout() {
  const { locale, theme, themeId, session, salon } = Route.useRouteContext();
  const appearance = skinOf(themeId, theme);
  const router = useRouter();
  const queryClient = useQueryClient();

  function changeLocale(next: Locale) {
    queryClient.setQueryData(bootstrapQuery.queryKey, (previous) =>
      previous ? { ...previous, locale: next } : previous,
    );
    void router.invalidate();
  }

  function changeTheme(next: Theme) {
    // Keep the cached bootstrap in step so the server-rendered attribute and ours never disagree.
    queryClient.setQueryData(bootstrapQuery.queryKey, (previous) =>
      previous ? { ...previous, theme: next } : previous,
    );
  }

  return (
    <I18nProvider locale={locale} timeZone={salon.timezone}>
      <ToastHost>
        <Chrome
          salonName={salon.name}
          timeZone={salon.timezone}
          session={session}
          theme={appearance.mode}
          fixedTheme={appearance.fixedMode}
          locale={locale}
          onLocaleChange={changeLocale}
          onThemeChange={changeTheme}
        />
      </ToastHost>
    </I18nProvider>
  );
}

function Chrome({
  salonName,
  timeZone,
  session,
  theme,
  fixedTheme,
  locale,
  onLocaleChange,
  onThemeChange,
}: {
  salonName: string;
  timeZone: string;
  session: Parameters<typeof Header>[0]["session"];
  theme: Parameters<typeof Header>[0]["theme"];
  fixedTheme: boolean;
  locale: Locale;
  onLocaleChange: (locale: Locale) => void;
  onThemeChange: (theme: Theme) => void;
}) {
  const { adminOnly } = Route.useRouteContext();
  const mainRef = useRef<HTMLElement>(null);
  const pathname = useRenderedPathname();
  const firstRender = useRef(true);
  const inAdmin = pathname === "/admin" || pathname.startsWith("/admin/");
  const inWidget = pathname === "/widget";
  const standalone = inWidget || (isPaymentReturn(pathname) && (adminOnly || !session));

  // Move focus to the page content after client-side navigations so keyboard and screen reader
  // users land on the new page instead of being left on the link they activated.
  // the pathname is the trigger
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    mainRef.current?.focus({ preventScroll: true });
  }, [pathname]);

  return (
    <>
      {standalone && <SkipLink />}
      <OfflineBanner />
      {!standalone && (
        <Header
          adminOnly={adminOnly}
          adminMode={inAdmin}
          calendarMode={pathname === "/admin/calendar"}
          showDiscovery={["/", "/reviews", "/portfolio"].includes(pathname)}
          salonName={salonName}
          session={session}
          theme={theme}
          fixedTheme={fixedTheme}
          locale={locale}
          onLocaleChange={onLocaleChange}
          onThemeChange={onThemeChange}
        />
      )}
      <main
        // The discovery pages have a taller header: replace the node instead of sliding it.
        key={["/", "/reviews", "/portfolio"].includes(pathname) ? "discovery" : "plain"}
        id="main"
        ref={mainRef}
        tabIndex={-1}
        data-area={
          inWidget
            ? "widget"
            : inAdmin
              ? "admin"
              : pathname.startsWith("/account")
                ? "account"
                : pathname.startsWith("/book")
                  ? "booking"
                  : "public"
        }
        className="flex-1 outline-none"
      >
        <Outlet />
      </main>
      {!adminOnly && !inAdmin && !standalone && (
        <Footer salonName={salonName} timeZone={timeZone} />
      )}
    </>
  );
}
