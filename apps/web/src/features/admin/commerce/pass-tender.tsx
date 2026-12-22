import type { CommerceMode } from "@sob/api-client";
import { ApiError } from "@sob/api-client";
import type { PassEligibility, RefundRequest } from "@sob/contracts";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney } from "~/lib/format";
import { invalidateCommerce } from "./invalidate";
import { centsInput } from "./money";
/** Prepaid visits that fit this receipt. */
export const eligiblePassesQuery = (checkoutId: string, mode: CommerceMode) =>
  queryOptions({
    queryKey: ["passes", mode, "eligible", checkoutId],
    queryFn: () => api().passes.eligible(checkoutId, mode),
    refetchOnMount: "always",
    refetchInterval: 30000,
  });
/** Pays a service with a visit of the client's pass or membership. */
export function PassTender({
  checkoutId,
  mode,
  passes,
}: {
  checkoutId: string;
  mode: CommerceMode;
  passes: PassEligibility["eligible"];
}) {
  const { t, locale } = useI18n();
  const queries = useQueryClient();
  const online = useOnline();
  const [selected, setSelected] = useState("");
  const [key, setKey] = useState(() => crypto.randomUUID());
  const options = passes.flatMap((p) =>
    p.lines.map((line) => ({
      value: `${p.period.id}:${line.id}`,
      label: `${p.name} · ${line.description} · ${formatMoney(line.amountCents, "EUR", locale)}`,
      pass: p,
      line,
    })),
  );
  const choice = options.find((o) => o.value === selected) ?? options[0];
  const pay = useMutation({
    mutationFn: () => {
      if (!choice) throw new Error("No visit selected");
      return api().commerce.pay(
        checkoutId,
        {
          method: choice.pass.kind,
          passPeriodId: choice.pass.period.id,
          checkoutLineId: choice.line.id,
          amountCents: choice.line.amountCents,
          idempotencyKey: key,
        },
        mode,
      );
    },
    onSuccess: () => {
      setKey(crypto.randomUUID());
      void invalidateCommerce(queries);
    },
  });
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        pay.mutate();
      }}
    >
      <p className="text-sm text-muted">{t("passes.tenderHelp")}</p>
      <SelectField
        label={t("passes.line")}
        value={choice?.value ?? ""}
        options={options}
        onChange={(v) => {
          setSelected(v);
          setKey(crypto.randomUUID());
          pay.reset();
        }}
      />
      {pay.isError && (
        <p role="alert" className="text-danger-fg">
          {t("passes.error")}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" size="lg" loading={pay.isPending} disabled={!online || !choice}>
          {t("passes.redeem")}
        </Button>
      </div>
    </form>
  );
}
export function PassPurchaseRefund({
  periodId,
  paymentId,
  generation,
  maximumCents,
}: {
  periodId: string;
  paymentId: string;
  generation: string;
  maximumCents: number;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-3">
      {!open ? (
        <Button variant="ghost" onClick={() => setOpen(true)}>
          {t("commerce.refund")}
        </Button>
      ) : (
        <QuotedRefund
          key={generation}
          periodId={periodId}
          paymentId={paymentId}
          generation={generation}
          maximumCents={maximumCents}
          onSaved={() => setOpen(false)}
        />
      )}
    </div>
  );
}
function refundRejection(error: Error) {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  // A stale quote is rejected after the server checks the idempotency key.
  return error.code === "invalid_state" || error.code === "sync_generation_changed" ? error : null;
}
function QuotedRefund({
  periodId,
  paymentId,
  generation,
  maximumCents,
  onSaved,
}: {
  periodId: string;
  paymentId: string;
  generation: string;
  maximumCents: number;
  onSaved: () => void;
}) {
  const { t, locale } = useI18n();
  const online = useOnline();
  const queries = useQueryClient();
  const [units, setUnits] = useState("0");
  const [reason, setReason] = useState("");
  const [key, setKey] = useState(() => crypto.randomUUID());
  const valid = /^\d{1,4}$/.test(units) && Number(units) <= 1000;
  const quote = useQuery({
    queryKey: ["passes", "refund-quote", periodId, paymentId, generation, units],
    queryFn: () => api().passes.refundQuote(periodId, paymentId, Number(units)),
    enabled: valid,
    retry: false,
    staleTime: 0,
  });
  const refund = useMutation({
    mutationFn: (request: RefundRequest) => api().commerce.refund(paymentId, request),
    onSuccess: () => {
      void invalidateCommerce(queries);
      onSaved();
    },
    onError: (error) => {
      const rejection = refundRejection(error);
      if (!rejection) return;
      setKey(crypto.randomUUID());
      if (rejection.code === "sync_generation_changed") void invalidateCommerce(queries);
      else void quote.refetch();
    },
  });
  const retry = refund.isError && !refundRejection(refund.error) ? refund.variables : undefined;
  const amount = retry?.amountCents ?? quote.data?.amountCents;
  const canSubmit =
    online &&
    !refund.isPending &&
    (retry?.passQuote?.generation === generation ||
      (!retry &&
        valid &&
        quote.isSuccess &&
        !quote.isFetching &&
        quote.data.unitCount === Number(units) &&
        quote.data.amountCents > 0 &&
        quote.data.amountCents <= maximumCents &&
        reason.trim().length >= 3));
  return (
    <form
      method="post"
      className="grid gap-3 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmit) return;
        if (retry) {
          refund.mutate(retry);
          return;
        }
        if (!quote.data) return;
        refund.mutate({
          amountCents: quote.data.amountCents,
          reason: reason.trim(),
          idempotencyKey: key,
          passQuote: { periodId, generation, unitCount: quote.data.unitCount },
        });
      }}
    >
      <p className="text-sm text-muted sm:col-span-2">{t("passes.refundHelp")}</p>
      {quote.data?.accessFee && (
        <p className="text-sm text-muted sm:col-span-2">{t("passes.feeHelp")}</p>
      )}
      <TextField
        label={t("passes.refundUnits")}
        name="unitCount"
        type="number"
        disabled={refund.isPending || !!retry}
        min={0}
        max={1000}
        value={units}
        onChange={(e) => {
          setUnits(e.target.value);
          setKey(crypto.randomUUID());
          refund.reset();
        }}
      />
      <TextField
        label={t("commerce.refundAmount")}
        name="amount"
        value={amount === undefined ? "" : centsInput(amount, locale)}
        readOnly
      />
      <TextField
        label={t("commerce.refundReason")}
        name="reason"
        value={reason}
        disabled={refund.isPending || !!retry}
        maxLength={300}
        onChange={(e) => {
          setReason(e.target.value);
          setKey(crypto.randomUUID());
          refund.reset();
        }}
      />
      {(quote.isError || refund.isError) && <p role="alert">{t("passes.error")}</p>}
      <Button type="submit" disabled={!canSubmit}>
        {t("commerce.requestRefund")}
      </Button>
    </form>
  );
}
