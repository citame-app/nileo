import {
  type AdvanceInventoryNumbering,
  type ApiKeyInput,
  type Appearance,
  type AppointmentContextUpdate,
  type AppointmentListQuery,
  type ApprovalDecision,
  adminClientSchema,
  adminServiceSchema,
  adminStaffSchema,
  apiKeyListSchema,
  appBrandSchema,
  appearanceSchema,
  appointmentContextSchema,
  appointmentSchema,
  availabilityResponseSchema,
  type BodyMarkInput,
  type BooksyContextImport,
  booksyContextReviewSchema,
  type CalendarPreferences,
  type CalendarQuery,
  type CareProfileInput,
  type ClientControlsInput,
  type ClientFilter,
  type ClientImportInput,
  type ClientListQuery,
  type ClientMergeInput,
  type ClientMergePair,
  type ClientPhotoUpdate,
  type ClientPhotoUpload,
  type CreateAppointmentRequest,
  type CreateClientRequest,
  type CreateServiceRequest,
  type CreateStaffAccountRequest,
  type CreateTimeOffRequest,
  calendarAppointmentSchema,
  calendarPreferencesSchema,
  calendarResponseSchema,
  changeRoleResponseSchema,
  clientCareResponseSchema,
  clientControlsSchema,
  clientDetailResponseSchema,
  clientDuplicatesSchema,
  clientExportSchema,
  clientGroupsSchema,
  clientIdsResponseSchema,
  clientImportPreviewSchema,
  clientImportResultSchema,
  clientLifetimeSchema,
  clientMergePreviewSchema,
  clientMergeSchema,
  clientPhotoSchema,
  clientPhotosSchema,
  clientSegmentCountsSchema,
  createdApiKeySchema,
  desktopDevicesSchema,
  desktopSalonSettingsSchema,
  type EmailDeliveryInput,
  type EmailDeliverySettings,
  emailDeliverySettingsSchema,
  emailDeliveryTestReceiptSchema,
  type GroupBookingRequest,
  groupBookingResponseSchema,
  type InventoryNumberingSeries,
  type IplSessionInput,
  inventoryNumberingSnapshotSchema,
  inventoryNumberingStateSchema,
  listAdminServicesResponseSchema,
  listAdminStaffResponseSchema,
  listAppointmentsResponseSchema,
  listClientsResponseSchema,
  listServicesResponseSchema,
  listStaffResponseSchema,
  listTimeOffResponseSchema,
  meResponseSchema,
  ownerCalendarResponseSchema,
  notificationPreferencesSchema,
  oauthConnectionsSchema,
  optOutPreviewSchema,
  ownerSalonSettingsSchema,
  type PaymentGatewayCredentials,
  type PaymentGatewayUpdate,
  paymentGatewayCheckSchema,
  bookingAccessViewSchema,
  type BookingAccessUpdate,
  paymentGatewaySettingsSchema,
  type PeakPricePolicy,
  type ProfileMediaWrite,
  peakPricePolicySchema,
  peakPriceQuoteSchema,
  pendingApprovalsResponseSchema,
  profileCompletenessSchema,
  profileMediaSnapshotSchema,
  publicBusinessProfileSchema,
  type ReportOutcomesQuery,
  type ReportStaffWorkQuery,
  type ReportSummaryQuery,
  type ReportTrendQuery,
  type ReviewedBusinessProfileRequest,
  type ReviewedSalonChanges,
  type ReviewedStaffAccessInput,
  type ReviewedStaffRoleInput,
  type ReviewedUnlinkedRoleInput,
  reportClientRankingSchema,
  reportClientsAtRiskSchema,
  reportClientsSchema,
  reportDiscountsSchema,
  reportFiscalSchema,
  reportOutcomesPageSchema,
  reportReceivablesSchema,
  reportStaffWorkSchema,
  reportSummarySchema,
  reportStaffMethodsSchema,
  reportTipsSchema,
  reportTrendSchema,
  reviewedSalonSettingsSchema,
  reviewedStaffAccessSchema,
  type ServiceConfiguration,
  type SetServiceStaffRequest,
  type SetWorkingHoursRequest,
  type StaffPortraitInput,
  type StaffPortraitPublication,
  salonResponseSchema,
  staffAccountResponseSchema,
  staffPortraitResultSchema,
  syncPullResponseSchema,
  timeOffResponseSchema,
  type UpdateAppointmentRequest,
  type UpdateClientRequest,
  type UpdateNotificationPreferencesRequest,
  type UpdateProfileRequest,
  type UpdateSalonSettingsRequest,
  type UpdateServiceRequest,
  type UpdateStaffRequest,
  type UpdateTimeOffRequest,
  unlinkedAccountReviewSchema,
  type WhatsAppReviewedConnect,
  type WhatsAppReviewedDisconnect,
  type WhatsAppReviewedRules,
  whatsappDeliveriesSchema,
  whatsappDeskSchema,
  whatsappSettingsSchema,
  whatsappTemplateSchema,
  workingHoursResponseSchema,
} from "@sob/contracts";
import { z } from "zod";
import { accountingEndpoints } from "./accounting-endpoints";
import { bookingPolicyEndpoints } from "./booking-policy-endpoints";
import { calendarInboxEndpoints } from "./calendar-inbox-endpoints";
import { chainEndpoints } from "./chain-endpoints";
import type { ApiClient } from "./client";
import { combinationEndpoints } from "./combination-endpoints";
import { commerceEndpoints } from "./commerce-endpoints";
import { dateShiftEndpoints } from "./date-shift-endpoints";
import { deskEndpoints } from "./desk-endpoints";
import { externalCalendarEndpoints } from "./external-calendar-endpoints";
import { familyEndpoints } from "./family-endpoints";
import { fiscalEndpoints } from "./fiscal-endpoints";
import { giftCardEndpoints } from "./gift-card-endpoints";
import { homeVisitEndpoints } from "./home-visit-endpoints";
import { intakeEndpoints } from "./intake-endpoints";
import { inventoryEndpoints } from "./inventory-endpoints";
import { marketingEndpoints } from "./marketing-endpoints";
import { messageEndpoints } from "./message-endpoints";
import { passEndpoints } from "./pass-endpoints";
import { instagramEndpoints, portfolioEndpoints } from "./portfolio-endpoints";
import { pushEndpoints } from "./push-endpoints";
import { resourceEndpoints } from "./resource-endpoints";
import { reviewEndpoints } from "./review-endpoints";
import { rewardEndpoints } from "./reward-endpoints";
import { schedulingPolicyEndpoints } from "./scheduling-policy-endpoints";
import { seriesEndpoints } from "./series-endpoints";
import { timeClockEndpoints } from "./time-clock-endpoints";
import { visitEndpoints } from "./visit-endpoints";
import { waitlistEndpoints } from "./waitlist-endpoints";

/** Better Auth answers with extra fields we do not depend on. */
const authAck = z.looseObject({});
/**
 * Sign-in and sign-up answer `{ redirect: true, url }` when they were sent the signed query of
 * an authorization request: the server has already resumed the flow and says where to go next.
 */
const authContinuation = z.looseObject({
  url: z.string().optional(),
  /** Null when the address still has to be confirmed: the account exists but there is no session. */
  token: z.string().nullable().optional(),
});
/** Public fields of an OAuth client, as the consent screen needs them. */
const oauthClientSchema = z.looseObject({
  client_id: z.string(),
  client_name: z.string().optional(),
  client_uri: z.string().optional(),
  logo_uri: z.string().optional(),
  tos_uri: z.string().optional(),
  policy_uri: z.string().optional(),
});
const consentResultSchema = z.object({ url: z.string() });
export type OAuthClientInfo = z.infer<typeof oauthClientSchema>;
const deletedAck = z.object({ id: z.string(), deleted: z.literal(true) });

export interface AvailabilityParams {
  appointmentId?: string;
  combinationId?: string;
  team?: boolean;
  serviceIds: string[];
  staffId?: string;
  date: string;
  /** Slots for a home visit to this postcode. */
  postcode?: string;
}

/**
 * A booking. A client account books for itself and sends neither `clientId` nor `client`; staff
 * and owners name exactly one of them (the API refuses both or neither with 400).
 */
type CreateBooking = CreateAppointmentRequest;

const paymentGatewaysPath = "/admin/settings/payment-gateways";

/** Every call the web app makes, typed from the shared contracts and validated at runtime. */
export function createEndpoints(client: ApiClient) {
  return {
    dateShifts: dateShiftEndpoints(client),
    reviews: reviewEndpoints(client),
    portfolio: portfolioEndpoints(client),
    instagram: instagramEndpoints(client),
    externalCalendars: externalCalendarEndpoints(client),
    fiscal: fiscalEndpoints(client),
    homeVisits: homeVisitEndpoints(client),
    chain: chainEndpoints(client),
    family: familyEndpoints(client),
    messages: messageEndpoints(client),
    push: pushEndpoints(client),
    intake: intakeEndpoints(client),
    commerce: commerceEndpoints(client),
    bookingPolicy: bookingPolicyEndpoints(client),
    schedulingPolicy: schedulingPolicyEndpoints(client),
    combinations: combinationEndpoints(client),
    inventory: inventoryEndpoints(client),
    marketing: marketingEndpoints(client),
    accounting: accountingEndpoints(client),
    giftCards: giftCardEndpoints(client),
    passes: passEndpoints(client),
    rewards: rewardEndpoints(client),
    resources: resourceEndpoints(client),
    timeClock: timeClockEndpoints(client),
    desk: deskEndpoints(client),
    appointmentSeries: seriesEndpoints(client),
    visits: visitEndpoints(client),
    waitlist: waitlistEndpoints(client),
    calendarInbox: calendarInboxEndpoints(client),
    salon: () => client.get("/salon", salonResponseSchema),
    businessProfile: () => client.get("/salon/profile", publicBusinessProfileSchema),
    services: (fresh = false) =>
      client.get("/services", listServicesResponseSchema, {
        cache: fresh ? "no-store" : undefined,
      }),
    staff: (fresh = false, signal?: AbortSignal) =>
      client.get("/staff", listStaffResponseSchema, {
        cache: fresh ? "no-store" : undefined,
        signal,
      }),
    availability: (
      {
        serviceIds,
        staffId,
        date,
        appointmentId,
        combinationId,
        team,
        postcode,
      }: AvailabilityParams,
      signal?: AbortSignal,
    ) =>
      client.get(
        appointmentId
          ? `/appointments/${appointmentId}/availability`
          : team && combinationId
            ? "/appointments/combination-availability"
            : team
              ? "/appointments/team-availability"
              : "/availability",
        availabilityResponseSchema,
        {
          query: { serviceIds: serviceIds.join(","), staffId, date, combinationId, postcode },
          signal,
        },
      ),
    peakPrice: (
      serviceIds: string[],
      startsAt: string,
      signal?: AbortSignal,
      team = false,
      combinationId?: string,
      staffId?: string,
    ) =>
      client.get(
        team ? "/appointments/peak-price" : "/availability/peak-price",
        peakPriceQuoteSchema,
        {
          query: { serviceIds: serviceIds.join(","), startsAt, combinationId, staffId },
          signal,
          cache: "no-store",
        },
      ),
    me: (signal?: AbortSignal) => client.get("/me", meResponseSchema, { signal }),
    oauthConnections: {
      list: (signal?: AbortSignal) =>
        client.get("/me/connections", oauthConnectionsSchema, { signal }),
      revoke: (clientId: string) =>
        client.delete(`/me/connections/${encodeURIComponent(clientId)}`, z.null()),
    },
    desktopDevices: {
      list: (signal?: AbortSignal) =>
        client.get("/me/desktop-devices", desktopDevicesSchema, { signal }),
      revoke: (id: string) =>
        client.delete(`/me/desktop-devices/${encodeURIComponent(id)}`, z.null()),
    },
    saveAppearance: (choice: Appearance) => client.put("/me/appearance", choice, appearanceSchema),
    calendarPreferences: {
      get: (signal?: AbortSignal) =>
        client.get("/me/calendar-preferences", calendarPreferencesSchema, { signal }),
      save: (preferences: CalendarPreferences) =>
        client.put("/me/calendar-preferences", preferences, calendarPreferencesSchema),
    },
    updateProfile: (request: UpdateProfileRequest) =>
      client.patch("/me", request, meResponseSchema),
    notificationPreferences: {
      get: () => client.get("/me/notification-preferences", notificationPreferencesSchema),
      update: (request: UpdateNotificationPreferencesRequest) =>
        client.patch("/me/notification-preferences", request, notificationPreferencesSchema),
    },
    /** Public, login-free: the signed link in a reminder email. GET only describes. */
    optOut: {
      preview: (token: string) =>
        client.get("/notifications/opt-out", optOutPreviewSchema, { query: { token } }),
      confirm: (token: string) =>
        client.post("/notifications/opt-out", { token }, optOutPreviewSchema),
    },
    sync: {
      pull: (since: number, signal?: AbortSignal) =>
        client.get("/sync/pull", syncPullResponseSchema, {
          query: {
            since,
            limit: 200,
            reviewRequests: "1",
            portfolio: "1",
            intakeViews: "1",
            bookingPolicy: "1",
            peakPriceViews: "1",
            emailDelivery: "1",
            marketingViews: "1",
            promotionViews: "1",
            loyaltyViews: "1",
            whatsappDesk: "1",
            whatsappSettings: "1",
            resourceCatalogue: "1",
            combinationCatalogue: "1",
            messageViews: "1",
            care: "1",
          },
          signal,
          cache: "no-store",
        }),
    },
    appointments: {
      catalog: () => client.get("/appointments/catalog", listServicesResponseSchema),
      calendarEntry: (id: string, signal?: AbortSignal) =>
        client.get(`/appointments/${id}/calendar-entry`, calendarAppointmentSchema, {
          signal,
          query: { booksyBalanceReview: "1" },
        }),
      context: (id: string, signal?: AbortSignal) =>
        client.get(`/appointments/${id}/context`, appointmentContextSchema, { signal }),
      updateContext: (id: string, request: AppointmentContextUpdate) =>
        client.patch(`/appointments/${id}/context`, request, appointmentContextSchema),
      previewBooksyContext: (input: BooksyContextImport) =>
        client.post("/appointments/booksy-context/preview", input, booksyContextReviewSchema),
      importBooksyContext: (input: BooksyContextImport, reviewHash: string) =>
        client.post(
          "/appointments/booksy-context/import",
          { input, reviewHash },
          booksyContextReviewSchema,
        ),
      list: (query: Pick<AppointmentListQuery, "from" | "to" | "status" | "page" | "pageSize">) =>
        client.get("/appointments", listAppointmentsResponseSchema, {
          query: {
            from: query.from,
            to: query.to,
            status: query.status?.join(","),
            page: query.page,
            pageSize: query.pageSize,
          },
        }),
      create: (request: CreateBooking) => client.post("/appointments", request, appointmentSchema),
      update: (id: string, request: UpdateAppointmentRequest) =>
        client.patch(`/appointments/${id}`, request, appointmentSchema),
      cancel: (id: string, version: number) =>
        client.patch(`/appointments/${id}`, { version, status: "cancelled" }, appointmentSchema),
      reschedule: (id: string, version: number, startsAt: string, staffId?: string) =>
        client.patch(`/appointments/${id}`, { version, startsAt, staffId }, appointmentSchema),
      /** Several people booked together at the same time (staff only). */
      createGroup: (request: GroupBookingRequest) =>
        client.post("/appointments/group", request, groupBookingResponseSchema),
      group: (id: string, signal?: AbortSignal) =>
        client.get(`/appointments/group/${id}`, groupBookingResponseSchema, { signal }),
      /** Online bookings waiting for the salon's confirmation. */
      pendingApprovals: (signal?: AbortSignal) =>
        client.get("/appointments/pending-approvals", pendingApprovalsResponseSchema, {
          signal,
          cache: "no-store",
        }),
      decideApproval: (id: string, decision: ApprovalDecision) =>
        client.post(`/appointments/${id}/approval`, decision, appointmentSchema),
    },
    admin: {
      createMyCalendar: (displayName: string) =>
        client.post("/admin/accounts/my-calendar", { displayName }, ownerCalendarResponseSchema),
      lookupUnlinkedAccount: (email: string) =>
        client.post("/admin/accounts/lookup", { email }, unlinkedAccountReviewSchema),
      setUnlinkedAccountRole: (input: ReviewedUnlinkedRoleInput) =>
        client.put("/admin/accounts/role/reviewed", input, changeRoleResponseSchema),
      apiKeys: {
        list: (signal?: AbortSignal) => client.get("/admin/api-keys", apiKeyListSchema, { signal }),
        create: (input: ApiKeyInput) => client.post("/admin/api-keys", input, createdApiKeySchema),
        revoke: (id: string) => client.delete(`/admin/api-keys/${id}`, z.null()),
      },
      emailDelivery: {
        get: (signal?: AbortSignal) =>
          client.get("/admin/email-delivery?capabilities=1", emailDeliverySettingsSchema, {
            signal,
          }),
        save: (input: EmailDeliveryInput) =>
          client.put("/admin/email-delivery?capabilities=1", input, emailDeliverySettingsSchema),
        test: (revision: EmailDeliverySettings["revision"]) =>
          client.post(
            "/admin/email-delivery/test-reviewed",
            { revision },
            emailDeliveryTestReceiptSchema,
          ),
      },
      whatsapp: {
        get: (signal?: AbortSignal) =>
          client.get("/admin/whatsapp", whatsappSettingsSchema, { signal }),
        connect: (input: WhatsAppReviewedConnect) =>
          client.post("/admin/whatsapp/connect/reviewed", input, whatsappSettingsSchema),
        templates: () => client.get("/admin/whatsapp/templates", z.array(whatsappTemplateSchema)),
        deliveries: (signal?: AbortSignal) =>
          client.get("/admin/whatsapp/deliveries", whatsappDeliveriesSchema, { signal }),
        /** Owner's read-only view: the connected number, its automations and the latest sends. */
        desk: (signal?: AbortSignal) =>
          client.get("/admin/whatsapp/desk", whatsappDeskSchema, { signal }),
        save: (input: WhatsAppReviewedRules) =>
          client.patch("/admin/whatsapp/rules/reviewed", input, whatsappSettingsSchema),
        disconnect: (input: WhatsAppReviewedDisconnect) =>
          client.post("/admin/whatsapp/disconnect/reviewed", input, whatsappSettingsSchema),
      },
      calendar: (
        query: Omit<CalendarQuery, "staffIds"> & { staffIds?: string[] },
        signal?: AbortSignal,
      ) =>
        client.get("/appointments/calendar", calendarResponseSchema, {
          signal,
          query: {
            from: query.from,
            to: query.to,
            staffIds: query.staffIds?.join(","),
            booksyPaymentReview: "1",
            booksyBalanceReview: "1",
            resourceOccupancy: query.resourceOccupancy,
          },
        }),
      clients: {
        groups: () => client.get("/admin/clients/groups", clientGroupsSchema),
        segments: (lapsedDays?: number, signal?: AbortSignal) =>
          client.get("/admin/clients/segments", clientSegmentCountsSchema, {
            query: lapsedDays ? { lapsedDays: String(lapsedDays) } : {},
            signal,
          }),
        ids: (filter: ClientFilter) =>
          client.get("/admin/clients/ids", clientIdsResponseSchema, { query: { ...filter } }),
        lifetime: (id: string) => client.get(`/admin/clients/${id}/lifetime`, clientLifetimeSchema),
        create: (input: CreateClientRequest) =>
          client.post("/admin/clients", input, adminClientSchema),
        duplicates: (id: string) =>
          client.get(`/admin/clients/${id}/duplicates`, clientDuplicatesSchema),
        previewMerge: (input: ClientMergePair) =>
          client.post("/admin/clients/merge/preview", input, clientMergePreviewSchema),
        merge: (input: ClientMergeInput) =>
          client.post("/admin/clients/merge", input, clientMergeSchema),
        care: (id: string) => client.get(`/admin/clients/${id}/care`, clientCareResponseSchema),
        saveCareProfile: (id: string, input: CareProfileInput) =>
          client.put(`/admin/clients/${id}/care/profile`, input, clientCareResponseSchema),
        saveBodyMark: (id: string, markId: string, input: BodyMarkInput) =>
          client.put(`/admin/clients/${id}/care/marks/${markId}`, input, clientCareResponseSchema),
        removeBodyMark: (id: string, markId: string, updatedAt: string) =>
          client.delete(`/admin/clients/${id}/care/marks/${markId}`, clientCareResponseSchema, {
            query: { updatedAt },
          }),
        saveIplSession: (id: string, sessionId: string, input: IplSessionInput) =>
          client.put(`/admin/clients/${id}/care/ipl/${sessionId}`, input, clientCareResponseSchema),
        removeIplSession: (id: string, sessionId: string, updatedAt: string) =>
          client.delete(`/admin/clients/${id}/care/ipl/${sessionId}`, clientCareResponseSchema, {
            query: { updatedAt },
          }),
        photos: (id: string) => client.get(`/admin/clients/${id}/photos`, clientPhotosSchema),
        uploadPhoto: (id: string, input: ClientPhotoUpload) =>
          client.post(`/admin/clients/${id}/photos`, input, clientPhotoSchema),
        updatePhoto: (id: string, photoId: string, input: ClientPhotoUpdate) =>
          client.patch(`/admin/clients/${id}/photos/${photoId}`, input, clientPhotoSchema),
        removePhoto: (id: string, photoId: string, version: number) =>
          client.delete(`/admin/clients/${id}/photos/${photoId}`, deletedAck, {
            query: { version },
          }),
        previewImport: (csv: string) =>
          client.post("/admin/clients/import/preview", { csv }, clientImportPreviewSchema),
        import: (input: ClientImportInput) =>
          client.post("/admin/clients/import", input, clientImportResultSchema),
        export: (search?: string) =>
          client.get("/admin/clients/export", clientExportSchema, { query: { search } }),
        controls: (id: string) => client.get(`/admin/clients/${id}/controls`, clientControlsSchema),
        updateControls: (id: string, input: ClientControlsInput) =>
          client.patch(`/admin/clients/${id}/controls`, input, clientControlsSchema),
        list: (query: Partial<ClientListQuery>, signal?: AbortSignal) =>
          client.get("/admin/clients", listClientsResponseSchema, { query: { ...query }, signal }),
        get: (id: string) => client.get(`/admin/clients/${id}`, clientDetailResponseSchema),
        update: (id: string, request: UpdateClientRequest) =>
          client.patch(`/admin/clients/${id}`, request, adminClientSchema),
        remove: (id: string) => client.delete(`/admin/clients/${id}`, deletedAck),
      },
      peakPrices: {
        get: () => client.get("/admin/peak-prices", peakPricePolicySchema, { cache: "no-store" }),
        save: (policy: PeakPricePolicy) =>
          client.put("/admin/peak-prices", policy, peakPricePolicySchema),
      },
      services: {
        configure: (id: string, request: ServiceConfiguration) =>
          client.put(`/admin/services/${id}/configuration`, request, adminServiceSchema),
        list: (signal?: AbortSignal) =>
          client.get("/admin/services", listAdminServicesResponseSchema, { signal }),
        create: (request: CreateServiceRequest) =>
          client.post("/admin/services", request, adminServiceSchema),
        update: (id: string, request: UpdateServiceRequest) =>
          client.patch(`/admin/services/${id}`, request, adminServiceSchema),
        deactivate: (id: string) => client.delete(`/admin/services/${id}`, adminServiceSchema),
        setStaff: (id: string, request: SetServiceStaffRequest) =>
          client.put(`/admin/services/${id}/staff`, request, adminServiceSchema),
      },
      staff: {
        savePortrait: (id: string, request: StaffPortraitInput) =>
          client.put(`/admin/staff/${id}/portrait`, request, staffPortraitResultSchema),
        publishPortrait: (id: string, request: StaffPortraitPublication) =>
          client.put(`/admin/staff/${id}/portrait/publication`, request, staffPortraitResultSchema),
        access: (id: string, signal?: AbortSignal) =>
          client.get(`/admin/staff/${id}/access/reviewed`, reviewedStaffAccessSchema, { signal }),
        setAccess: (id: string, body: ReviewedStaffAccessInput) =>
          client.put(`/admin/staff/${id}/access/reviewed`, body, reviewedStaffAccessSchema),
        setRole: (id: string, body: ReviewedStaffRoleInput) =>
          client.put(`/admin/staff/${id}/account-role/reviewed`, body, reviewedStaffAccessSchema),
        list: (signal?: AbortSignal) =>
          client.get("/admin/staff", listAdminStaffResponseSchema, { signal }),
        create: (request: CreateStaffAccountRequest) =>
          client.post("/admin/staff-accounts", request, staffAccountResponseSchema),
        update: (id: string, request: UpdateStaffRequest) =>
          client.patch(`/admin/staff/${id}`, request, adminStaffSchema),
        workingHours: (id: string) =>
          client.get(`/admin/staff/${id}/working-hours`, workingHoursResponseSchema),
        setWorkingHours: (id: string, request: SetWorkingHoursRequest) =>
          client.put(`/admin/staff/${id}/working-hours`, request, workingHoursResponseSchema),
        timeOff: (id: string, query: { from?: string; to?: string } = {}) =>
          client.get(`/admin/staff/${id}/time-off`, listTimeOffResponseSchema, { query }),
        createTimeOff: (id: string, request: CreateTimeOffRequest) =>
          client.post(`/admin/staff/${id}/time-off`, request, timeOffResponseSchema),
        updateTimeOff: (id: string, entryId: string, request: UpdateTimeOffRequest) =>
          client.patch(`/admin/staff/${id}/time-off/${entryId}`, request, timeOffResponseSchema),
        deleteTimeOff: (id: string, entryId: string) =>
          client.delete(`/admin/staff/${id}/time-off/${entryId}`, timeOffResponseSchema),
      },
      reports: (query: ReportSummaryQuery, signal?: AbortSignal) =>
        client.get("/admin/reports/summary", reportSummarySchema, { query, signal }),
      staffWorkReport: (query: ReportStaffWorkQuery, signal?: AbortSignal) =>
        client.get("/admin/reports/staff-work", reportStaffWorkSchema, { query, signal }),
      clientReport: (query: { from: string; to: string; staffId?: string }) =>
        client.get("/admin/reports/clients", reportClientsSchema, { query }),
      clientRanking: (query: {
        from: string;
        to: string;
        staffId?: string;
        sort: "spend" | "visits";
        page: number;
      }) => client.get("/admin/reports/client-ranking", reportClientRankingSchema, { query }),
      reportOutcomes: (query: ReportOutcomesQuery) =>
        client.get("/admin/reports/outcomes", reportOutcomesPageSchema, { query }),
      reportTrend: (query: ReportTrendQuery, signal?: AbortSignal) =>
        client.get("/admin/reports/trend", reportTrendSchema, { query, signal }),
      fiscalReport: (query: { from: string; to: string }) =>
        client.get("/admin/reports/fiscal", reportFiscalSchema, { query }),
      staffMethodsReport: (query: { from: string; to: string; staffId?: string }) =>
        client.get("/admin/reports/staff-methods", reportStaffMethodsSchema, { query }),
      tipsReport: (query: { from: string; to: string; staffId?: string }) =>
        client.get("/admin/reports/tips", reportTipsSchema, { query }),
      discountsReport: (query: { from: string; to: string; staffId?: string }) =>
        client.get("/admin/reports/discounts", reportDiscountsSchema, { query }),
      receivablesReport: (query: { from: string; to: string; staffId?: string }) =>
        client.get("/admin/reports/receivables", reportReceivablesSchema, { query }),
      clientsAtRisk: () => client.get("/admin/reports/clients-at-risk", reportClientsAtRiskSchema),
      bookingAccess: {
        get: (signal?: AbortSignal) =>
          client.get("/admin/settings/booking-access", bookingAccessViewSchema, { signal }),
        save: (input: BookingAccessUpdate) =>
          client.put("/admin/settings/booking-access", input, bookingAccessViewSchema),
      },
      paymentGateways: {
        get: (signal?: AbortSignal) =>
          client.get(paymentGatewaysPath, paymentGatewaySettingsSchema, { signal }),
        check: (credentials: PaymentGatewayCredentials) =>
          client.post(`${paymentGatewaysPath}/check`, credentials, paymentGatewayCheckSchema),
        save: (input: PaymentGatewayUpdate) =>
          client.put(paymentGatewaysPath, input, paymentGatewaySettingsSchema),
      },
      settings: {
        get: () => client.get("/admin/settings", ownerSalonSettingsSchema),
        reviewed: () => client.get("/admin/settings/desktop", desktopSalonSettingsSchema),
        /** Saves against the revision the owner reviewed; 409 when someone saved meanwhile. */
        saveReviewed: (expectedRevision: string, changes: ReviewedSalonChanges) =>
          client.put(
            "/admin/settings/desktop",
            { expectedRevision, changes },
            reviewedSalonSettingsSchema,
          ),
        saveProfile: (request: ReviewedBusinessProfileRequest) =>
          client.put("/admin/settings/profile", request, desktopSalonSettingsSchema),
        inventoryNumbering: () =>
          client.get("/admin/settings/inventory-numbering", inventoryNumberingSnapshotSchema),
        advanceInventoryNumbering: (
          series: InventoryNumberingSeries,
          request: AdvanceInventoryNumbering,
        ) =>
          client.put(
            `/admin/settings/inventory-numbering/${series}`,
            request,
            inventoryNumberingStateSchema,
          ),
        brand: (signal?: AbortSignal) =>
          client.get("/admin/settings/brand", appBrandSchema, { signal }),
        profileImages: () =>
          client.get("/admin/settings/profile/images", profileMediaSnapshotSchema),
        profileCompleteness: () =>
          client.get("/admin/settings/profile/completeness", profileCompletenessSchema, {
            cache: "no-store",
          }),
        saveProfileImage: (request: ProfileMediaWrite) =>
          client.put("/admin/settings/profile/images", request, profileMediaSnapshotSchema),
        update: (request: UpdateSalonSettingsRequest) =>
          client.patch("/admin/settings", request, ownerSalonSettingsSchema),
      },
    },
    auth: {
      signIn: (credentials: { email: string; password: string }, oauthQuery?: string) =>
        client.post(
          "/api/auth/sign-in/email",
          oauthQuery ? { ...credentials, oauth_query: oauthQuery } : credentials,
          authContinuation,
        ),
      /**
       * Creates the account. With email verification on, Better Auth answers without a session
       * token: `verificationRequired` tells the caller to show "check your inbox" instead of
       * pretending the visitor is signed in. `callbackURL` is where the emailed link lands.
       */
      signUp: async (
        details: { email: string; password: string; name: string },
        oauthQuery?: string,
        callbackURL?: string,
      ) => {
        const body = {
          ...details,
          ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
          ...(callbackURL ? { callbackURL } : {}),
        };
        const result = await client.post("/api/auth/sign-up/email", body, authContinuation);
        return { ...result, verificationRequired: result.token === null };
      },
      requestPasswordReset: (email: string) =>
        client.post(
          "/api/auth/request-password-reset",
          { email, redirectTo: "/reset-password" },
          authAck,
        ),
      resetPassword: (token: string, newPassword: string) =>
        client.post("/api/auth/reset-password", { token, newPassword }, authAck),
      /**
       * Emails a one-time 6-digit sign-in code (client accounts only). The answer is the same
       * whether or not the address has an account, so it cannot be used to probe for accounts.
       */
      requestSignInCode: (email: string) =>
        client.post(
          "/api/auth/email-otp/send-verification-otp",
          { email, type: "sign-in" },
          authAck,
        ),
      /**
       * Signs in with the emailed code. A first-time address gets a client account (already
       * verified: the code proves the mailbox) named `name`.
       */
      signInWithCode: (details: { email: string; otp: string; name?: string }) =>
        client.post(
          "/api/auth/sign-in/email-otp",
          details.name ? details : { email: details.email, otp: details.otp },
          authContinuation,
        ),
      resendVerification: (email: string, callbackURL: string) =>
        client.post("/api/auth/send-verification-email", { email, callbackURL }, authAck),
      signOut: () => client.post("/api/auth/sign-out", {}, authAck),
    },
    oauth: {
      client: (clientId: string) =>
        client.get("/api/auth/oauth2/public-client", oauthClientSchema, {
          query: { client_id: clientId },
        }),
      /** Approves (with the scopes the user left on) or denies an authorization request. */
      consent: (decision: { accept: boolean; scopes: string[]; query: string }) =>
        client.post(
          "/api/auth/oauth2/consent",
          decision.accept
            ? { accept: true, scope: decision.scopes.join(" "), oauth_query: decision.query }
            : { accept: false, oauth_query: decision.query },
          consentResultSchema,
        ),
    },
  };
}

export type Endpoints = ReturnType<typeof createEndpoints>;
