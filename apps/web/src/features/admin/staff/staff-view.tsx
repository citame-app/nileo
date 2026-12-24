import { ApiError } from "@sob/api-client";
import {
  idSchema,
  localDateSchema,
  permissionsFor,
  type StaffAccessPreset,
  shiftWeekStart,
  teamShiftWeekStartSchema,
  type UserRole,
} from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ChevronLeftIcon } from "~/components/ui/icons";
import { ErrorState, Skeleton } from "~/components/ui/states";
import { TabPanel, Tabs } from "~/components/ui/tabs";
import { useI18n } from "~/i18n/react";
import { adminStaffQuery } from "~/lib/admin-queries";
import { AccessPanel } from "./access-panel";
import { CapacityPanel } from "./capacity-panel";
import { DateShiftEditor } from "./date-shifts";
import { ExternalCalendars } from "./external-calendars";
import { HoursEditor } from "./hours-editor";
import { StaffPortrait, StaffPortraitEditor } from "./staff-portrait";
import { StaffProfilePanel } from "./staff-profile";
import { StaffServices } from "./staff-services";
import { TeamList } from "./team-list";
import { TimeOffPanel } from "./time-off-panel";

export interface StaffSearch {
  member?: string;
  section?: "shifts" | "time" | "desk" | "resources" | "commissions";
  week?: string;
  tab: StaffTab;
}

/** Profile tabs, most frequent first: the weekly schedule is the default. */
export const STAFF_TABS = [
  "hours",
  "services",
  "timeoff",
  "dates",
  "profile",
  "access",
  "commissions",
] as const;
export type StaffTab = (typeof STAFF_TABS)[number];
const isStaffTab = (value: unknown): value is StaffTab =>
  (STAFF_TABS as readonly unknown[]).includes(value);

export function validateStaffSearch(raw: Record<string, unknown>): StaffSearch {
  const member = idSchema.safeParse(raw.member);
  const date = localDateSchema.safeParse(raw.week);
  const week = date.success
    ? teamShiftWeekStartSchema.safeParse(shiftWeekStart(date.data))
    : undefined;
  const section = raw.section;
  return {
    ...(member.success ? { member: member.data } : {}),
    ...(section === "shifts" ||
    section === "time" ||
    section === "desk" ||
    section === "resources" ||
    section === "commissions"
      ? { section }
      : {}),
    ...(week?.success ? { week: week.data } : {}),
    tab: isStaffTab(raw.tab) ? raw.tab : section !== "shifts" ? "hours" : "dates",
  };
}

export function StaffView({
  search,
  onSearchChange,
  role,
  ownStaffId,
  actorUserId,
  actorEmail,
  accessPreset,
  onOpenCommissions,
}: {
  search: StaffSearch;
  onSearchChange: (search: StaffSearch) => void;
  role: UserRole;
  ownStaffId: string | null;
  actorUserId?: string;
  actorEmail?: string;
  accessPreset?: StaffAccessPreset | null;
  /** Opens Team → Commissions (rates are set there for the whole team). */
  onOpenCommissions?: () => void;
}) {
  const { t } = useI18n();
  const commissions = onOpenCommissions;
  const staff = useQuery(adminStaffQuery);
  const permissions = permissionsFor(role, accessPreset);
  const memberId = permissions.editSchedules ? (search.member ?? null) : ownStaffId;

  if (permissions.editSchedules && !memberId) {
    // Linking an existing account lives in "New team member" (not a block under the list).
    return (
      <TeamList
        ownerEmail={role === "owner" && !ownStaffId ? actorEmail : undefined}
        canManageAccounts={permissions.manageAccounts}
        onOpenMember={(member) => onSearchChange({ member, tab: search.tab })}
      />
    );
  }
  if (staff.isPending) return <Skeleton className="h-96" />;
  if (
    staff.isError &&
    (!staff.data ||
      (staff.error instanceof ApiError &&
        (staff.error.status === 401 || staff.error.status === 403)))
  )
    return <ErrorState error={staff.error} onRetry={() => void staff.refetch()} />;
  const member = staff.data?.find((m) => m.id === memberId);
  if (!member)
    return <ErrorState error={new Error("not found")} onRetry={() => void staff.refetch()} />;

  return (
    <div className="space-y-5">
      <div>
        {permissions.editSchedules && (
          <Button
            variant="ghost"
            className="-ml-3"
            onClick={() => onSearchChange({ tab: search.tab })}
          >
            <ChevronLeftIcon width={18} height={18} />
            {t("staff.back")}
          </Button>
        )}
        <div className="flex items-center gap-3">
          <StaffPortrait member={member} size={64} />
          <div className="min-w-0">
            <h2 className="font-display text-2xl font-semibold wrap-anywhere">
              {member.displayName}
            </h2>
            <p className="flex flex-wrap items-center gap-2 text-muted">
              {member.jobTitle && <span>{member.jobTitle}</span>}
              <Badge tone={member.active ? "success" : "neutral"}>
                {t(member.active ? "staff.status.active" : "staff.status.inactive")}
              </Badge>
            </p>
          </div>
        </div>
      </div>
      {/* Tabs first: each tab is one task with (at most) one save. */}
      <Tabs
        label={t("staff.tab.label")}
        items={[
          { value: "hours", label: t("staff.tab.hours") },
          { value: "services", label: t("pos.services") },
          { value: "timeoff", label: t("staff.tab.timeoff") },
          { value: "dates", label: t("shifts.title") },
          ...(permissions.editSchedules
            ? [{ value: "profile", label: t("staffUx.tab.profile") }]
            : []),
          { value: "access", label: t("staffUx.tab.access") },
          ...(commissions ? [{ value: "commissions", label: t("accounting.commissions") }] : []),
        ]}
        value={search.tab}
        onValueChange={(tab) =>
          onSearchChange({
            ...(search.member ? { member: search.member } : {}),
            tab: isStaffTab(tab) ? tab : "hours",
          })
        }
      >
        <TabPanel value="profile">
          {permissions.editSchedules && (
            <div className="space-y-6">
              <StaffPortraitEditor key={`portrait-${member.id}`} member={member} />
              <StaffProfilePanel key={`profile-${member.id}`} member={member} />
            </div>
          )}
        </TabPanel>
        <TabPanel value="access">
          <div className="space-y-6">
            {permissions.manageAccounts && (
              <AccessPanel
                staffId={member.id}
                staffName={member.displayName}
                actorUserId={actorUserId}
              />
            )}
            <CapacityPanel
              key={member.id}
              staffId={member.id}
              editable={permissions.editSchedules}
            />
          </div>
        </TabPanel>
        {commissions && (
          <TabPanel value="commissions">
            <div className="space-y-3 rounded-lg border border-line p-4">
              <p>{t("staffUx.commissions.lead")}</p>
              <Button variant="secondary" onClick={commissions}>
                {t("staffUx.commissions.open")}
              </Button>
            </div>
          </TabPanel>
        )}
        <TabPanel value="services">
          <StaffServices
            staffId={member.id}
            serviceIds={member.serviceIds}
            canEdit={permissions.editCatalog}
          />
        </TabPanel>
        <TabPanel value="hours">
          <HoursEditor key={member.id} staffId={member.id} editable={permissions.editSchedules} />
        </TabPanel>
        <TabPanel value="dates">
          <DateShiftEditor
            key={`${member.id}:${search.week ?? "current"}`}
            staffId={member.id}
            editable={permissions.editSchedules}
            initialWeek={search.week}
          />
        </TabPanel>
        <TabPanel value="timeoff">
          <TimeOffPanel
            key={member.id}
            staffId={member.id}
            editable={
              permissions.editSchedules || (permissions.editCalendar && member.id === ownStaffId)
            }
          />
          <div className="mt-8">
            <ExternalCalendars key={member.id} staffId={member.id} />
          </div>
        </TabPanel>
      </Tabs>
    </div>
  );
}
