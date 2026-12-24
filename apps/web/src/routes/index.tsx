import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { PageContainer } from "~/components/pages";
import { buttonClasses } from "~/components/ui/button";
import { CalendarIcon, ChevronRightIcon, ClockIcon } from "~/components/ui/icons";
import { Skeleton } from "~/components/ui/states";
import { catalogText, ServiceSearch } from "~/features/booking/catalog-browser";
import { FlashStorefront } from "~/features/booking/flash-storefront";
import { GiftStorefront } from "~/features/booking/gift-storefront";
import { eligibleStaff } from "~/features/booking/logic";
import {
  openingRangesOn,
  PublicBusinessProfile,
  publicProfileImageUrl,
} from "~/features/booking/public-business-profile";
import { SalonFacts, serviceGroups } from "~/features/booking/salon-facts";
import { priceLabel } from "~/features/booking/service-price";
import { createTranslator } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDuration, localDateOf } from "~/lib/format";
import { salonQuery, servicesQuery, staffQuery } from "~/lib/queries";
import { pageMeta } from "~/lib/seo";
import { documentOrigin, jsonLd, salonStructuredData } from "~/lib/structured-data";

export const Route = createFileRoute("/")({
  preloadStaleTime: 0,
  loader: {
    staleReloadMode: "blocking",
    handler: async ({ context }) => {
      const [, , salon, published, gifts, flash, reviews] = await Promise.all([
        context.queryClient.ensureQueryData(servicesQuery),
        context.queryClient.ensureQueryData(staffQuery),
        context.queryClient.ensureQueryData(salonQuery),
        api()
          .businessProfile()
          .catch(() => ({ profile: null, openingSchedule: undefined, images: undefined })),
        api()
          .giftCards.publicOffers()
          .catch(() => ({ offers: [] })),
        api()
          .rewards.flashOffers()
          .catch(() => ({ offers: [] })),
        api()
          .reviews.public()
          .then(({ total, average }) => ({ total, average }))
          .catch(() => null),
      ]);
      return {
        ...published,
        reviewSummary: reviews,
        giftOffers: gifts.offers,
        flashOffers: flash.offers,
        localDate: localDateOf(new Date().toISOString(), salon.timezone),
      };
    },
  },
  head: ({ match, loaderData }) => {
    const { locale, salon } = match.context;
    const t = createTranslator(locale);
    const origin = documentOrigin();
    return {
      meta: pageMeta({
        title: salon.name,
        description: t("seo.home.description", { name: salon.name }),
        siteName: salon.name,
        locale,
      }),
      // A data block, never executed: CSP does not need a nonce for it.
      scripts: origin
        ? [
            {
              type: "application/ld+json",
              children: jsonLd(
                salonStructuredData({
                  origin,
                  name: salon.name,
                  profile: loaderData?.profile ?? null,
                  openingSchedule: loaderData?.openingSchedule,
                  images: loaderData?.images,
                }),
              ),
            },
          ]
        : [],
    };
  },
  pendingComponent: HomeSkeleton,
  component: Home,
});

function HomeSkeleton() {
  return (
    <PageContainer width="max-w-7xl">
      <div className="space-y-6 py-16" aria-busy="true">
        <Skeleton className="h-6 w-40" />
        <Skeleton className="h-16 w-full max-w-xl" />
        <Skeleton className="h-6 w-full max-w-md" />
        <Skeleton className="h-12 w-48" />
      </div>
    </PageContainer>
  );
}

function Home() {
  const { profile, openingSchedule, images, localDate, giftOffers, flashOffers, reviewSummary } =
    Route.useLoaderData();
  const logo = images?.find(({ kind }) => kind === "logo");
  const cover = images?.find(({ kind }) => kind === "cover");
  const { t, locale } = useI18n();
  const { data: salon } = useSuspenseQuery(salonQuery);
  const { data: services } = useSuspenseQuery(servicesQuery);
  const { data: staff } = useSuspenseQuery(staffQuery);
  const flash = useQuery({
    queryKey: ["public-flash-offers"],
    queryFn: ({ signal }) => api().rewards.flashOffers(signal),
    initialData: { offers: flashOffers },
    refetchOnMount: "always",
    refetchInterval: 30000,
  });
  const [search, setSearch] = useState("");
  const query = catalogText(search);
  const groups = serviceGroups(services, t("bookingUx.home.otherServices"), locale)
    .map((group) => ({
      ...group,
      services: group.services.filter(
        (service) =>
          !query ||
          catalogText(`${group.name} ${service.name} ${service.description ?? ""}`).includes(query),
      ),
    }))
    .filter((group) => group.services.length);
  const steps = ["home.how.one", "home.how.two", "home.how.three"] as const;
  const momentRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = momentRef.current;
    const entryId = "salon-motion-entry";
    if (!document.getElementById(entryId)) {
      const script = document.createElement("script");
      script.id = entryId;
      script.type = "module";
      script.src = "/taste-entry.js";
      document.head.appendChild(script);
    }
    window.dispatchEvent(new Event("sob:public-mounted"));
    return () => {
      window.dispatchEvent(new CustomEvent("sob:public-unmounted", { detail: element }));
    };
  }, []);

  return (
    <>
      <section className="hero hero--place salon-hero" data-enter="" aria-labelledby="home-title">
        <div className="wrap editorial-wrap salon-hero-grid">
          <div className="salon-hero-copy">
            {logo && (
              <img
                src={publicProfileImageUrl(logo)}
                alt={logo.alt}
                width={logo.width}
                height={logo.height}
                className="salon-logo"
              />
            )}
            <h1 id="home-title" data-enter-whole="">
              {t("home.title")}
            </h1>
            <p className="salon-hero-lead">{t("home.lead", { name: salon.name })}</p>
            <div className="salon-hero-action">
              <Link to="/book" className="salon-reserve">
                <CalendarIcon width={19} height={19} />
                {t("home.cta")}
              </Link>
              <a href="#services">
                {t("home.ctaSecondary")}
                <ChevronRightIcon width={16} height={16} />
              </a>
            </div>
          </div>
          <div className="hero__media salon-hero-media m-zoom" data-enter-media="">
            {cover ? (
              <img
                src={publicProfileImageUrl(cover)}
                alt={cover.alt}
                width={cover.width}
                height={cover.height}
                fetchPriority="high"
              />
            ) : (
              <img
                src="/images/editorial/hair-v1-1536.webp"
                srcSet="/images/editorial/hair-v1-640.webp 640w, /images/editorial/hair-v1-1024.webp 1024w, /images/editorial/hair-v1-1536.webp 1536w"
                sizes="(min-width: 960px) 78vw, 100vw"
                width="1536"
                height="1024"
                fetchPriority="high"
                alt={
                  locale === "en"
                    ? "Hair being gently combed, beauty editorial illustration"
                    : "Cuidado del cabello con un peine, ilustración editorial de belleza"
                }
              />
            )}
          </div>
        </div>
      </section>

      <SalonFacts
        address={profile?.address ?? null}
        reviews={reviewSummary}
        today={openingRangesOn(openingSchedule, localDate)}
        hasSchedule={Boolean(openingSchedule?.weekly)}
      />
      <section
        id="services"
        aria-labelledby="services-title"
        className="salon-offer editorial-section"
      >
        <div className="wrap editorial-wrap salon-offer-grid">
          <header className="salon-menu-heading">
            <h2 id="services-title">{t("home.services.title")}</h2>
            <ServiceSearch value={search} onChange={setSearch} />
          </header>
          <div className="min-w-0">
            {!groups.length && (
              <div role="status" className="space-y-3 py-5">
                <p>{t(query ? "services.noMatches" : "booking.services.empty.title")}</p>
                {search && (
                  <button
                    type="button"
                    className={buttonClasses({ variant: "secondary" })}
                    onClick={() => setSearch("")}
                  >
                    {t("services.clearFilters")}
                  </button>
                )}
              </div>
            )}
            {groups.map((group) => (
              <section key={group.name} aria-label={group.name} className="service-group">
                {group.name && <h3 className="service-group-title">{group.name}</h3>}
                <ul className="service-menu">
                  {group.services.map((service) => (
                    <li key={service.id}>
                      <Link
                        // Straight to the day and time when someone can do it: the service is chosen.
                        to={eligibleStaff(staff, [service.id]).length > 0 ? "/book/time" : "/book"}
                        search={
                          eligibleStaff(staff, [service.id]).length > 0
                            ? { services: service.id, staff: "any" }
                            : { services: service.id }
                        }
                        className="service-menu-row group"
                      >
                        <span className="min-w-0">
                          <span className="service-menu-name">{service.name}</span>
                          {service.description && (
                            <span className="service-menu-description">{service.description}</span>
                          )}
                          <span className="service-menu-meta">
                            <ClockIcon width={16} height={16} />
                            {formatDuration(service.durationMinutes, locale)}
                          </span>
                        </span>
                        <span className="service-menu-price">
                          {priceLabel(t, locale, service)}
                          <span className="service-menu-book">
                            {t("home.services.book")}
                            <ChevronRightIcon width={16} height={16} />
                          </span>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
          <aside className="salon-offer-aside">
            <figure
              ref={momentRef}
              className="frame frame--photo salon-offer-photo m-zoom"
              data-moment="picture-develops"
              data-moment-opts='{"look":"film","duration":1600}'
            >
              <img
                src="/images/editorial/nails-v1-800.webp"
                srcSet="/images/editorial/nails-v1-480.webp 480w, /images/editorial/nails-v1-800.webp 800w"
                sizes="(min-width: 960px) 36vw, 100vw"
                width="800"
                height="800"
                loading="lazy"
                decoding="async"
                alt={
                  locale === "en"
                    ? "Rose manicure on ivory linen, editorial illustration"
                    : "Manicura rosa sobre lino marfil, ilustración editorial"
                }
              />
            </figure>
            <h3>{t("home.cta")}</h3>
            <p>{t("home.services.lead")}</p>
            <Link to="/book" className={buttonClasses({ variant: "secondary" })}>
              {t("booking.services.title")}
              <ChevronRightIcon width={16} height={16} />
            </Link>
            <p className="text-sm text-muted">{t("home.window", { days: salon.maxDaysAhead })}</p>
          </aside>
        </div>
      </section>

      <FlashStorefront
        offers={flash.isSuccess ? flash.data.offers : []}
        bookableServiceIds={
          new Set(
            services.filter((service) => service.catalog?.kind !== "addon").map(({ id }) => id),
          )
        }
      />
      <GiftStorefront offers={giftOffers} />
      {profile && (
        <PublicBusinessProfile
          profile={profile}
          openingSchedule={openingSchedule}
          gallery={images?.filter(({ kind }) => kind === "gallery")}
          initialDate={localDate}
          timezone={salon.timezone}
        />
      )}
      <section aria-labelledby="how-title" className="salon-how editorial-section">
        <div className="wrap editorial-wrap salon-how-grid">
          <header className="editorial-section-heading">
            <h2 id="how-title">{t("home.how.title")}</h2>
          </header>
          <ol className="booking-instructions">
            {steps.map((key) => (
              <li key={key}>
                <p>{t(key)}</p>
              </li>
            ))}
          </ol>
          {staff.length > 0 && (
            <div className="salon-team">
              <p className="team-label">{t("home.team.title")}</p>
              <ul>
                {staff.map((member) => (
                  <li key={member.id}>
                    <span aria-hidden="true">{member.displayName.slice(0, 1).toUpperCase()}</span>
                    {member.displayName}
                    {member.jobTitle && <small> · {member.jobTitle}</small>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </section>
      <section aria-labelledby="final-title" className="salon-close">
        <div className="wrap editorial-wrap salon-signoff">
          <p className="salon-wordmark">{salon.name}</p>
          <div>
            <h2 id="final-title">{t("home.final.title")}</h2>
            <Link to="/book" className={buttonClasses({ size: "lg" })}>
              {t("home.cta")}
              <ChevronRightIcon />
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
