import {
  COUNTER_KIND_METHOD,
  type CounterPaymentMethod,
  type PaymentCapabilities,
  type PaymentMethod,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { useOnline } from "~/components/ui/states";
import type { Translator } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { cn } from "~/lib/cn";
import { cashDrawersKey } from "./cash-drawers";
import { MethodIcon } from "./method-icon";
import { inputCents } from "./money";
import { paymentMethodName } from "./payment-method";

export interface TenderOption {
  value: string;
  label: string;
  method: PaymentMethod | "prepaid";
  counterMethodId?: string;
  /** The method is connected: choosing it sends the amount to the device. */
  terminal?: boolean;
}

/** What an older server offers: cash and card, without identifiers. */
const BUILTIN: Pick<CounterPaymentMethod, "id" | "builtin" | "name" | "kind" | "enabled">[] = [
  { id: "cash", builtin: "cash", name: null, kind: "cash", enabled: true },
  { id: "external_card", builtin: "external_card", name: null, kind: "card", enabled: true },
];

/** Counter methods configured in Settings, ready to choose. */
export function counterTenders(
  t: Translator,
  capabilities: PaymentCapabilities | undefined,
): TenderOption[] {
  const configured = capabilities?.counterMethods;
  return (configured ?? BUILTIN)
    .filter((item) => item.enabled)
    .map((item) => ({
      value: `counter:${item.id}`,
      label: item.name ?? paymentMethodName(t, item.builtin ?? "external_other"),
      method: COUNTER_KIND_METHOD[item.kind],
      counterMethodId: configured ? item.id : undefined,
      terminal: "terminal" in item && item.terminal === true,
    }));
}

/** Cash needs an open drawer; only a positive "none open" counts as closed. */
export function useCashDrawers(enabled: boolean) {
  const drawers = useQuery({
    queryKey: cashDrawersKey,
    queryFn: () => api().commerce.cashDrawers(),
    enabled,
    retry: false,
  });
  return {
    canManage: drawers.isSuccess,
    closed: drawers.isSuccess && drawers.data.sessions.length === 0,
    refetch: () => void drawers.refetch(),
  };
}

export function MethodTiles({
  name,
  options,
  selected,
  isDisabled,
  onSelect,
  children,
}: {
  name: string;
  options: TenderOption[];
  selected: string;
  isDisabled: (option: TenderOption) => boolean;
  onSelect: (value: string) => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <fieldset className="space-y-2">
      <legend className="mb-2 text-sm font-medium">{t("commerce.method")}</legend>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {options.map((option) => {
          const disabled = isDisabled(option);
          return (
            <label
              key={option.value}
              className={cn(
                "group relative flex min-h-20 cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-line-strong bg-surface px-3 py-3 text-center text-sm font-semibold",
                "has-[:checked]:border-accent has-[:checked]:bg-accent-soft has-[:checked]:text-accent-soft-fg",
                "has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-ring",
                disabled && "cursor-not-allowed border-dashed bg-sunken text-muted",
              )}
            >
              <input
                type="radio"
                name={name}
                value={option.value}
                className="sr-only"
                checked={selected === option.value}
                disabled={disabled}
                onChange={() => onSelect(option.value)}
              />
              <MethodIcon
                method={option.method}
                label={option.label}
                terminal={option.terminal === true}
              />
              {option.label}
            </label>
          );
        })}
      </div>
      {children}
    </fieldset>
  );
}

/** Cash is refused while every drawer is closed: explain it and open one without leaving. */
export function OpenDrawerPrompt({
  canOpen,
  onOpened,
}: {
  canOpen: boolean;
  onOpened: () => void;
}) {
  const { t } = useI18n();
  const queries = useQueryClient();
  const online = useOnline();
  const [opening, setOpening] = useState("0");
  const [openingId, setOpeningId] = useState(() => crypto.randomUUID());
  const open = useMutation({
    mutationFn: () => {
      const cents = inputCents(opening);
      if (cents === null) throw new Error("Invalid opening float");
      return api().commerce.openCash(cents, openingId);
    },
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: cashDrawersKey });
      onOpened();
    },
  });
  return (
    <div
      role="status"
      className="space-y-3 rounded-lg border border-warning-fg/40 bg-warning-soft p-3 text-sm"
    >
      <p className="font-medium text-warning-fg">{t("commerce.cashClosedHint")}</p>
      {canOpen && (
        <div className="flex flex-wrap items-end gap-3">
          <TextField
            label={t("commerce.opening")}
            inputMode="decimal"
            value={opening}
            onChange={(event) => {
              setOpening(event.target.value);
              setOpeningId(crypto.randomUUID());
              open.reset();
            }}
          />
          <Button
            variant="secondary"
            loading={open.isPending}
            disabled={!online}
            onClick={() => open.mutate()}
          >
            {t("commerce.openRegister")}
          </Button>
        </div>
      )}
      {open.isError && <p className="text-danger-fg">{t("commerce.registerError")}</p>}
    </div>
  );
}
