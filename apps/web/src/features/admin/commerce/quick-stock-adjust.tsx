import {
  type Product,
  type StockMovementInput,
  type StockMovementReasonCode,
  stockMovementInputSchema,
  stockMovementReasonCodeSchema,
} from "@sob/contracts";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { SelectField } from "~/components/ui/select-field";
import { useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

/** Signed whole number typed in the adjustment field: `+3`, `3`, `-2` or `−2`. */
export function parseAdjustment(value: string): number | null {
  const match = /^([+\-−]?)(\d{1,9})$/.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[2]) * (match[1] === "-" || match[1] === "−" ? -1 : 1);
  return amount === 0 ? null : amount;
}
const signed = (value: number) => (value > 0 ? `+${value}` : String(value));

/** The quick ± from a product row: a typed reason, an optional note, and no page change. */
export function QuickStockAdjust({
  product,
  userId,
  onSaved,
}: {
  product: Product;
  userId?: string;
  onSaved: (product: Product) => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const online = useOnline();
  const [open, setOpen] = useState(false);
  const [adjustment, setAdjustment] = useState("");
  const [chosenReason, setChosenReason] = useState<StockMovementReasonCode | "">("");
  const [note, setNote] = useState("");
  const [invalid, setInvalid] = useState(false);
  // One key per opened popover: a repeated confirm replays the same movement.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const amount = parseAdjustment(adjustment);
  const reason: StockMovementReasonCode =
    chosenReason || ((amount ?? 0) < 0 ? "internal_use" : "receipt");
  const reset = () => {
    setAdjustment("");
    setChosenReason("");
    setNote("");
    setInvalid(false);
    setIdempotencyKey(crypto.randomUUID());
    save.reset();
  };
  const save = useMutation({
    mutationFn: async (quantity: number) => {
      // The list has no generation; read the current product so the movement is fenced.
      const current = await api().inventory.get(product.id);
      const command: StockMovementInput = stockMovementInputSchema.parse({
        kind: quantity > 0 ? "receive" : "consume",
        quantity: Math.abs(quantity),
        reason: note.trim(),
        reasonCode: reason,
        version: current.version,
        generation: current.inventoryGeneration,
        actorUserId: userId,
        idempotencyKey,
      });
      return api().inventory.move(product.id, command);
    },
    onSuccess: (result) => {
      toast.success(t("inventory.quick.saved"));
      setOpen(false);
      reset();
      onSaved(result);
    },
  });
  const step = (delta: number) => {
    const next = (amount ?? 0) + delta;
    setAdjustment(next === 0 ? "" : signed(next));
    setInvalid(false);
    save.reset();
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (save.isPending) return;
        setOpen(next);
        if (!next) reset();
      }}
    >
      <PopoverTrigger
        aria-label={t("inventory.quick.open", { name: product.name })}
        disabled={!online}
        className="inline-flex size-11 items-center justify-center rounded-md border border-line font-semibold hover:bg-sunken disabled:opacity-50"
      >
        ±
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-4">
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (save.isPending) return;
            if (amount === null) {
              setInvalid(true);
              return;
            }
            save.mutate(amount);
          }}
        >
          <p className="font-semibold">{t("inventory.quick.title")}</p>
          <p className="text-sm text-muted">
            {product.name} · {t("inventory.onHand", { count: product.stockOnHand })}
          </p>
          <div className="flex items-end gap-2">
            <Button
              type="button"
              variant="secondary"
              aria-label={t("inventory.quick.decrease")}
              disabled={save.isPending}
              onClick={() => step(-1)}
            >
              −
            </Button>
            <TextField
              className="flex-1"
              label={t("inventory.quick.adjustment")}
              value={adjustment}
              inputMode="numeric"
              autoComplete="off"
              disabled={save.isPending}
              error={invalid ? t("inventory.quick.invalid") : undefined}
              onChange={(event) => {
                setAdjustment(event.target.value);
                setInvalid(false);
                save.reset();
              }}
            />
            <Button
              type="button"
              variant="secondary"
              aria-label={t("inventory.quick.increase")}
              disabled={save.isPending}
              onClick={() => step(1)}
            >
              +
            </Button>
          </div>
          <SelectField
            label={t("inventory.reason")}
            value={reason}
            disabled={save.isPending}
            options={stockMovementReasonCodeSchema.options.map((value) => ({
              value,
              label: t(`inventory.reasonCode.${value}`),
            }))}
            onChange={(value) => setChosenReason(stockMovementReasonCodeSchema.parse(value))}
          />
          <TextField
            label={t("inventory.quick.note")}
            value={note}
            maxLength={300}
            disabled={save.isPending}
            onChange={(event) => setNote(event.target.value)}
          />
          {save.isError && (
            <p role="alert" className="text-sm text-danger-fg">
              {t("inventory.error")}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={save.isPending}
              onClick={() => {
                setOpen(false);
                reset();
              }}
            >
              {t("inventory.quick.cancel")}
            </Button>
            <Button type="submit" disabled={save.isPending || !online}>
              {t("inventory.quick.confirm")}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
