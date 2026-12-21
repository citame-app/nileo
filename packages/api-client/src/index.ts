/**
 * The typed client for the Nileo API, shared by the web (`apps/web`) and the app (`apps/app`).
 * Runtime-neutral: it only needs `fetch`, `Headers`, `URLSearchParams` and `AbortSignal`.
 */

export * from "./accounting-endpoints";
export * from "./booking-policy-endpoints";
export * from "./calendar-inbox-endpoints";
export * from "./chain-endpoints";
export * from "./client";
export * from "./combination-endpoints";
export * from "./commerce-endpoints";
export * from "./date-shift-endpoints";
export * from "./desk-endpoints";
export * from "./endpoints";
export * from "./external-calendar-endpoints";
export * from "./family-endpoints";
export * from "./fiscal-endpoints";
export * from "./gift-card-endpoints";
export * from "./home-visit-endpoints";
export * from "./intake-endpoints";
export * from "./inventory-endpoints";
export * from "./marketing-endpoints";
export * from "./message-endpoints";
export * from "./pass-endpoints";
export * from "./portfolio-endpoints";
export * from "./push-endpoints";
export * from "./resource-endpoints";
export * from "./review-endpoints";
export * from "./reward-endpoints";
export * from "./scheduling-policy-endpoints";
export * from "./series-endpoints";
export * from "./time-clock-endpoints";
export * from "./visit-endpoints";
export * from "./waitlist-endpoints";
