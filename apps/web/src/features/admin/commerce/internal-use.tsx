import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { SelectField, TextAreaField } from "~/components/ui/select-field";
import { ErrorState, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { staffQuery } from "~/lib/queries";
import { invalidateCommerce } from "./invalidate";

export interface InternalUseItem {
  productId: string;
  name: string;
  quantity: number;
}

/**
 * "Consumo interno": the basket's products are taken from stock as used by the salon, with the
 * professional who used them, the client if any and a note. No receipt or payment is created.
 */
export function InternalUseForm({
  items,
  clientId,
  defaultStaffId,
  onDone,
}: {
  items: InternalUseItem[];
  clientId?: string;
  defaultStaffId?: string;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const online = useOnline();
  const queries = useQueryClient();
  const staff = useQuery(staffQuery);
  const [staffId, setStaffId] = useState(defaultStaffId ?? "");
  const [reason, setReason] = useState("");
  const [key] = useState(() => crypto.randomUUID());
  const save = useMutation({
    mutationFn: () =>
      api().inventory.internalUse({
        lines: items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
        reason: reason.trim(),
        ...(staffId ? { staffId } : {}),
        ...(clientId ? { clientId } : {}),
        idempotencyKey: key,
      }),
    onSuccess: () => {
      toast.success(t("internalUse.saved"));
      void invalidateCommerce(queries);
      onDone();
    },
  });
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <p className="text-sm text-muted">{t("internalUse.lead")}</p>
      <ul className="divide-y divide-line rounded-lg border border-line">
        {items.map((item) => (
          <li key={item.productId} className="flex justify-between gap-3 p-3">
            <span>{item.name}</span>
            <span className="tabular-nums">× {item.quantity}</span>
          </li>
        ))}
      </ul>
      <SelectField
        label={t("internalUse.staff")}
        value={staffId}
        onChange={setStaffId}
        options={[
          { value: "", label: t("internalUse.noStaff") },
          ...(staff.data ?? []).map((person) => ({ value: person.id, label: person.displayName })),
        ]}
      />
      <TextAreaField
        label={t("internalUse.reason")}
        hint={t("internalUse.reasonHint")}
        maxLength={300}
        value={reason}
        onChange={(event) => setReason(event.currentTarget.value)}
      />
      {save.isError && <ErrorState error={save.error} />}
      <Button type="submit" disabled={!online || items.length === 0} loading={save.isPending}>
        {t("internalUse.submit")}
      </Button>
    </form>
  );
}
