import type { ClientContactDetails } from "@sob/contracts";
import { type SQL, sql } from "drizzle-orm";

/**
 * A visit booked without a client still needs a profile: appointments, receipts and sync all point
 * at one. That profile carries `contactDetails.anonymous` and stays out of the directory, client
 * reports and campaigns until someone writes down who came.
 */
export const identifiedClient = (contactDetails: SQL | { getSQL(): SQL }) =>
  sql`(${contactDetails} ->> 'anonymous') is null`;

/** Contact details after an edit: a name, phone or email identifies the person. */
export function detailsAfterEdit(
  current: ClientContactDetails,
  next: ClientContactDetails,
  identified: boolean,
): ClientContactDetails {
  const { anonymous: _, ...details } = next;
  const named = identified || Boolean(details.firstName || details.lastName);
  return current.anonymous && !named ? { ...details, anonymous: true } : details;
}
