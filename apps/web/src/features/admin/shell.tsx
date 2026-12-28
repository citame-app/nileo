import { permissionsFor, type StaffAccessPreset, type UserRole } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ComponentType, type ReactNode, useEffect, useState } from "react";
import {
  BoxIcon,
  CalendarIcon,
  ChartIcon,
  ChatIcon,
  ClockIcon,
  CreditCardIcon,
  GiftIcon,
  MegaphoneIcon,
  MenuIcon,
  ScissorsIcon,
  SettingsIcon,
  StarIcon,
  UserIcon,
  UsersIcon,
} from "~/components/ui/icons";
import { Sheet } from "~/components/ui/sheet";
import type { TranslationKey } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { cn } from "~/lib/cn";
import { CalendarLiveProvider } from "./calendar/live-provider";
import { CentreSwitcher } from "./centre-switcher";
import { type AdminSection, adminNavFor } from "./nav";
import { UpdateButton, UpdateSheet, useUpdates } from "./updates";

const ICONS: Record<AdminSection, ComponentType<{ width?: number; height?: number }>> = {
  calendar: CalendarIcon,
  waitlist: ClockIcon,
  commerce: CreditCardIcon,
  inventory: BoxIcon,
  rewards: GiftIcon,
  clients: UserIcon,
  messages: ChatIcon,
  services: ScissorsIcon,
  staff: UsersIcon,
  reports: ChartIcon,
  reputation: StarIcon,
  marketing: MegaphoneIcon,
  settings: SettingsIcon,
};

/** Phones fit this many sections in the bottom bar before the rest move behind "More". */
const BOTTOM_BAR_MAX = 5;
/** What the front desk reaches for most; the rest of the owner sections live under "More". */
const BOTTOM_BAR_PRIORITY: readonly AdminSection[] = ["calendar", "commerce", "clients"];

function useNavLabel() {
  const { t } = useI18n();
  return (section: AdminSection, role: UserRole): string => {
    const key: TranslationKey =
      section === "staff" && role === "staff"
        ? "admin.nav.staffOwn"
        : (`admin.nav.${section}` as TranslationKey);
    return t(key);
  };
}

export function AdminShell({
  role,
  accessPreset,
  staffId,
  refreshAccess,
  active,
  children,
}: {
  role: UserRole;
  accessPreset?: StaffAccessPreset | null;
  staffId?: string | null;
  refreshAccess?: (signal: AbortSignal) => Promise<void>;
  active: AdminSection;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const label = useNavLabel();
  const items = adminNavFor(role, accessPreset);
  const fits = items.length <= BOTTOM_BAR_MAX;
  const inline = fits ? items : items.filter((i) => BOTTOM_BAR_PRIORITY.includes(i.section));
  const overflow = fits ? [] : items.filter((i) => !BOTTOM_BAR_PRIORITY.includes(i.section));
  const updates = useUpdates(role === "owner");
  const [moreOpen, setMoreOpen] = useState(false);

  // The fixed bottom bar (56px, min-h-14) must not be covered by toasts: tell the toast viewport.
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--bottom-nav", "3.5rem");
    return () => {
      root.style.removeProperty("--bottom-nav");
    };
  }, []);

  return (
    <CalendarLiveProvider staffId={staffId} refreshAccess={refreshAccess}>
      <div className="admin-shell w-full md:grid" data-section={active}>
        <aside className="admin-sidebar hidden md:block">
          <Link
            to="/admin/calendar"
            activeOptions={{ exact: true }}
            aria-label="Nileo"
            className="admin-rail-brand"
          >
            <AppLogo />
          </Link>
          <nav
            aria-label={t("admin.nav.label")}
            className="sticky top-16 flex max-h-[calc(100dvh-4rem)] min-h-[calc(100dvh-4rem)] flex-col gap-1 overflow-y-auto border-r border-line px-4 py-7"
          >
            <p className="sidebar-label mb-4 px-3 text-sm font-semibold text-muted">
              {t("admin.nav.label")}
            </p>
            {items.map((item) => {
              const Icon = ICONS[item.section];
              const current = item.section === active;
              return (
                <Link
                  key={item.section}
                  to={item.to}
                  search={item.search}
                  activeOptions={{ exact: true }}
                  title={label(item.section, role)}
                  aria-current={current ? "page" : undefined}
                  className={cn(
                    "flex min-h-11 items-center gap-3 rounded-md px-3 text-[0.95rem] font-medium transition-colors",
                    current
                      ? "bg-accent text-accent-fg"
                      : "text-muted hover:bg-sunken hover:text-fg",
                  )}
                >
                  <Icon width={20} height={20} />
                  <span className="admin-nav-label">
                    {label(
                      item.section,
                      permissionsFor(role, accessPreset).editSchedules ? "owner" : role,
                    )}
                  </span>
                </Link>
              );
            })}
            {role === "owner" && <CentreSwitcher />}
            {updates.status && <UpdateButton {...updates} />}
          </nav>
        </aside>

        <div className="admin-workspace min-w-0">{children}</div>

        <nav
          aria-label={`${t("admin.nav.label")} (mobile)`}
          className="admin-tabbar fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] md:hidden"
        >
          <ul className="mx-auto flex max-w-xl">
            {updates.status && (
              <li className="flex-1">
                <UpdateButton {...updates} mobile />
              </li>
            )}
            {inline.map((item) => {
              const Icon = ICONS[item.section];
              const current = item.section === active;
              return (
                <li key={item.section} className="flex-1">
                  <Link
                    to={item.to}
                    search={item.search}
                    activeOptions={{ exact: true }}
                    aria-current={current ? "page" : undefined}
                    className={cn(
                      "flex min-h-14 flex-col items-center justify-center gap-0.5 px-1 text-[0.7rem] font-medium",
                      current ? "text-accent-text" : "text-muted",
                    )}
                  >
                    <Icon width={22} height={22} />
                    <span className="max-w-full truncate">
                      {label(
                        item.section,
                        permissionsFor(role, accessPreset).editSchedules ? "owner" : role,
                      )}
                    </span>
                  </Link>
                </li>
              );
            })}
            {overflow.length > 0 && (
              <li className="flex-1">
                <button
                  type="button"
                  onClick={() => setMoreOpen(true)}
                  aria-current={
                    overflow.some((item) => item.section === active) ? "page" : undefined
                  }
                  aria-haspopup="dialog"
                  aria-expanded={moreOpen}
                  className={cn(
                    "flex min-h-14 w-full flex-col items-center justify-center gap-0.5 px-1 text-[0.7rem] font-medium",
                    overflow.some((o) => o.section === active) ? "text-accent-text" : "text-muted",
                  )}
                >
                  <MenuIcon width={22} height={22} />
                  {t("admin.nav.more")}
                </button>
              </li>
            )}
          </ul>
        </nav>

        {updates.status && <UpdateSheet {...updates} status={updates.status} />}
        <Sheet open={moreOpen} onOpenChange={setMoreOpen} title={t("admin.nav.more")}>
          <ul className="space-y-1">
            {overflow.map((item) => {
              const Icon = ICONS[item.section];
              return (
                <li key={item.section}>
                  <Link
                    to={item.to}
                    search={item.search}
                    activeOptions={{ exact: true }}
                    onClick={() => setMoreOpen(false)}
                    aria-current={item.section === active ? "page" : undefined}
                    className="flex min-h-12 items-center gap-3 rounded-md px-3 font-medium hover:bg-sunken"
                  >
                    <Icon width={22} height={22} />
                    {label(
                      item.section,
                      permissionsFor(role, accessPreset).editSchedules ? "owner" : role,
                    )}
                  </Link>
                </li>
              );
            })}
          </ul>
          {role === "owner" && <CentreSwitcher inline />}
        </Sheet>
      </div>
    </CalendarLiveProvider>
  );
}

/** The salon logo from Settings › Profile; the Nileo mark until one is uploaded. */
function AppLogo() {
  const brand = useQuery({
    queryKey: ["admin", "settings", "brand"],
    queryFn: ({ signal }) => api().admin.settings.brand(signal),
    staleTime: 5 * 60_000,
  });
  const logo = brand.data?.logo;
  if (!logo) return <img src="/favicon.svg" width={44} height={44} alt="" />;
  return (
    <img
      src={`/api/admin/settings/brand/logo/${logo.version}`}
      alt=""
      width={logo.width}
      height={logo.height}
      className="size-14 rounded-lg bg-surface object-contain"
    />
  );
}
