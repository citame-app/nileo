import { type ReactNode, useId, useState } from "react";
import { ChevronDownIcon } from "~/components/ui/icons";
import { useI18n } from "~/i18n/react";

/**
 * The building blocks every report shares, so the page reads the same everywhere: the figure
 * first, the explanation only on request, and long tables folded until someone opens them.
 */

/** "How is this calculated?": the method behind a figure, hidden until asked for. */
export function InfoHint({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="text-sm">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex min-h-11 items-center gap-1.5 text-muted underline-offset-4 hover:text-fg hover:underline focus-visible:outline-3 focus-visible:outline-ring pointer-fine:min-h-7"
      >
        <span
          aria-hidden="true"
          className="grid size-4 place-items-center rounded-full border border-current text-[10px] font-semibold leading-none"
        >
          i
        </span>
        {t("reports.ui.howCalculated")}
      </button>
      <p id={id} hidden={!open} className="mt-1 max-w-prose text-muted">
        {children}
      </p>
    </div>
  );
}

/**
 * One report as a card: its name and headline figure always in sight, the detail folded below.
 * A report with nothing in the period is a single quiet line instead of an empty table.
 */
export function ReportSection({
  id,
  title,
  headline,
  info,
  empty = false,
  defaultOpen = false,
  actions,
  headingLevel: Heading = "h3",
  lazy = false,
  onOpenChange,
  children,
}: {
  id?: string;
  title: string;
  /** The one number worth seeing without opening the report. */
  headline?: ReactNode;
  /** How the figures are worked out; shown only on request. */
  info?: ReactNode;
  empty?: boolean;
  defaultOpen?: boolean;
  /** Export buttons and other tools, inside the open report. */
  actions?: ReactNode;
  headingLevel?: "h2" | "h3" | "h4";
  /** Mount the detail only once opened (reports that load their own data). */
  lazy?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const headingId = useId();
  const [open, setOpen] = useState(defaultOpen);
  if (empty) {
    return (
      <section
        id={id}
        aria-labelledby={headingId}
        className="flex min-h-14 flex-wrap items-center justify-between gap-x-3 rounded-xl border border-line bg-surface px-4 py-2"
      >
        <Heading id={headingId} className="font-medium text-muted">
          {title}
        </Heading>
        <span className="text-sm text-muted">{t("reports.ui.noData")}</span>
      </section>
    );
  }
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      className="min-w-0 rounded-xl border border-line bg-surface"
    >
      <details
        open={open}
        onToggle={(event) => {
          const next = event.currentTarget.open;
          setOpen(next);
          onOpenChange?.(next);
        }}
        className="group/report"
      >
        <summary className="flex min-h-14 cursor-pointer list-none items-center gap-3 px-4 py-2 [&::-webkit-details-marker]:hidden">
          <ChevronDownIcon
            aria-hidden="true"
            width={18}
            height={18}
            className="shrink-0 -rotate-90 text-muted transition-transform group-open/report:rotate-0"
          />
          <Heading id={headingId} className="min-w-0 flex-1 font-semibold">
            {title}
          </Heading>
          {headline !== undefined && (
            <span className="shrink-0 font-display text-lg font-semibold tabular-nums">
              {headline}
            </span>
          )}
        </summary>
        <div className="min-w-0 space-y-3 border-t border-line px-4 pt-3 pb-4">
          {(info || actions) && (
            <div className="flex flex-wrap items-start justify-between gap-2">
              {info ? <InfoHint>{info}</InfoHint> : <span />}
              {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
            </div>
          )}
          {(!lazy || open) && children}
        </div>
      </details>
    </section>
  );
}

export interface RankRow {
  key: string;
  name: string;
  /** The figure the list is ranked by, already formatted. */
  value: string;
  /** Its raw size, for the bar. */
  amount: number;
  /** A second, smaller figure (count, rate…). */
  detail?: string;
}

/** A ranked list with a bar per row: who or what leads, readable at a glance on any screen. */
export function RankList({
  label,
  rows,
  empty,
}: {
  label: string;
  rows: RankRow[];
  empty: string;
}) {
  if (!rows.length) return <p className="py-6 text-center text-sm text-muted">{empty}</p>;
  const max = Math.max(...rows.map((row) => row.amount), 1);
  return (
    <ul aria-label={label} className="space-y-3">
      {rows.map((row) => (
        <li key={row.key} className="space-y-1">
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{row.name}</span>
            <span className="shrink-0 font-semibold tabular-nums">{row.value}</span>
          </div>
          <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-sunken">
            <div
              className="h-full rounded-full bg-accent"
              style={{ width: `${Math.max(2, (Math.max(row.amount, 0) / max) * 100)}%` }}
            />
          </div>
          {row.detail && <p className="text-xs tabular-nums text-muted">{row.detail}</p>}
        </li>
      ))}
    </ul>
  );
}

/** A plain card for a panel that is always open (charts, rankings). */
export function ReportPanel({
  title,
  info,
  actions,
  children,
  id,
}: {
  title: string;
  info?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  id?: string;
}) {
  const headingId = useId();
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      className="min-w-0 rounded-xl border border-line bg-surface p-4 sm:p-5"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 id={headingId} className="font-display text-lg font-semibold">
          {title}
        </h2>
        {actions}
      </div>
      {info && (
        <div className="-mt-3 mb-3">
          <InfoHint>{info}</InfoHint>
        </div>
      )}
      {children}
    </section>
  );
}
