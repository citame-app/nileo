import { chainClientSearchKey, chainRedeemCentresKey } from "@sob/api-client";
import { type ChainClient, type ChainPayment, giftCardCodeSchema } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { clientDetailQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import { formatMoney } from "~/lib/format";
import { invalidateCommerce } from "./invalidate";
import { centsInput, inputCents } from "./money";

type Target =
  | { kind: "gift_card"; code: string }
  | { kind: "pass"; clientRef: string; passRef: string }
  | { kind: "points"; clientRef: string };

/** Pay with a gift card, a pass or points of another centre of the chain. */
export function ChainTender({
  checkoutId,
  clientId,
  payableCents,
}: {
  checkoutId: string;
  clientId: string | null;
  payableCents: number;
}) {
  const { t, locale } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const queries = useQueryClient();
  const centres = useQuery({
    queryKey: chainRedeemCentresKey,
    queryFn: ({ signal }) => api().chain.redeemCentres(signal),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const [centreId, setCentreId] = useState("");
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState(false);
  const [amount, setAmount] = useState<string | null>(null);
  const [amountError, setAmountError] = useState(false);
  const [outcome, setOutcome] = useState<ChainPayment | null>(null);
  const pay = useMutation({
    mutationFn: (input: { centreId: string; target: Target; amountCents: number }) =>
      api().chain.pay({
        ...input.target,
        centreId: input.centreId,
        checkoutId,
        amountCents: input.amountCents,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: async (payment) => {
      setOutcome(payment);
      if (payment.status === "redeemed") {
        setCode("");
        setAmount(null);
        toast.success(
          t("chain.pay.done", { amount: formatMoney(payment.valueCents ?? 0, "EUR", locale) }),
        );
      }
      await invalidateCommerce(queries);
    },
  });
  const list = centres.data?.centres ?? [];
  if (!list.length) return null;
  const centre = list.find((item) => item.id === centreId) ?? list[0];
  if (!centre) return null;
  const busy = pay.isPending || !online;
  const errors = ["refused", "not_found", "declined", "unreachable", "not_recorded"] as const;
  const reason = errors.find((item) => item === outcome?.lastError) ?? "declined";
  const problem =
    outcome && outcome.status !== "redeemed"
      ? t(`chain.pay.error.${reason}`, { name: outcome.centreName })
      : null;
  return (
    <section
      aria-labelledby="chain-tender"
      className="space-y-4 rounded-xl border border-line bg-surface p-4"
    >
      <h3 id="chain-tender" className="font-semibold">
        {t("chain.pay.title")}
      </h3>
      <p className="text-sm text-muted">{t("chain.pay.lead")}</p>
      <form
        className="grid gap-4 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          const cents = inputCents(amount ?? centsInput(payableCents, locale));
          const okAmount = cents !== null && cents > 0 && cents <= payableCents;
          const okCode = giftCardCodeSchema.safeParse(code).success;
          setAmountError(!okAmount);
          setCodeError(!okCode);
          if (okAmount && okCode && cents !== null)
            pay.mutate({
              centreId: centre.id,
              target: { kind: "gift_card", code },
              amountCents: cents,
            });
        }}
      >
        {list.length > 1 && (
          <SelectField
            label={t("chain.pay.centre")}
            value={centre.id}
            options={list.map((item) => ({ value: item.id, label: item.name }))}
            onChange={setCentreId}
          />
        )}
        <TextField
          label={t("chain.pay.code", { name: centre.name })}
          value={code}
          autoComplete="off"
          maxLength={80}
          onChange={(event) => {
            setCode(event.target.value);
            setCodeError(false);
          }}
          error={codeError ? t("gift.invalidCode") : undefined}
        />
        <TextField
          label={t("commerce.amount")}
          inputMode="decimal"
          value={amount ?? centsInput(payableCents, locale)}
          onChange={(event) => {
            setAmount(event.target.value);
            setAmountError(false);
          }}
          error={amountError ? t("commerce.amountError") : undefined}
        />
        <div className="flex items-end">
          <Button type="submit" variant="secondary" loading={pay.isPending} disabled={busy}>
            {t("chain.pay.redeemGift")}
          </Button>
        </div>
      </form>
      {clientId && (
        <ClientBalances
          clientId={clientId}
          centreId={centre.id}
          centreName={centre.name}
          payableCents={payableCents}
          busy={busy}
          onUse={(target, amountCents) => pay.mutate({ centreId: centre.id, target, amountCents })}
        />
      )}
      {problem && (
        <p role="alert" className="text-sm text-danger-fg">
          {problem}
        </p>
      )}
      {pay.isError && <ErrorState error={pay.error} />}
    </section>
  );
}

function ClientBalances({
  clientId,
  centreId,
  centreName,
  payableCents,
  busy,
  onUse,
}: {
  clientId: string;
  centreId: string;
  centreName: string;
  payableCents: number;
  busy: boolean;
  onUse: (target: Target, amountCents: number) => void;
}) {
  const { t, locale } = useI18n();
  const [asked, setAsked] = useState(false);
  const detail = useQuery({ ...clientDetailQuery(clientId), enabled: asked });
  const contact = detail.data?.client;
  const lookup = contact
    ? {
        ...(contact.phone ? { phone: contact.phone } : {}),
        ...(contact.email ? { email: contact.email } : {}),
      }
    : null;
  const search = useQuery({
    queryKey: chainClientSearchKey(lookup ?? {}),
    queryFn: ({ signal }) => api().chain.searchClients(lookup ?? {}, signal),
    enabled: asked && Boolean(lookup?.phone || lookup?.email),
    staleTime: 30_000,
    retry: false,
  });
  if (!asked)
    return (
      <Button variant="ghost" onClick={() => setAsked(true)}>
        {t("chain.pay.findBalances", { name: centreName })}
      </Button>
    );
  if (contact && !lookup?.phone && !lookup?.email)
    return <p className="text-sm text-muted">{t("chain.clients.noContact")}</p>;
  if (detail.isError) return <ErrorState error={detail.error} />;
  if (search.isError) return <ErrorState error={search.error} />;
  if (!search.data) return <p className="text-sm text-muted">{t("admin.loading")}</p>;
  const there = search.data.centres.find((item) => item.centreId === centreId);
  const clients: ChainClient[] = there?.clients ?? [];
  const usable = clients.flatMap((client) => [
    ...client.passes
      .filter((pass) => pass.ref && pass.availableUses > 0)
      .map((pass) => ({
        key: `pass-${pass.ref}`,
        label: t("chain.pay.usePass", { name: pass.name, count: pass.availableUses }),
        target: { kind: "pass" as const, clientRef: client.ref, passRef: pass.ref ?? "" },
        amountCents: payableCents,
      })),
    ...((client.pointsValueCents ?? 0) > 0
      ? [
          {
            key: `points-${client.ref}`,
            label: t("chain.pay.usePoints", {
              count: client.points,
              amount: formatMoney(
                Math.min(client.pointsValueCents ?? 0, payableCents),
                "EUR",
                locale,
              ),
            }),
            target: { kind: "points" as const, clientRef: client.ref },
            amountCents: Math.min(client.pointsValueCents ?? 0, payableCents),
          },
        ]
      : []),
  ]);
  if (there?.error)
    return (
      <p className="text-sm text-danger-fg">{t("chain.clients.error", { name: centreName })}</p>
    );
  if (!usable.length)
    return <p className="text-sm text-muted">{t("chain.pay.noBalances", { name: centreName })}</p>;
  return (
    <ul className="flex flex-wrap gap-2">
      {usable.map((item) => (
        <li key={item.key}>
          <Button
            variant="secondary"
            disabled={busy || item.amountCents <= 0}
            onClick={() => onUse(item.target, item.amountCents)}
          >
            {item.label}
          </Button>
        </li>
      ))}
    </ul>
  );
}
