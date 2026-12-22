import type { Checkout } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { SelectField } from "~/components/ui/select-field";
import { useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { adminStaffQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import { invalidateCommerce } from "./invalidate";

type Line = Checkout["lines"][number];

/** What the receipt charges, with who did each service and a way to correct it. */
export function ReceiptLines({
  order,
  money,
  showStaff,
  canAssign,
}: {
  order: Checkout;
  money: (cents: number) => string;
  showStaff: boolean;
  canAssign: boolean;
}) {
  const { t } = useI18n();
  const staff = useQuery({ ...adminStaffQuery, enabled: showStaff });
  const [editing, setEditing] = useState<string | null>(null);
  const names = new Map(staff.data?.map((member) => [member.id, member.displayName]));
  return (
    <ul className="divide-y divide-line">
      {order.lines.map((line) => {
        const credited = ["service", "product", "custom"].includes(line.kind);
        const staffId = line.staffId ?? order.staffId;
        const name = staffId ? names.get(staffId) : undefined;
        const original = line.pricePending ? null : line.adjustedFromCents;
        return (
          <li key={line.id} className="space-y-1 py-3">
            <div className="flex justify-between gap-3">
              <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                {line.description}
                <span className="ml-2 text-muted">× {line.quantity}</span>
              </span>
              <span className="shrink-0 whitespace-nowrap font-medium tabular-nums">
                {typeof original === "number" && (
                  <s className="mr-2 font-normal text-muted">
                    <span className="sr-only">{t("commerce.lineOriginal")} </span>
                    {money(line.quantity * original)}
                  </s>
                )}
                {line.pricePending
                  ? t("services.price.variable")
                  : money(line.quantity * line.unitAmountCents)}
              </span>
            </div>
            {showStaff && credited && staff.isSuccess && editing !== line.id && (
              <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted">
                {name ?? t("accounting.unassigned")}
                {canAssign && (
                  <button
                    type="button"
                    className="min-h-11 px-1 font-medium text-fg underline underline-offset-4 sm:min-h-8"
                    aria-label={t("commerce.assign.changeFor", { name: line.description })}
                    onClick={() => setEditing(line.id)}
                  >
                    {t("commerce.assign.change")}
                  </button>
                )}
              </p>
            )}
            {editing === line.id && (
              <LineStaff
                order={order}
                line={line}
                current={staffId ?? ""}
                options={(staff.data ?? [])
                  .filter((member) => member.active || member.id === staffId)
                  .map((member) => ({ value: member.id, label: member.displayName }))}
                onDone={() => setEditing(null)}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Credits a line to another professional without touching amounts. */
function LineStaff({
  order,
  line,
  current,
  options,
  onDone,
}: {
  order: Checkout;
  line: Line;
  current: string;
  options: { value: string; label: string }[];
  onDone: () => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const queries = useQueryClient();
  const save = useMutation({
    mutationFn: (staffId: string) =>
      api().commerce.reassignLines(order.id, { lines: [{ id: line.id, staffId }] }),
    onSuccess: async () => {
      await invalidateCommerce(queries);
      onDone();
    },
  });
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-48 flex-1">
          <SelectField
            label={t("commerce.lineStaff")}
            value={save.variables ?? current}
            disabled={!online || save.isPending}
            options={[
              ...(current ? [] : [{ value: "", label: t("accounting.unassigned") }]),
              ...options,
            ]}
            onChange={(value) => {
              if (value && value !== current) save.mutate(value);
            }}
          />
        </div>
        <Button variant="ghost" disabled={save.isPending} onClick={onDone}>
          {t("commerce.assign.close")}
        </Button>
      </div>
      <p className="text-sm text-muted">{t("commerce.assign.help")}</p>
      {save.isError && (
        <p role="alert" className="text-sm text-danger-fg">
          {t("commerce.assign.error")}
        </p>
      )}
    </div>
  );
}
