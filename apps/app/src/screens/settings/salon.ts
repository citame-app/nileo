/** The salon's own settings, saved against the revision the owner reviewed (409 if stale). */
import type { ReviewedSalonChanges, ReviewedSalonSettings } from "@sob/contracts";
import { requireApi } from "../../data/api";
import { salon } from "../../data/workspace";

export function loadSalonSettings() {
  return requireApi().admin.settings.reviewed();
}

export async function saveSalonSettings(
  expectedRevision: string,
  changes: ReviewedSalonChanges,
): Promise<ReviewedSalonSettings> {
  const saved = await requireApi().admin.settings.saveReviewed(expectedRevision, changes);
  // The name and the time zone every screen shows.
  salon.refetch();
  return saved;
}
