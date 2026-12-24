/** Pure pieces of the reviews screen: the star distribution, paging by sort, the shared text. */
import type { ReviewSort, ReviewSummary } from "@sob/contracts";

/** Five rows, 5 stars first, with each one's share of the total (0–1). */
export function distributionRows(summary: ReviewSummary) {
  const total = summary.distribution.reduce((sum, row) => sum + row.count, 0);
  return [5, 4, 3, 2, 1].map((rating) => {
    const count = summary.distribution.find((row) => row.rating === rating)?.count ?? 0;
    return { rating, count, share: total > 0 ? count / total : 0 };
  });
}

/** Where the next page starts: recent pages by `before`, rating sorts by position. */
export function nextPage(
  sort: ReviewSort,
  page: { nextBefore: string | null; nextOffset: number | null },
): { before: string } | { offset: number } | null {
  if (sort === "recent") return page.nextBefore ? { before: page.nextBefore } : null;
  return page.nextOffset !== null ? { offset: page.nextOffset } : null;
}

/** The average as the header shows it: one decimal, in the reader's locale. */
export function formatAverage(average: number | null, locale: string): string {
  if (average === null) return "–";
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(average);
}

/** A published review as text to paste in a post or a message: stars, words, who and where. */
export function reviewShareText(review: {
  publicName: string;
  rating: number;
  body: string;
  services: readonly { name: string }[];
  salonName?: string | null;
}): string {
  const stars = "★".repeat(review.rating) + "☆".repeat(5 - review.rating);
  const services = review.services.map((service) => service.name).join(", ");
  const signature = [review.publicName, services].filter(Boolean).join(" · ");
  return [
    stars,
    `“${review.body.trim()}”`,
    `— ${signature}`,
    review.salonName?.trim() ? review.salonName.trim() : "",
  ]
    .filter(Boolean)
    .join("\n");
}
