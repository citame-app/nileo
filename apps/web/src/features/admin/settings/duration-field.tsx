import { useId, useState } from "react";
import { inputClasses } from "~/components/ui/input";
import { NativeSelect } from "~/components/ui/native-select";
import { useI18n } from "~/i18n/react";
import { cn } from "~/lib/cn";

type Unit = "minutes" | "hours" | "days";
const FACTOR: Record<Unit, number> = { minutes: 1, hours: 60, days: 1440 };

function unitOf(minutes: string): Unit {
  const value = Number(minutes);
  if (minutes.trim() === "" || !Number.isFinite(value) || value === 0) return "hours";
  if (value % 1440 === 0) return "days";
  if (value % 60 === 0) return "hours";
  return "minutes";
}

/**
 * "Amount + unit" for a duration stored in minutes: people think "24 hours" or "2 days", not
 * "1440". An empty amount stays empty (for optional settings such as a reminder that is off).
 */
export function DurationField({
  label,
  minutes,
  onChange,
  hint,
  error,
}: {
  label: string;
  /** Whole minutes as text; "" when empty. */
  minutes: string;
  onChange: (minutes: string) => void;
  hint?: string;
  error?: string;
}) {
  const { t } = useI18n();
  const id = useId();
  const [unit, setUnit] = useState<Unit>(() => unitOf(minutes));
  const value = Number(minutes);
  const amount =
    minutes.trim() === "" || !Number.isFinite(value)
      ? minutes
      : value % FACTOR[unit] === 0
        ? String(value / FACTOR[unit])
        : String(Math.round((value / FACTOR[unit]) * 100) / 100);
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null]
    .filter(Boolean)
    .join(" ");
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-fg">
        {label}
      </label>
      <div className="flex gap-2">
        <input
          id={id}
          inputMode="numeric"
          value={amount}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy || undefined}
          onChange={(event) => {
            const text = event.target.value.trim();
            if (text === "") return onChange("");
            const parsed = Number(text.replace(",", "."));
            onChange(Number.isFinite(parsed) ? String(Math.round(parsed * FACTOR[unit])) : text);
          }}
          className={cn(inputClasses, "w-28 text-base", error ? "border-danger-fg" : "")}
        />
        <NativeSelect
          aria-label={t("settingsUx.unit")}
          value={unit}
          onChange={(event) => {
            const next = event.target.value as Unit;
            setUnit(next);
            // Keep the typed amount and change what it means ("24" hours → "24" days is rare;
            // switching unit usually follows typing the right number).
            if (minutes.trim() !== "" && Number.isFinite(value))
              onChange(String(Math.round((value / FACTOR[unit]) * FACTOR[next])));
          }}
        >
          {(["minutes", "hours", "days"] as const).map((option) => (
            <option key={option} value={option}>
              {t(`settingsUx.unit.${option}`)}
            </option>
          ))}
        </NativeSelect>
      </div>
      {hint && (
        <p id={`${id}-hint`} className="mt-1.5 text-sm text-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className="mt-1.5 text-sm font-medium text-danger-fg">
          {error}
        </p>
      )}
    </div>
  );
}
