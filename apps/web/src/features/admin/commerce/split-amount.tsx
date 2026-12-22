import { useI18n } from "~/i18n/react";
import { cn } from "~/lib/cn";

const PARTS = [1, 2, 3, 4] as const;

/** Charges the balance in equal parts: each one with its own method, or from another person. */
export function SplitAmount({
  payableCents,
  enteredCents,
  money,
  onChoose,
}: {
  payableCents: number;
  enteredCents: number | null;
  money: (cents: number) => string;
  onChoose: (cents: number) => void;
}) {
  const { t } = useI18n();
  // The first part takes the odd cent, so the last one is never the larger.
  const part = (count: number) => Math.ceil(payableCents / count);
  const rest = enteredCents === null ? 0 : payableCents - enteredCents;
  return (
    <div className="space-y-2">
      <fieldset className="flex flex-wrap items-center gap-2">
        <legend className="float-left mr-1 text-sm text-muted">{t("commerce.split")}</legend>
        {PARTS.filter((count) => count === 1 || part(count) < payableCents).map((count) => (
          <button
            key={count}
            type="button"
            aria-pressed={enteredCents === part(count)}
            aria-label={
              count === 1
                ? t("commerce.split.all")
                : t("commerce.split.part", { count, amount: money(part(count)) })
            }
            className={cn(
              "min-h-11 min-w-11 rounded-lg border border-line-strong px-3 text-sm font-medium hover:bg-sunken",
              "aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent-soft-fg",
            )}
            onClick={() => onChoose(part(count))}
          >
            {count === 1 ? t("commerce.split.all") : `1/${count}`}
          </button>
        ))}
      </fieldset>
      {enteredCents !== null && enteredCents > 0 && rest > 0 && (
        <p role="status" className="text-sm text-muted">
          {t("commerce.split.rest", { amount: money(rest) })}
        </p>
      )}
    </div>
  );
}
