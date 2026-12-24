import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { PageHeading } from "~/components/pages";
import { TextField } from "~/components/ui/field";
import { ChevronLeftIcon } from "~/components/ui/icons";
import { adminHead } from "~/features/admin/route-head";
import { BookingPolicyForm } from "~/features/admin/settings/booking-policy-form";
import { BusinessProfileForm } from "~/features/admin/settings/business-profile-form";
import { CounterSettings } from "~/features/admin/settings/counter-settings";
import { EmailDelivery } from "~/features/admin/settings/email-delivery-form";
import { HomeVisitZonesPanel } from "~/features/admin/settings/home-visit-zones";
import { Integrations } from "~/features/admin/settings/integrations";
import { InventoryNumbering } from "~/features/admin/settings/inventory-numbering";
import { LowStockAlertsPanel } from "~/features/admin/settings/low-stock-alerts";
import { OnlineBookingControls } from "~/features/admin/settings/online-booking-controls";
import { ProfileChecklist } from "~/features/admin/settings/profile-checklist";
import { ProfileMediaEditor } from "~/features/admin/settings/profile-media-editor";
import { PublicProfileActions } from "~/features/admin/settings/public-profile-actions";
import { SettingsView } from "~/features/admin/settings/settings-view";
import { UnsavedGuard } from "~/features/admin/unsaved-guard";
import { FiscalSettingsPanel } from "~/features/fiscal/fiscal-settings";
import { IntakeAdmin } from "~/features/intake/form-admin";
import type { TranslationKey } from "~/i18n";
import type { MessageKey } from "~/i18n/messages/en";
import { useI18n } from "~/i18n/react";

const sections = {
  business: ["pos.business", "settings.name", "settings.timezone"],
  profile: [
    "settings.profile.title",
    "settings.profile.description",
    "settings.profile.address",
    "settings.profile.phone",
    "settings.profile.email",
    "settings.profile.website",
    "settings.profile.amenities",
    "settings.profile.rules",
    "settings.opening.title",
    "settings.media.title",
    "settings.profile.category",
    "settings.profile.mobileService",
  ],
  booking: [
    "pos.booking",
    "settings.section.booking",
    "settings.onlineBookingEnabled",
    "settings.granularity",
    "settings.minNotice",
    "settings.maxDays",
  ],
  reminders: ["settings.section.reminders", "settings.reminderFirst", "settings.reminderSecond"],
  email: [
    "emailDelivery.title",
    "emailDelivery.provider",
    "emailDelivery.sender",
    "emailDelivery.senderName",
    "emailDelivery.host",
    "emailDelivery.port",
    "emailDelivery.encryption",
    "emailDelivery.username",
    "emailDelivery.smtpPassword",
    "emailDelivery.gmailPassword",
    "emailDelivery.gmailHint",
    "emailDelivery.resendKey",
  ],
  integrations: [
    "integrations.title",
    "bookingAccess.title",
    "bookingAccess.enabled",
    "bookingAccess.domains",
    "gateways.title",
    "gateways.lead",
    "integrations.lead",
    "integrations.rest",
    "integrations.mcp",
  ],
  numbering: [
    "settings.numbering.title",
    "settings.numbering.orders",
    "settings.numbering.receipts",
  ],
  counter: [
    "settings.counter.title",
    "settings.counter.tips",
    "settings.counter.footer",
    "settings.counter.methods",
  ],
  stockAlerts: ["inventory.alerts.title", "inventory.alerts.enabled"],
  homeVisits: [
    "homeVisit.zones.title",
    "homeVisit.zones.postcodes",
    "homeVisit.zones.fee",
    "homeVisit.zones.travel",
  ],
  invoicing: [
    "fiscal.title",
    "fiscal.legalName",
    "fiscal.taxId",
    "fiscal.series",
    "fiscal.register",
  ],
  protection: [
    "protection.title",
    "protection.enabled",
    "protection.kind",
    "protection.value",
    "protection.hold",
    "protection.window",
    "protection.late",
    "protection.noShow",
    "protection.trusted",
  ],
  documents: ["intake.title"],
} as const satisfies Record<string, readonly [MessageKey, ...MessageKey[]]>;
type SettingsSection = keyof typeof sections;

/** The settings index: one card per section, grouped by area (like a control panel). */
const AREAS: { title: TranslationKey; sections: SettingsSection[] }[] = [
  { title: "settingsUx.area.business", sections: ["business", "profile"] },
  {
    title: "settingsUx.area.booking",
    sections: ["booking", "protection", "homeVisits", "documents"],
  },
  { title: "settingsUx.area.communication", sections: ["reminders", "email"] },
  {
    title: "settingsUx.area.money",
    sections: ["counter", "invoicing", "numbering", "stockAlerts"],
  },
  { title: "settingsUx.area.integrations", sections: ["integrations"] },
];
const DESCRIPTIONS: Record<SettingsSection, TranslationKey> = {
  business: "settingsUx.desc.business",
  profile: "settingsUx.desc.profile",
  booking: "settingsUx.desc.booking",
  reminders: "settingsUx.desc.reminders",
  email: "settingsUx.desc.email",
  integrations: "settingsUx.desc.integrations",
  numbering: "settingsUx.desc.numbering",
  counter: "settingsUx.desc.counter",
  stockAlerts: "settingsUx.desc.stockAlerts",
  homeVisits: "settingsUx.desc.homeVisits",
  invoicing: "settingsUx.desc.invoicing",
  protection: "settingsUx.desc.protection",
  documents: "settingsUx.desc.documents",
};

const directoryLinks = [
  { label: "account.profile.title", to: "/account/profile" },
  { label: "desktop.devices.title", to: "/account/profile", hash: "desktop-devices" },
  { label: "oauth.connections.title", to: "/account/profile", hash: "connected-apps" },
  { label: "WhatsApp Business", to: "/admin/whatsapp" },
  { label: "services.title", to: "/admin/services" },
  { label: "commerce.title", to: "/admin/commerce", search: { view: "cash" } },
  { label: "inventory.title", to: "/admin/commerce", search: { view: "inventory" } },
] as const satisfies readonly {
  label: MessageKey | "WhatsApp Business";
  to: string;
  hash?: string;
  search?: { view: "cash" | "inventory" };
}[];

function searchText(value: string, locale: string) {
  return value.toLocaleLowerCase(locale).normalize("NFD").replace(/\p{M}/gu, "");
}

export const Route = createFileRoute("/admin/settings")({
  validateSearch: (search: Record<string, unknown>): { section?: SettingsSection } => {
    const value = search.section;
    return typeof value === "string" && Object.hasOwn(sections, value)
      ? { section: value as SettingsSection }
      : {};
  },
  head: adminHead("settings.title"),
  component: SettingsPage,
});

function SettingsPage() {
  const { t, locale } = useI18n();
  const { session, adminOnly } = Route.useRouteContext();
  // No section: the index of cards. A section: its page, with a way back to the index.
  const { section } = Route.useSearch();
  const navigate = Route.useNavigate();
  const [visited, setVisited] = useState(() => new Set<SettingsSection>(section ? [section] : []));
  // Keep forms already opened mounted so navigating within Ajustes preserves their drafts.
  if (section && !visited.has(section)) setVisited(new Set([...visited, section]));
  const [intakeDirty, setIntakeDirty] = useState(false);
  const [filter, setFilter] = useState("");
  const terms = searchText(filter.trim(), locale).split(/\s+/);
  const matches = (labels: readonly string[]) => {
    const text = searchText(labels.join(" "), locale);
    return terms.every((term) => text.includes(term));
  };
  const localResults = (Object.keys(sections) as SettingsSection[]).filter((value) =>
    matches(sections[value].map((key) => t(key))),
  );
  const linkedResults = directoryLinks.flatMap(({ label, ...target }) => {
    const title = label === "WhatsApp Business" ? label : t(label);
    return matches([title]) ? [{ title, ...target }] : [];
  });
  return (
    <>
      <UnsavedGuard dirty={intakeDirty} preserveOnSearchChange />
      <PageHeading title={t("settings.title")} lead={t("settings.lead")} />
      <div className={section ? "space-y-4" : "hidden"}>
        <Link
          to="/admin/settings"
          search={{}}
          className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-accent-text hover:underline"
        >
          <ChevronLeftIcon width={16} height={16} />
          {t("settingsUx.back")}
        </Link>
        {/* Every other section opens with its own heading. */}
        {(section === "business" || section === "profile") && (
          <h2 className="text-heading">{t(sections[section][0])}</h2>
        )}
      </div>
      <div className={section ? "hidden" : "space-y-8"}>
        <search aria-label={t("settings.search")}>
          <TextField
            type="search"
            name="settings-filter"
            label={t("settings.search")}
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </search>
        {AREAS.map((area) => {
          const cards = area.sections.filter((value) => localResults.includes(value));
          if (!cards.length) return null;
          return (
            <section key={area.title} aria-label={t(area.title)} className="space-y-3">
              <h2 className="text-heading">{t(area.title)}</h2>
              <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {cards.map((value) => (
                  <li key={value}>
                    <Link
                      to="/admin/settings"
                      search={{ section: value }}
                      className="flex h-full min-h-20 flex-col gap-1 rounded-xl border border-line bg-surface p-4 hover:border-line-strong"
                    >
                      <span className="font-medium">{t(sections[value][0])}</span>
                      <span className="text-sm text-muted">{t(DESCRIPTIONS[value])}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
        {linkedResults.length > 0 && (
          <section aria-label={t("settingsUx.area.related")} className="space-y-3">
            <h2 className="text-heading">{t("settingsUx.area.related")}</h2>
            <p className="text-sm text-muted">{t("settingsUx.relatedLead")}</p>
            <ul className="flex flex-wrap gap-2">
              {linkedResults.map(({ title, ...target }) => (
                <li key={title}>
                  <Link
                    {...target}
                    className="inline-flex min-h-11 items-center gap-1 rounded-full border border-line px-4 text-sm hover:border-line-strong"
                  >
                    {title}
                    <span aria-hidden="true">↗</span>
                    <span className="sr-only">{t("settingsUx.leaves")}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
        <p role="status" className="text-sm text-muted">
          {!localResults.length && !linkedResults.length && t("settings.search.empty")}
        </p>
      </div>
      <div className={section ? "" : "hidden"}>
        <div className="min-w-0">
          <div
            id="salon-settings"
            hidden={section !== "business" && section !== "booking" && section !== "reminders"}
            className="settings-section"
          >
            <SettingsView
              section={
                section === "business" || section === "booking" || section === "reminders"
                  ? section
                  : "business"
              }
              onInvalidSection={(value) => void navigate({ search: { section: value } })}
            />
            {section === "booking" && <OnlineBookingControls />}
          </div>
          <div id="business-profile" hidden={section !== "profile"} className="settings-section">
            {visited.has("profile") && (
              <div className="space-y-8">
                {!adminOnly && <PublicProfileActions />}
                <ProfileChecklist />
                <BusinessProfileForm />
                <ProfileMediaEditor />
              </div>
            )}
          </div>
          <div id="email-delivery" hidden={section !== "email"} className="settings-section">
            {visited.has("email") && session && <EmailDelivery email={session.user.email} />}
          </div>
          <div id="integrations" hidden={section !== "integrations"} className="settings-section">
            {visited.has("integrations") && <Integrations />}
          </div>
          <div
            id="inventory-numbering"
            hidden={section !== "numbering"}
            className="settings-section"
          >
            {visited.has("numbering") && <InventoryNumbering />}
          </div>
          <div
            id="counter-settings-section"
            hidden={section !== "counter"}
            className="settings-section"
          >
            {visited.has("counter") && <CounterSettings />}
          </div>
          <div id="stock-alerts" hidden={section !== "stockAlerts"} className="settings-section">
            {visited.has("stockAlerts") && <LowStockAlertsPanel />}
          </div>
          <div id="home-visits" hidden={section !== "homeVisits"} className="settings-section">
            {visited.has("homeVisits") && <HomeVisitZonesPanel />}
          </div>
          <div id="fiscal-invoicing" hidden={section !== "invoicing"} className="settings-section">
            {visited.has("invoicing") && <FiscalSettingsPanel />}
          </div>
          <div id="booking-policy" hidden={section !== "protection"} className="settings-section">
            {visited.has("protection") && <BookingPolicyForm />}
          </div>
          <div id="intake-settings" hidden={section !== "documents"} className="settings-section">
            {visited.has("documents") && <IntakeAdmin onDirtyChange={setIntakeDirty} />}
          </div>
        </div>
      </div>
    </>
  );
}
