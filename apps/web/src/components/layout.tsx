import { Popover } from "@base-ui/react/popover";
import { type MeResponse, permissionsFor } from "@sob/contracts";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { AccountThemePicker } from "~/features/account/appearance";
import { CalendarInbox } from "~/features/admin/calendar/inbox";
import { GlobalSearch } from "~/features/admin/global-search";
import { useAuth } from "~/features/auth/use-auth";
import { useStampNoticeCount } from "~/features/notifications/stamp-notices";
import type { Locale } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { calendarScope } from "~/lib/admin-queries";
import { friendlyTimeZone } from "~/lib/format";
import type { Theme } from "~/lib/theme";
import { LocaleSwitch, ThemeToggle } from "./shell";
import { buttonClasses } from "./ui/button";
import { BellIcon, UserIcon } from "./ui/icons";
import { Sheet } from "./ui/sheet";

export function SkipLink() {
  const { t } = useI18n();
  return (
    <a
      href="#main"
      className="sr-only z-[70] rounded-md bg-accent px-4 py-3 font-medium text-accent-fg focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
    >
      {t("a11y.skip")}
    </a>
  );
}

export function Header({
  salonName,
  session,
  theme,
  fixedTheme = false,
  locale,
  onLocaleChange,
  onThemeChange,
  showDiscovery = false,
  adminOnly = false,
  adminMode = false,
  calendarMode = false,
}: {
  showDiscovery?: boolean;
  adminOnly?: boolean;
  adminMode?: boolean;
  calendarMode?: boolean;
  salonName: string;
  session: MeResponse | null;
  theme: Theme | undefined;
  /** The chosen theme has one palette, so there is nothing to switch. */
  fixedTheme?: boolean;
  locale: Locale;
  onLocaleChange: (locale: Locale) => void;
  onThemeChange: (theme: Theme) => void;
}) {
  const { t } = useI18n();
  const auth = useAuth();
  const [themeOpen, setThemeOpen] = useState(false);
  const staff = session && session.user.role !== "client";
  const customer = !adminOnly && session?.user.role === "client" && Boolean(session.clientId);
  const rewards = useStampNoticeCount(
    "client",
    session?.user.id ?? "",
    customer && !calendarMode && !adminMode,
  );
  const access = session ? permissionsFor(session.user.role, session.accessPreset) : undefined;
  if (adminMode || calendarMode)
    return (
      <>
        <SkipLink />
        <div className="admin-account-tools" data-calendar={calendarMode || undefined}>
          {staff && (
            <GlobalSearch
              access={access}
              role={session.user.role}
              accessPreset={session.accessPreset}
            />
          )}
          {!calendarMode && staff && (
            <CalendarInbox
              userId={session.user.id}
              accessScope={calendarScope(session)}
              rewardAccess={Boolean(access?.commerce && access.clients)}
            />
          )}
          <Popover.Root>
            <Popover.Trigger
              className="calendar-account-trigger"
              aria-label={t("calendar.account")}
            >
              <UserIcon />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner sideOffset={8} align="end" className="z-50">
                <Popover.Popup
                  className="flex w-64 flex-col gap-3 rounded-lg border border-line bg-surface p-4 shadow-lg"
                  aria-label={t("calendar.account")}
                >
                  <Link to="/" className="text-sm font-semibold">
                    {salonName}
                  </Link>
                  <LocaleSwitch locale={locale} onChange={onLocaleChange} />
                  {adminOnly ? (
                    <Popover.Close
                      className="min-h-11 text-left text-sm hover:underline"
                      onClick={() => setThemeOpen(true)}
                    >
                      {t("appearance.title")}
                    </Popover.Close>
                  ) : (
                    <Link to="/account/profile" hash="appearance" className="text-sm">
                      {t("appearance.title")}
                    </Link>
                  )}
                  <div className="flex items-center justify-between">
                    <Link to="/admin/calendar" className="text-sm">
                      {t("nav.dashboard")}
                    </Link>
                    {!fixedTheme && <ThemeToggle initial={theme} onChange={onThemeChange} />}
                  </div>
                  <button
                    type="button"
                    className="border-t border-line pt-3 text-left text-sm font-medium"
                    onClick={() => void auth.signOut()}
                  >
                    {t("nav.signOut")}
                  </button>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        </div>
        {adminOnly && staff && (
          <AdminThemeSheet session={session} themeOpen={themeOpen} setThemeOpen={setThemeOpen} />
        )}
      </>
    );
  return (
    <header data-discovery={showDiscovery || undefined} className="nav site-header">
      <SkipLink />
      <div className="wrap header-bar">
        <Link to="/" className="brand-wordmark" aria-label={salonName}>
          <span aria-hidden="true" className="brand-mark" />
          {salonName}
        </Link>

        {showDiscovery && (
          <nav aria-label={t("home.ctaSecondary")} className="header-discovery">
            <a href="/#services">{t("home.services.title")}</a>
            <Link to="/reviews">{t("reviews.title")}</Link>
            <Link to="/portfolio">{t("portfolio.title")}</Link>
          </nav>
        )}
        <nav aria-label={t("nav.main")} className="header-tools">
          {staff && (
            <CalendarInbox
              userId={session.user.id}
              accessScope={calendarScope(session)}
              rewardAccess={Boolean(access?.commerce && access.clients)}
            />
          )}
          {customer && (
            <Link
              to="/account/notifications"
              className="calendar-icon-button calendar-inbox-trigger"
              aria-label={
                rewards
                  ? `${t("notify.title")} ${Math.min(rewards, 99)}${rewards > 99 ? "+" : ""}`
                  : t("notify.title")
              }
            >
              <BellIcon />
              {rewards > 0 && (
                <span className="calendar-inbox-count" aria-hidden="true">
                  {rewards > 99 ? "99+" : rewards}
                </span>
              )}
            </Link>
          )}
          <LocaleSwitch locale={locale} onChange={onLocaleChange} />
          {!fixedTheme && <ThemeToggle initial={theme} onChange={onThemeChange} />}
          {session && adminOnly && !staff ? (
            <button type="button" onClick={() => void auth.signOut()}>
              {t("nav.signOut")}
            </button>
          ) : session ? (
            <Link
              to={staff ? "/admin/calendar" : "/account"}
              className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md px-2 text-sm font-medium hover:bg-sunken sm:px-3"
              aria-label={staff ? t("nav.dashboard") : t("nav.account")}
            >
              <UserIcon />
              <span className="hidden sm:inline">
                {staff ? t("nav.dashboard") : t("nav.account")}
              </span>
            </Link>
          ) : (
            <Link
              to="/sign-in"
              className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md px-2 text-sm font-medium hover:bg-sunken sm:px-3"
              aria-label={t("nav.signIn")}
            >
              <UserIcon />
              <span className="hidden sm:inline">{t("nav.signIn")}</span>
            </Link>
          )}
          {!adminOnly && (
            <Link to="/book" className={`${buttonClasses({ variant: "primary" })} max-sm:hidden`}>
              {t("nav.book")}
            </Link>
          )}
        </nav>
      </div>
    </header>
  );
}

export function Footer({ salonName, timeZone }: { salonName: string; timeZone: string }) {
  const { t, locale } = useI18n();
  return (
    <footer className="closing site-footer">
      <div className="wrap editorial-wrap">
        <Link to="/" className="footer-wordmark">
          <span aria-hidden="true" className="brand-mark" />
          {salonName}
        </Link>
        <div className="footer-columns">
          <div className="footer-about">
            <p>{t("footer.tagline")}</p>
            <p>{t("footer.timezone", { timezone: friendlyTimeZone(timeZone, locale) })}</p>
          </div>
          <nav aria-label={t("home.services.title")} className="footer-links">
            <Link to="/book">{t("nav.book")}</Link>
            <Link to="/portfolio">{t("portfolio.title")}</Link>
            <Link to="/reviews">{t("reviews.title")}</Link>
            <Link to="/account">{t("nav.account")}</Link>
          </nav>
        </div>
        <p className="footer-legal">
          {locale === "en"
            ? "Editorial illustrations generated with AI. Client work appears in the portfolio."
            : "Ilustraciones editoriales generadas con IA. Los trabajos del salón aparecen en el portfolio."}
        </p>
      </div>
    </footer>
  );
}

function AdminThemeSheet({
  session,
  themeOpen,
  setThemeOpen,
}: {
  session: MeResponse;
  themeOpen: boolean;
  setThemeOpen: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const appearanceLink = useLocation({
    select: (location) =>
      location.pathname === "/admin/calendar" && location.search.panel === "theme",
  });
  const navigate = useNavigate();
  return (
    <Sheet
      open={themeOpen || appearanceLink}
      onOpenChange={(open) => {
        setThemeOpen(open);
        if (!open && appearanceLink)
          void navigate({
            from: "/admin/calendar",
            to: "/admin/calendar",
            search: (previous) => ({ ...previous, panel: undefined }),
            replace: true,
          });
      }}
      title={t("appearance.title")}
      size="lg"
    >
      <AccountThemePicker key={session.user.id} themeId={session.themeId} inSheet />
    </Sheet>
  );
}
