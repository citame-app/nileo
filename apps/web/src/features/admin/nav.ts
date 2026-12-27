import { permissionsFor, type StaffAccessPreset, type UserRole } from "@sob/contracts";

export type AdminSection =
  | "calendar"
  | "waitlist"
  | "commerce"
  | "inventory"
  | "rewards"
  | "clients"
  | "messages"
  | "services"
  | "staff"
  | "reports"
  | "marketing"
  | "reputation"
  | "settings";

/** Sections that share the sales page, so a sale in progress survives a look at the stock. */
type SalesView = { view: "inventory" | "rewards" };

export interface AdminNavItem {
  section: AdminSection;
  to: string;
  search?: SalesView;
}

interface SectionConfig extends AdminNavItem {
  roles: readonly UserRole[];
}

const BOTH = ["owner", "staff"] as const;

/** Navigation order. The API enforces the same matrix (ADR 0004); this decides what to show. */
const SECTIONS: readonly SectionConfig[] = [
  { section: "calendar", to: "/admin/calendar", roles: BOTH },
  { section: "waitlist", to: "/admin/waitlist", roles: BOTH },
  { section: "commerce", to: "/admin/commerce", roles: BOTH },
  {
    section: "inventory",
    to: "/admin/commerce",
    search: { view: "inventory" },
    roles: BOTH,
  },
  { section: "rewards", to: "/admin/commerce", search: { view: "rewards" }, roles: BOTH },
  { section: "clients", to: "/admin/clients", roles: BOTH },
  { section: "messages", to: "/admin/messages", roles: BOTH },
  { section: "services", to: "/admin/services", roles: ["owner"] },
  { section: "staff", to: "/admin/staff", roles: BOTH },
  { section: "reports", to: "/admin/reports", roles: BOTH },
  { section: "marketing", to: "/admin/marketing", roles: ["owner"] },
  { section: "reputation", to: "/admin/reputation", roles: BOTH },
  { section: "settings", to: "/admin/settings", roles: ["owner"] },
];

export function sectionOfPath(pathname: string, search?: { view?: unknown }): AdminSection {
  if (pathname === "/admin/whatsapp" || pathname === "/admin/whatsapp/") return "settings";
  const segment = pathname.replace(/^\/admin\/?/, "").split("/")[0] ?? "";
  const page = SECTIONS.filter((s) => s.to === `/admin/${segment}`);
  return (
    (page.find((s) => s.search && s.search.view === search?.view) ?? page[0])?.section ?? "calendar"
  );
}

export function adminNavFor(role: UserRole, preset?: StaffAccessPreset | null): AdminNavItem[] {
  const permissions = permissionsFor(role, preset);
  const allowed = (s: SectionConfig) => {
    if (role === "client") return false;
    switch (s.section) {
      case "waitlist":
        return permissions.clients && permissions.editCalendar;
      case "services":
      case "reputation":
      case "marketing":
        return permissions.editCatalog;
      case "settings":
        return permissions.manageSettings;
      case "commerce":
      case "rewards":
        return permissions.commerce;
      case "inventory":
        return permissions.commerce && permissions.readInventory;
      case "clients":
      case "messages":
        return permissions.clients;
      case "reports":
        return permissions.operationalReports;
      default:
        return s.roles.includes(role);
    }
  };
  return SECTIONS.filter(allowed).map(({ section, to, search }) => ({
    section,
    to,
    ...(search ? { search } : {}),
  }));
}

export type AdminGuardDecision =
  { type: "allow" } | { type: "redirect"; to: "/admin/calendar" | "/account"; notice: "forbidden" };

export function adminGuard(
  pathname: string,
  role: UserRole,
  preset?: StaffAccessPreset | null,
): AdminGuardDecision {
  if (role === "client") return { type: "redirect", to: "/account", notice: "forbidden" };
  const config = SECTIONS.find((s) => s.section === sectionOfPath(pathname));
  if (adminNavFor(role, preset).some((item) => item.section === config?.section))
    return { type: "allow" };
  return { type: "redirect", to: "/admin/calendar", notice: "forbidden" };
}
