import type { Checkout } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { CloseIcon, PlusIcon, SearchIcon } from "~/components/ui/icons";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney } from "~/lib/format";
import { servicesQuery } from "~/lib/queries";
import { useDebounced } from "../use-debounced";
import { invalidateCommerce } from "./invalidate";
import { centsInput, inputCents } from "./money";
import { extraIsEligible, type ReceiptItem, receiptInput } from "./pos-cart";

const SHOWN = 6;

/** Only an appointment receipt nobody has started to pay can change what it charges. */
export const canRevise = (order: Checkout) =>
  order.status === "open" &&
  Boolean(order.appointmentId) &&
  !order.protection &&
  !order.reward &&
  !order.externalBalance &&
  order.payments.every((payment) => payment.status === "failed");

/** Changes booked prices and adds extras, a discount and a tip to the receipt of an appointment before it is paid. */
export function ReviseCheckout({
  order,
  tipsEnabled,
  onDone,
  onCancel,
}: {
  order: Checkout;
  tipsEnabled: boolean;
  onDone: (id: string) => void;
  onCancel: () => void;
}) {
  const { t, locale } = useI18n();
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const online = useOnline();
  const queries = useQueryClient();
  const catalog = useQuery(servicesQuery);
  const [search, setSearch] = useState("");
  const term = useDebounced(search.trim(), 200);
  const products = useQuery({
    queryKey: ["inventory", "revise", term],
    queryFn: () =>
      api().inventory.list({
        search: term,
        active: "active",
        resellable: true,
        pageSize: SHOWN,
        page: 1,
      }),
    enabled: term.length > 0,
  });
  const [items, setItems] = useState<ReceiptItem[]>(() =>
    order.lines
      .filter((line) => line.extra)
      .map((line) => ({
        key: line.serviceId ?? line.productId ?? line.id,
        kind: line.kind as ReceiptItem["kind"],
        id: line.serviceId ?? line.productId ?? undefined,
        name: line.description,
        priceCents: line.unitAmountCents,
        quantity: String(line.quantity),
        ...(line.staffId && line.staffId !== order.staffId ? { staffId: line.staffId } : {}),
      })),
  );
  const [discount, setDiscount] = useState(() =>
    order.manualDiscountCents ? centsInput(order.manualDiscountCents, locale) : "",
  );
  const [discountType, setDiscountType] = useState<"fixed" | "percent">("fixed");
  const [tip, setTip] = useState(() => (order.tipCents ? centsInput(order.tipCents, locale) : ""));
  const [custom, setCustom] = useState({ name: "", amount: "" });
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const booked = order.lines.filter((line) => !line.extra);
  // Only services: a travel fee or an open price keep their own rules.
  const canReprice = (line: Checkout["lines"][number]) =>
    line.kind === "service" && !line.pricePending;
  const [prices, setPrices] = useState<Record<string, string>>({});
  const priceOf = (line: Checkout["lines"][number]) =>
    prices[line.id] === undefined ? line.unitAmountCents : inputCents(prices[line.id] ?? "");
  const minimumOf = (line: Checkout["lines"][number]) => line.minimumUnitAmountCents ?? 0;
  const priceError = (line: Checkout["lines"][number]) => {
    const cents = priceOf(line);
    if (cents === null) return t("commerce.revise.priceInvalid");
    return cents < minimumOf(line)
      ? t("commerce.revise.priceMinimum", { amount: money(minimumOf(line)) })
      : undefined;
  };
  const pricePending = booked.some((line) => line.pricePending);
  const services = (catalog.data ?? []).filter((item) => item.currency === "EUR");
  const serviceOf = (id?: string | null) => services.find((item) => item.id === id);
  // The booked services count for the total and for which add-ons fit.
  const bookedItems: ReceiptItem[] = booked.map((line) => ({
    key: line.id,
    kind: "service",
    id: line.serviceId ?? undefined,
    name: line.description,
    priceCents: priceOf(line) ?? 0,
    quantity: String(line.quantity),
  }));
  const withServices = [...bookedItems, ...items].map((item) => ({
    ...item,
    service: item.kind === "service" ? serviceOf(item.id) : undefined,
  }));
  const receipt = receiptInput(
    withServices,
    pricePending ? "0" : discount || "0",
    discountType,
    tipsEnabled ? tip || "0" : "0",
  );
  const valid = receipt.valid && booked.every((line) => !priceError(line));
  const repriced = booked.flatMap((line) => {
    const cents = priceOf(line);
    return cents !== null && cents !== line.unitAmountCents
      ? [{ id: line.id, unitAmountCents: cents }]
      : [];
  });
  const save = useMutation({
    mutationFn: () =>
      api().commerce.revise(order.id, {
        ...(repriced.length ? { booked: repriced } : {}),
        lines: receipt.lines.slice(booked.length),
        discountCents: receipt.discountCents,
        tipCents: receipt.tipCents,
        idempotencyKey: requestKey,
      }),
    onSuccess: (revised) => {
      queries.setQueryData(["commerce", "admin", "checkout", revised.id, undefined], revised);
      onDone(revised.id);
      void invalidateCommerce(queries);
    },
  });
  const changed = () => {
    setRequestKey(crypto.randomUUID());
    save.reset();
  };
  const add = (item: Omit<ReceiptItem, "quantity">) => {
    setItems((current) =>
      current.some((row) => row.key === item.key)
        ? current.map((row) =>
            row.key === item.key ? { ...row, quantity: String(Number(row.quantity) + 1) } : row,
          )
        : [...current, { ...item, quantity: "1" }],
    );
    setSearch("");
    changed();
  };
  const matches = term
    ? services
        .filter((item) =>
          item.name.toLocaleLowerCase(locale).includes(term.toLocaleLowerCase(locale)),
        )
        .filter((item) => extraIsEligible(item, withServices))
        .slice(0, SHOWN)
    : [];
  const found = products.data?.products ?? [];
  const customCents = inputCents(custom.amount);
  const customReady = custom.name.trim() !== "" && customCents !== null && customCents > 0;
  const result = (key: string, name: string, cents: number, onClick: () => void, off = false) => (
    <li key={key}>
      <button
        type="button"
        disabled={off}
        className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left hover:bg-sunken disabled:text-muted"
        onClick={onClick}
      >
        <PlusIcon width={16} height={16} className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 wrap-anywhere">{name}</span>
        <span className="tabular-nums">{money(cents)}</span>
      </button>
    </li>
  );
  return (
    <form
      aria-label={t("commerce.revise.title")}
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !save.isPending) save.mutate();
      }}
    >
      <h2 className="text-heading">{t("commerce.revise.title")}</h2>
      <section aria-label={t("commerce.revise.booked")} className="space-y-2">
        <h3 className="text-sm text-muted">{t("commerce.revise.booked")}</h3>
        <ul className="divide-y divide-line">
          {booked.map((line) => (
            <li key={line.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0 wrap-anywhere">{line.description}</span>
              {canReprice(line) ? (
                <TextField
                  className="w-32 shrink-0"
                  label={t("commerce.revise.price")}
                  aria-label={t("commerce.revise.priceOf", { name: line.description })}
                  inputMode="decimal"
                  value={prices[line.id] ?? centsInput(line.unitAmountCents, locale)}
                  error={priceError(line)}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setPrices((current) => ({ ...current, [line.id]: value }));
                    changed();
                  }}
                />
              ) : (
                <span className="tabular-nums">
                  {line.pricePending
                    ? t("services.price.variable")
                    : money(line.quantity * line.unitAmountCents)}
                </span>
              )}
            </li>
          ))}
          {items.map((item) => (
            <li key={item.key} className="flex items-center gap-3 py-2">
              <span className="min-w-0 flex-1 wrap-anywhere">{item.name}</span>
              <TextField
                className="w-20 shrink-0"
                label={t("inventory.quantity")}
                type="number"
                min={1}
                max={Math.min(item.available ?? 1000, 1000)}
                value={item.quantity}
                onChange={(event) => {
                  const quantity = event.currentTarget.value;
                  setItems((current) =>
                    current.map((row) => (row.key === item.key ? { ...row, quantity } : row)),
                  );
                  changed();
                }}
              />
              <span className="w-20 shrink-0 text-right tabular-nums">
                {money(item.priceCents * (Number(item.quantity) || 0))}
              </span>
              <button
                type="button"
                className="calendar-icon-button"
                aria-label={t("commerce.revise.remove", { name: item.name })}
                onClick={() => {
                  setItems((current) => current.filter((row) => row.key !== item.key));
                  changed();
                }}
              >
                <CloseIcon width={16} height={16} />
              </button>
            </li>
          ))}
        </ul>
        {booked.some(canReprice) && (
          <p className="text-sm text-muted">{t("commerce.revise.priceHelp")}</p>
        )}
      </section>
      <div className="space-y-2">
        <TextField
          label={t("commerce.revise.search")}
          type="search"
          autoComplete="off"
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
          trailing={<SearchIcon className="mr-3 text-muted" />}
        />
        {catalog.isError && (
          <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
        )}
        {term && (
          <ul className="divide-y divide-line rounded-lg border border-line">
            {matches.map((item) =>
              result(item.id, item.name, item.priceCents, () =>
                add({
                  key: item.id,
                  kind: "service",
                  id: item.id,
                  name: item.name,
                  priceCents: item.priceCents,
                }),
              ),
            )}
            {found.map((product) => {
              const available = product.sellableAvailable ?? product.available;
              return result(
                product.id,
                product.name,
                product.priceCents,
                () =>
                  add({
                    key: product.id,
                    kind: "product",
                    id: product.id,
                    name: product.name,
                    priceCents: product.priceCents,
                    available,
                  }),
                available < 1,
              );
            })}
            {products.isPending ? (
              <li className="p-3">
                <Skeleton className="h-6" />
              </li>
            ) : (
              !matches.length &&
              !found.length && (
                <li className="p-3 text-sm text-muted">{t("commerce.revise.noResults")}</li>
              )
            )}
          </ul>
        )}
      </div>
      <fieldset className="grid gap-3 sm:grid-cols-[1fr_8rem_auto] sm:items-end">
        <legend className="mb-2 text-sm font-medium">{t("commerce.revise.custom")}</legend>
        <TextField
          label={t("commerce.description")}
          value={custom.name}
          maxLength={200}
          onChange={(event) => setCustom({ ...custom, name: event.currentTarget.value })}
        />
        <TextField
          label={t("commerce.amount")}
          inputMode="decimal"
          value={custom.amount}
          onChange={(event) => setCustom({ ...custom, amount: event.currentTarget.value })}
        />
        <Button
          variant="secondary"
          disabled={!customReady}
          onClick={() => {
            if (!customReady || customCents === null) return;
            add({
              key: crypto.randomUUID(),
              kind: "custom",
              name: custom.name.trim(),
              priceCents: customCents,
            });
            setCustom({ name: "", amount: "" });
          }}
        >
          {t("pos.add")}
        </Button>
      </fieldset>
      {pricePending ? (
        <p className="text-sm text-muted">{t("commerce.revise.pending")}</p>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          <TextField
            label={t("commerce.discount")}
            inputMode="decimal"
            placeholder="0"
            value={discount}
            onChange={(event) => {
              setDiscount(event.currentTarget.value);
              changed();
            }}
          />
          <SelectField
            label={t("pos.discountType")}
            value={discountType}
            options={[
              { value: "fixed", label: t("pos.fixed") },
              { value: "percent", label: t("pos.percent") },
            ]}
            onChange={(value) => {
              setDiscountType(value as "fixed" | "percent");
              changed();
            }}
          />
        </div>
      )}
      {tipsEnabled && (
        <TextField
          label={t("commerce.tip")}
          inputMode="decimal"
          placeholder="0"
          value={tip}
          onChange={(event) => {
            setTip(event.currentTarget.value);
            changed();
          }}
        />
      )}
      <p className="flex justify-between gap-4 border-t border-line pt-4 text-lg">
        <span className="text-muted">{t("commerce.revise.newTotal")}</span>
        <strong className="font-semibold tabular-nums">{valid ? money(receipt.total) : "—"}</strong>
      </p>
      {!valid && (
        <p role="alert" className="text-sm text-danger-fg">
          {t("commerce.revise.invalid")}
        </p>
      )}
      {save.isError && (
        <p role="alert" className="text-sm text-danger-fg">
          {t("commerce.revise.error")}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>
          {t("commerce.revise.cancel")}
        </Button>
        <Button type="submit" loading={save.isPending} disabled={!online || !valid}>
          {t("commerce.revise.save")}
        </Button>
      </div>
    </form>
  );
}
