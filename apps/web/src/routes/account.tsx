import { permissionsFor } from "@sob/contracts";
import { createFileRoute, Link, Outlet, redirect, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { PageContainer, PageHeading } from "~/components/pages";
import { Button } from "~/components/ui/button";
import { LogOutIcon } from "~/components/ui/icons";
import { useAuth } from "~/features/auth/use-auth";
import { useStampNoticeCount } from "~/features/notifications/stamp-notices";
import { createTranslator } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { resolveAccess } from "~/lib/auth/access";
import { pageMeta } from "~/lib/seo";

export const Route = createFileRoute("/account")({
  // Any signed-in role may open the account area; anonymous visitors sign in and come back.
  beforeLoad: ({ context, location }) => {
    if (resolveAccess("account", context.session).type === "signin") {
      throw redirect({ to: "/sign-in", search: { redirect: location.href } });
    }
  },
  head: ({ match }) => {
    const { locale, salon } = match.context;
    const t = createTranslator(locale);
    return {
      meta: pageMeta({
        title: t("account.title"),
        description: t("account.lead"),
        siteName: salon.name,
        locale,
        noindex: true,
      }),
    };
  },
  component: AccountLayout,
});

const tabClass = "account-tab";

function AccountLayout() {
  const { t } = useI18n();
  const auth = useAuth();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const title = pathname.endsWith("/reviews")
    ? t("reviews.title")
    : pathname.endsWith("/waitlist")
      ? t("waitlist.title")
      : pathname.endsWith("/messages")
        ? t("messages.title")
        : pathname.endsWith("/rewards")
          ? t("rewards.title")
          : pathname.endsWith("/profile")
            ? t("account.profile.title")
            : pathname.endsWith("/notifications")
              ? t("notify.title")
              : t("account.title");
  // Phones show the sections as one scrolling row: bring the current one into view.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const row = nav.current;
    const current = row?.querySelector<HTMLElement>(".active");
    if (!row || !current || row.scrollWidth <= row.clientWidth) return;
    row.scrollLeft = current.offsetLeft - (row.clientWidth - current.offsetWidth) / 2;
  }, [pathname]);
  const { session } = Route.useRouteContext();
  const notices = useStampNoticeCount(
    "client",
    session?.user.id ?? "",
    session?.user.role === "client" && Boolean(session.clientId),
  );
  return (
    <PageContainer width="max-w-6xl">
      <div className="account-layout">
        <PageHeading
          title={title}
          lead={
            session && /\/account\/?$/.test(pathname)
              ? t("common.greeting", { name: session.user.name })
              : undefined
          }
        />
        <div className="account-navigation">
          <nav ref={nav} aria-label={t("account.nav.label")}>
            <Link to="/account" activeOptions={{ exact: true }} className={tabClass}>
              {t("account.nav.appointments")}
            </Link>
            {session?.user.role === "client" && (
              <Link to="/account/waitlist" className={tabClass}>
                {t("waitlist.title")}
              </Link>
            )}
            {session?.user.role === "client" && (
              <Link to="/account/messages" className={tabClass}>
                {t("messages.title")}
              </Link>
            )}
            <Link to="/account/profile" className={tabClass}>
              {t("account.nav.profile")}
            </Link>
            {session?.user.role === "client" && (
              <Link to="/account/reviews" className={tabClass}>
                {t("reviews.title")}
              </Link>
            )}
            {session?.clientId && (
              <Link to="/account/notifications" className={tabClass}>
                {t("account.nav.notifications")}
                {notices > 0 && (
                  <span className="account-tab-count">{notices > 99 ? "99+" : notices}</span>
                )}
              </Link>
            )}
            {session &&
              (session.user.role === "client" ||
                permissionsFor(session.user.role, session.accessPreset).commerce) && (
                <Link to="/account/rewards" className={tabClass}>
                  {t("rewards.title")}
                </Link>
              )}
          </nav>
          <Button variant="ghost" onClick={() => void auth.signOut()}>
            <LogOutIcon />
            <span className="max-lg:sr-only">{t("account.signOut")}</span>
          </Button>
        </div>
        <div className="account-content min-w-0">
          <Outlet />
        </div>
      </div>
    </PageContainer>
  );
}
