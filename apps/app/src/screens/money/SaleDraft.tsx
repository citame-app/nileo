/**
 * What a receipt will charge: the booked services of an appointment, plus catalog services,
 * products and free amounts, with a discount and a tip. It makes a new receipt or, with
 * `receipt`, changes the one an appointment has while nobody has started to pay it. The API
 * works out prices, client and membership discounts and tax.
 */
import type {
  AdminClient,
  CalendarAppointment,
  Checkout,
  CreateCheckoutInput,
  Service,
} from "@sob/contracts";
import { computed, effect, resource, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { appointmentsChanged } from "../../data/changes";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatDateTime, sentenceCase } from "../../format";
import { formatDuration } from "../../ui/duration";
import {
  ActionButton,
  Avatar,
  Card,
  Divider,
  EmptyState,
  ErrorState,
  Loading,
  Row,
  SectionTitle,
  Segmented,
} from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import { CareAlert } from "../clients/CareAlert";
import { activeStaff, StaffChoice } from "../staff-choice";
import { isAmbiguous, moneyFailure } from "./errors";
import { InternalUseForm, internalUseItems } from "./InternalUse";
import { centsText, euros, MAX_CENTS, moneyChanged, newKey, parseCents } from "./money";
import { AmountInput, Banner, FIELD, Field } from "./parts";

const SEARCH_DELAY_MS = 300;

/** One thing added to the draft: a catalog service or extra, a product or a free line. */
interface Item {
  key: string;
  kind: "service" | "product" | "custom";
  id?: string;
  name: string;
  priceCents: number;
  quantity: number;
  /** Units that can still be sold, for a product. */
  available?: number;
  service?: Service;
  /** Professional credited with the line; none keeps the appointment's or the seller's. */
  staffId?: string;
}

/** A catalog service's price as the list shows it: "desde 30 €", "a consultar", "gratis". */
function catalogPrice(service: Service): string {
  switch (service.priceType) {
    case "variable":
      return t("money.picker.priceVariable");
    case "free":
      return t("money.picker.priceFree");
    case "from":
      return t("money.prices.from", { amount: euros(service.priceCents) });
    default:
      return euros(service.priceCents);
  }
}

/** Whether an extra (add-on) may go with what the draft already holds. */
function extraFits(extra: Service, baseIds: string[], catalog: Service[]): boolean {
  if (extra.catalog?.kind !== "addon") return true;
  const allowed = extra.catalog.allowedServiceIds;
  return baseIds.some((id) => {
    const base = catalog.find((service) => service.id === id);
    if (base?.catalog?.kind === "addon") return false;
    return (
      allowed.includes(id) ||
      (base?.catalog?.kind === "variant" && allowed.includes(base.catalog.parentServiceId))
    );
  });
}

/** A typed discount in cents: an amount, or a percentage of what is charged. */
export function typedDiscount(
  text: string,
  type: "fixed" | "percent",
  subtotalCents: number,
): number | null {
  if (!text.trim()) return 0;
  const typed = parseCents(type === "percent" ? text.replace(/\s*%\s*$/, "") : text);
  if (typed === null || type === "fixed") return typed;
  return typed > 10_000 ? null : Math.round((subtotalCents * typed) / 10_000);
}

type ReceiptLine = Checkout["lines"][number];

/** Only an appointment receipt nobody has started to pay can change what it charges. */
export const canRevise = (receipt: Checkout) =>
  receipt.status === "open" &&
  Boolean(receipt.appointmentId) &&
  !receipt.protection &&
  !receipt.reward &&
  !receipt.externalBalance &&
  receipt.payments.every((payment) => payment.status === "failed");

export function SaleDraft(props: {
  appointment?: CalendarAppointment;
  /** The unpaid receipt of an appointment to change, instead of making a new one. */
  receipt?: Checkout;
  onCreated: (id: string) => void;
  onCancel?: () => void;
}) {
  // Read once: the form keeps what is typed even if the receipt is loaded again behind it.
  const revised = props.receipt;
  const items = signal<Item[]>(
    (revised?.lines ?? [])
      .filter((line) => line.extra)
      .map((line) => ({
        key: line.serviceId ?? line.productId ?? line.id,
        kind: line.kind as Item["kind"],
        id: line.serviceId ?? line.productId ?? undefined,
        name: line.description,
        priceCents: line.unitAmountCents,
        quantity: line.quantity,
        ...(line.staffId && line.staffId !== revised?.staffId ? { staffId: line.staffId } : {}),
      })),
  );
  const discount = signal(
    revised?.manualDiscountCents ? centsText(revised.manualDiscountCents) : "",
  );
  const discountType = signal<"fixed" | "percent">("fixed");
  const tip = signal(revised?.tipCents ? centsText(revised.tipCents) : "");
  /** Booked lines of the receipt being changed, and the prices typed for them. */
  const bookedLines = (revised?.lines ?? []).filter((line) => !line.extra);
  const prices = signal<Record<string, string>>({});
  const canReprice = (line: ReceiptLine) => line.kind === "service" && !line.pricePending;
  const priceText = (line: ReceiptLine) => prices()[line.id] ?? centsText(line.unitAmountCents);
  const priceOf = (line: ReceiptLine) =>
    canReprice(line) ? parseCents(priceText(line)) : line.unitAmountCents;
  const pricePending = bookedLines.some((line) => line.pricePending);
  // The salon can turn tips off; until the answer arrives the field stays, as before.
  const capabilities = resource(() =>
    requireApi()
      .commerce.capabilities("admin")
      .catch(() => null),
  );
  const tipsEnabled = () => capabilities()?.tipsEnabled !== false;
  // Whoever sees every sale may credit each line to a professional, as on the web.
  const staff = activeStaff(() => permissions()?.allSales === true);
  const clientDiscount = signal(false);
  const client = signal<{ id: string; name: string } | null>(null);
  const picking = signal(false);
  const pickingClient = signal(false);
  const usingInternally = signal(false);
  const usedProducts = computed(() => internalUseItems(items()));
  const canInternalUse = () => permissions()?.writeInventory === true;
  const notice = signal<string | null>(null);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  /** The last create's answer was lost: the same draft retries with the same key, unchanged. */
  const uncertain = signal(false);
  let key = newKey();
  const edited = () => {
    key = newKey();
    failure.set(null);
  };

  const catalog = resource(async () =>
    (await requireApi().services()).services.filter((s) => s.currency === "EUR"),
  );

  const booked = () => props.appointment?.services ?? [];
  const bookedCents = () =>
    booked().reduce((sum, s) => sum + s.priceCents, 0) +
    bookedLines.reduce((sum, line) => sum + (priceOf(line) ?? 0) * line.quantity, 0);
  const subtotal = computed(
    () => bookedCents() + items().reduce((sum, item) => sum + item.priceCents * item.quantity, 0),
  );
  const discountCents = () =>
    clientDiscount() ? 0 : typedDiscount(discount(), discountType(), subtotal());
  const tipCents = () => (tipsEnabled() && tip().trim() ? parseCents(tip()) : 0);
  const total = () => subtotal() - (discountCents() ?? 0) + (tipCents() ?? 0);
  const clientId = () => props.appointment?.clientId ?? revised?.clientId ?? client()?.id ?? null;
  const baseIds = () => [
    ...booked().flatMap((s) => (s.serviceId ? [s.serviceId] : [])),
    ...bookedLines.flatMap((line) => (line.serviceId ? [line.serviceId] : [])),
    ...items()
      .filter((item) => item.kind === "service" && item.id)
      .map((item) => item.id as string),
  ];

  function add(item: Omit<Item, "quantity">) {
    if (uncertain()) return;
    const current = items();
    const previous = current.find((row) => row.key === item.key);
    items.set(
      previous
        ? current.map((row) =>
            row.key === item.key
              ? { ...row, quantity: Math.min(row.quantity + 1, row.available ?? 1000, 1000) }
              : row,
          )
        : [...current, { ...item, quantity: 1 }],
    );
    edited();
    Haptics.selection();
  }

  function step(key: string, by: number) {
    if (uncertain()) return;
    items.set(
      items()
        .map((row) =>
          row.key === key
            ? { ...row, quantity: Math.min(row.quantity + by, row.available ?? 1000, 1000) }
            : row,
        )
        .filter((row) => row.quantity > 0),
    );
    edited();
  }

  function assign(key: string, staffId: string | null) {
    if (uncertain()) return;
    items.set(
      items().map((row) => (row.key === key ? { ...row, staffId: staffId ?? undefined } : row)),
    );
    edited();
  }

  function invalid(): string | null {
    if (!props.appointment && !revised && items().length === 0) return t("money.sale.empty");
    if (items().length > 100) return t("money.sale.tooMany");
    for (const line of bookedLines) {
      const cents = priceOf(line);
      if (cents === null) return t("money.revise.priceInvalid", { name: line.description });
      if (canReprice(line) && cents < (line.minimumUnitAmountCents ?? 0))
        return t("money.revise.priceMinimum", {
          name: line.description,
          amount: euros(line.minimumUnitAmountCents ?? 0),
        });
    }
    const off = discountCents();
    if (off === null) return t("money.sale.discountInvalid");
    if (off > subtotal()) return t("money.sale.discountTooHigh");
    if (tipCents() === null) return t("money.sale.tipInvalid");
    if (total() > MAX_CENTS) return t("money.sale.tooLarge");
    const catalogNow = catalog() ?? [];
    if (items().some((item) => item.service && !extraFits(item.service, baseIds(), catalogNow)))
      return t("money.sale.extraNeedsService");
    return null;
  }

  async function create() {
    const problem = invalid();
    if (problem) {
      failure.set(problem);
      Haptics.notification("error");
      return;
    }
    const input: CreateCheckoutInput = {
      currency: "EUR",
      lines: items().map((item): CreateCheckoutInput["lines"][number] => {
        const common = {
          quantity: item.quantity,
          taxBasisPoints: 0,
          ...(item.staffId ? { staffId: item.staffId } : {}),
        };
        if (item.kind === "custom")
          return {
            ...common,
            kind: "custom",
            description: item.name,
            unitAmountCents: item.priceCents,
          };
        return item.kind === "product"
          ? { ...common, kind: "product", productId: item.id }
          : { ...common, kind: "service", serviceId: item.id };
      }),
      discountCents: discountCents() ?? 0,
      tipCents: tipCents() ?? 0,
      idempotencyKey: key,
      ...(props.appointment ? { appointmentId: props.appointment.id } : {}),
      ...(!props.appointment && client() ? { clientId: client()?.id } : {}),
      ...(clientDiscount() && clientId() ? { useClientDiscount: true } : {}),
    };
    if (busy()) return;
    busy.set(true);
    failure.set(null);
    const repriced = bookedLines.flatMap((line) => {
      const cents = priceOf(line);
      return cents !== null && cents !== line.unitAmountCents
        ? [{ id: line.id, unitAmountCents: cents }]
        : [];
    });
    try {
      const receipt = revised
        ? await requireApi().commerce.revise(revised.id, {
            ...(repriced.length ? { booked: repriced } : {}),
            lines: input.lines,
            discountCents: input.discountCents,
            tipCents: input.tipCents,
            idempotencyKey: key,
          })
        : await requireApi().commerce.create(input);
      uncertain.set(false);
      Haptics.notification("success");
      moneyChanged();
      if (props.appointment || revised) appointmentsChanged();
      props.onCreated(receipt.id);
    } catch (error) {
      Haptics.notification("error");
      // A lost answer keeps the draft and its key; a clear refusal (even of a retry) ends the
      // doubt: the next create is a new attempt.
      const lost = isAmbiguous(error);
      uncertain.set(lost);
      if (!lost) key = newKey();
      failure.set(lost ? t("money.sale.uncertain") : moneyFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Scroll class="flex-1" contentClass="p-4 pb-12" keyboardShouldPersistTaps="handled">
      <If when={props.appointment}>
        {(appointment) => (
          <View class="flex-row items-center gap-3 pb-2">
            <Avatar name={appointment().clientName} size={48} />
            <View class="flex-1 gap-0.5">
              <Text class="text-lg font-semibold text-foreground">{appointment().clientName}</Text>
              <Text class="text-sm text-muted-foreground">
                {sentenceCase(formatDateTime(appointment().startsAt, displayLocale(), timeZone()))}
              </Text>
            </View>
          </View>
        )}
      </If>

      <If when={!props.appointment && !revised && permissions()?.clients}>
        <SectionTitle>{t("money.sale.client")}</SectionTitle>
        <Card>
          <Row
            testID="money-sale-client"
            title={client()?.name ?? t("money.sale.noClient")}
            subtitle={client() ? undefined : t("money.sale.clientHint")}
            onPress={uncertain() ? undefined : () => pickingClient.set(true)}
          />
          <If when={client() && !uncertain()}>
            <Divider />
            <Row
              title={t("money.sale.removeClient")}
              destructive
              onPress={() => {
                client.set(null);
                clientDiscount.set(false);
                edited();
              }}
            />
          </If>
        </Card>
      </If>

      <CareAlert clientId={clientId()} class="mt-3" />

      <SectionTitle>{t("money.sale.items")}</SectionTitle>
      <Card>
        <Each of={booked()}>
          {(service, index) => (
            <View>
              <If when={index() > 0}>
                <Divider />
              </If>
              <Row
                title={service().name}
                subtitle={t("money.sale.booked")}
                trailing={
                  <Text class="text-base text-foreground">
                    {service().priceDisplayLabel ?? euros(service().priceCents)}
                  </Text>
                }
              />
            </View>
          )}
        </Each>
        <Each of={bookedLines}>
          {(line, index) => (
            <View>
              <If when={index() > 0}>
                <Divider />
              </If>
              <View class="min-h-14 flex-row items-center gap-3 px-4 py-3">
                <View class="flex-1 gap-0.5">
                  <Text class="text-base text-foreground">{line().description}</Text>
                  <Text class="text-sm text-muted-foreground">{t("money.sale.booked")}</Text>
                </View>
                <If
                  when={canReprice(line())}
                  else={
                    <Text class="text-base text-foreground">
                      {line().pricePending
                        ? t("money.receipt.pricePending")
                        : euros(line().quantity * line().unitAmountCents)}
                    </Text>
                  }
                >
                  <View class="w-28">
                    <AmountInput
                      testID={`money-booked-${line().id}`}
                      label={t("money.revise.priceOf", { name: line().description })}
                      value={priceText(line())}
                      readonly={uncertain()}
                      onChange={(value) => {
                        prices.set({ ...prices(), [line().id]: value });
                        edited();
                      }}
                    />
                  </View>
                </If>
              </View>
            </View>
          )}
        </Each>
        <Each of={items()}>
          {(item, index) => (
            <View>
              <If when={index() > 0 || booked().length > 0 || bookedLines.length > 0}>
                <Divider />
              </If>
              <View class="min-h-14 flex-row items-center gap-3 px-4 py-3">
                <View class="flex-1 gap-0.5">
                  <Text class="text-base text-foreground">{item().name}</Text>
                  <Text class="text-sm text-muted-foreground">
                    {euros(item().priceCents)}
                    {item().quantity > 1 ? ` × ${item().quantity}` : ""}
                  </Text>
                </View>
                <Stepper
                  testID={`money-item-${item().key}`}
                  quantity={item().quantity}
                  disabled={uncertain()}
                  canAdd={item().quantity < Math.min(item().available ?? 1000, 1000)}
                  onStep={(by) => step(item().key, by)}
                />
              </View>
              <If when={staff()}>
                {(members) => (
                  <View class="px-4 pb-3">
                    <StaffChoice
                      testID={`money-item-staff-${item().key}`}
                      label={t("money.sale.lineStaff")}
                      noneLabel={t("money.sale.lineStaffDefault")}
                      staff={members()}
                      value={item().staffId ?? null}
                      disabled={uncertain()}
                      onChange={(id) => assign(item().key, id)}
                    />
                  </View>
                )}
              </If>
            </View>
          )}
        </Each>
        <If when={booked().length > 0 || bookedLines.length > 0 || items().length > 0}>
          <Divider />
        </If>
        <Row
          testID="money-sale-add"
          title={t("money.sale.add")}
          onPress={uncertain() ? undefined : () => picking.set(true)}
        />
      </Card>
      <If when={bookedLines.some(canReprice)}>
        <Text class="px-1 pt-2 text-sm text-muted-foreground">{t("money.revise.priceHelp")}</Text>
      </If>

      <SectionTitle>{t("money.sale.adjustments")}</SectionTitle>
      <Card class="gap-4 p-4">
        <If when={clientId() && !revised}>
          <View class="-mx-4 -mt-4">
            <Toggle
              testID="money-sale-client-discount"
              label={t("money.sale.clientDiscount")}
              hint={t("money.sale.clientDiscountHint")}
              checked={clientDiscount()}
              disabled={uncertain()}
              onChange={(checked) => {
                clientDiscount.set(checked);
                edited();
              }}
            />
          </View>
        </If>
        <If when={pricePending}>
          <Text class="text-sm text-muted-foreground">{t("money.revise.pending")}</Text>
        </If>
        <If when={!clientDiscount() && !pricePending}>
          <Field
            label={t("money.sale.discount")}
            hint={
              discountType() === "percent" && discountCents()
                ? t("money.sale.discountPreview", { amount: euros(discountCents() ?? 0) })
                : undefined
            }
          >
            <View class="flex-row items-center gap-3">
              <View class="flex-1">
                <AmountInput
                  testID="money-sale-discount"
                  label={t("money.sale.discount")}
                  value={discount()}
                  placeholder={discountType() === "percent" ? "0" : undefined}
                  readonly={uncertain()}
                  onChange={(value) => {
                    discount.set(value);
                    edited();
                  }}
                />
              </View>
              <View class="w-28">
                <Segmented<"fixed" | "percent">
                  options={[
                    { value: "fixed", label: "€" },
                    { value: "percent", label: "%" },
                  ]}
                  value={discountType()}
                  onChange={(value) => {
                    if (uncertain()) return;
                    discountType.set(value);
                    edited();
                  }}
                />
              </View>
            </View>
          </Field>
        </If>
        <If when={tipsEnabled()}>
          <Field label={t("money.sale.tip")}>
            <AmountInput
              testID="money-sale-tip"
              label={t("money.sale.tip")}
              value={tip()}
              readonly={uncertain()}
              onChange={(value) => {
                tip.set(value);
                edited();
              }}
            />
          </Field>
        </If>
      </Card>

      <View class="flex-row items-center justify-between px-1 pt-5">
        <Text class="text-base text-muted-foreground">{t("money.sale.estimated")}</Text>
        <Text testID="money-sale-total" class="text-2xl font-semibold text-foreground">
          {euros(Math.max(0, total()))}
        </Text>
      </View>
      <Text class="px-1 pt-1 text-sm text-muted-foreground">{t("money.sale.estimatedHint")}</Text>

      <View class="gap-3 pt-4">
        <If when={failure()}>
          <Banner tone="danger" text={failure() ?? ""} />
        </If>
        <ActionButton
          testID="money-sale-create"
          label={
            uncertain()
              ? t("money.sale.retry")
              : revised
                ? t("money.revise.save")
                : t("money.sale.create")
          }
          busy={busy()}
          onPress={() => void create()}
        />
        <If when={props.onCancel && !uncertain()}>
          <ActionButton
            testID="money-revise-cancel"
            tone="ghost"
            label={t("money.revise.cancel")}
            disabled={busy()}
            onPress={() => props.onCancel?.()}
          />
        </If>
        <If when={canInternalUse() && !revised}>
          <ActionButton
            testID="money-sale-internal-use"
            tone="ghost"
            label={t("money.internalUse.action")}
            disabled={usedProducts().length === 0 || uncertain() || busy()}
            onPress={() => {
              notice.set(null);
              usingInternally.set(true);
            }}
          />
        </If>
        <If when={notice()}>
          <Banner tone="success" text={notice() ?? ""} />
        </If>
      </View>

      <Sheet
        open={usingInternally()}
        onOpenChange={(event) => {
          if (!event.open) usingInternally.set(false);
        }}
        closeOnSwipe
        accessibilityLabel={t("money.internalUse.title")}
        popupClass="max-h-[90%] rounded-t-(--radius-xl) bg-card"
        backdropClass="bg-black/40"
      >
        <If when={usingInternally()}>
          <InternalUseForm
            items={usedProducts()}
            clientId={clientId()}
            onClose={() => usingInternally.set(false)}
            onDone={() => {
              usingInternally.set(false);
              items.set(items().filter((item) => item.kind !== "product"));
              edited();
              notice.set(t("money.internalUse.saved"));
            }}
          />
        </If>
      </Sheet>

      <Sheet
        open={picking()}
        onOpenChange={(event) => {
          if (!event.open) picking.set(false);
        }}
        closeOnSwipe
        accessibilityLabel={t("money.sale.add")}
        popupClass="h-[85%] rounded-t-(--radius-xl) bg-card"
        backdropClass="bg-black/40"
      >
        <ItemPicker
          catalog={catalog() ?? []}
          catalogError={catalog.error()}
          onRetry={catalog.refetch}
          baseIds={baseIds()}
          onAdd={(item) => {
            add(item);
            picking.set(false);
          }}
        />
      </Sheet>

      <Sheet
        open={pickingClient()}
        onOpenChange={(event) => {
          if (!event.open) pickingClient.set(false);
        }}
        closeOnSwipe
        accessibilityLabel={t("money.sale.client")}
        popupClass="h-[85%] rounded-t-(--radius-xl) bg-card"
        backdropClass="bg-black/40"
      >
        <ClientPicker
          onPick={(picked) => {
            client.set({ id: picked.id, name: picked.name });
            pickingClient.set(false);
            edited();
          }}
        />
      </Sheet>
    </Scroll>
  );
}

function Stepper(props: {
  testID: string;
  quantity: number;
  canAdd: boolean;
  disabled?: boolean;
  onStep: (by: number) => void;
}) {
  const button =
    "h-11 w-11 items-center justify-center rounded-full border border-input bg-card active:bg-muted disabled:opacity-40";
  return (
    <View class="flex-row items-center gap-2">
      <Button
        testID={`${props.testID}-less`}
        accessibilityLabel={props.quantity > 1 ? t("money.sale.less") : t("money.sale.remove")}
        disabled={props.disabled}
        onPress={() => props.onStep(-1)}
        class={button}
      >
        <Text class="text-lg text-foreground">{props.quantity > 1 ? "−" : "×"}</Text>
      </Button>
      <Text class="min-w-6 text-center text-base font-semibold text-foreground">
        {String(props.quantity)}
      </Text>
      <Button
        testID={`${props.testID}-more`}
        accessibilityLabel={t("money.sale.more")}
        disabled={props.disabled || !props.canAdd}
        onPress={() => props.onStep(1)}
        class={button}
      >
        <Text class="text-lg text-foreground">+</Text>
      </Button>
    </View>
  );
}

type PickerTab = "services" | "extras" | "products" | "custom";

/** What can go on a receipt: catalog services and extras, products in stock, a free line. */
function ItemPicker(props: {
  catalog: Service[];
  catalogError: unknown;
  onRetry: () => void;
  baseIds: string[];
  onAdd: (item: Omit<Item, "quantity">) => void;
}) {
  const canProducts = () => permissions()?.readInventory === true;
  const tabs = () => [
    { value: "services" as const, label: t("money.picker.services") },
    { value: "extras" as const, label: t("money.picker.extras") },
    ...(canProducts() ? [{ value: "products" as const, label: t("money.picker.products") }] : []),
    { value: "custom" as const, label: t("money.picker.custom") },
  ];
  const tab = signal<PickerTab>("services");
  const typed = signal("");
  const search = signal("");
  effect(() => {
    const value = typed().trim();
    const timer = setTimeout(() => search.set(value), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });

  const products = resource(
    () => (tab() === "products" && canProducts() ? { search: search() } : null),
    (query, { signal: abort }) =>
      requireApi().inventory.list(
        { search: query.search, active: "active", resellable: true, pageSize: 50 },
        abort,
      ),
  );

  const services = () => {
    const term = search().toLocaleLowerCase(displayLocale());
    return props.catalog.filter(
      (service) =>
        (tab() === "extras"
          ? service.catalog?.kind === "addon"
          : service.catalog?.kind !== "addon") &&
        (!term || service.name.toLocaleLowerCase(displayLocale()).includes(term)),
    );
  };

  const customName = signal("");
  const customAmount = signal("");
  const customFailure = signal<string | null>(null);

  function addCustom() {
    const name = customName().trim();
    const cents = parseCents(customAmount());
    if (!name) return customFailure.set(t("money.picker.customNameRequired"));
    if (cents === null || cents <= 0)
      return customFailure.set(t("money.picker.customAmountInvalid"));
    props.onAdd({ key: `custom:${newKey()}`, kind: "custom", name, priceCents: cents });
  }

  return (
    <View class="flex-1 gap-3 p-4">
      <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
      <Segmented<PickerTab>
        options={tabs()}
        value={tab()}
        onChange={(value) => {
          tab.set(value);
          typed.set("");
          search.set("");
        }}
      />
      <If
        when={tab() === "custom"}
        else={
          <View class="flex-1 gap-3">
            <Input
              testID="money-picker-search"
              accessibilityLabel={t("money.picker.search")}
              value={typed()}
              onChange={(event) => typed.set(event.value)}
              placeholder={t("money.picker.search")}
              returnKeyType="search"
              autoCorrect={false}
              class={FIELD}
            />
            <If
              when={tab() === "products"}
              else={
                <If
                  when={!props.catalogError}
                  else={<ErrorState error={props.catalogError} onRetry={props.onRetry} />}
                >
                  <Scroll class="flex-1" keyboardShouldPersistTaps="handled">
                    <If
                      when={services().length > 0}
                      else={<EmptyState title={t("money.picker.nothing")} />}
                    >
                      <Card>
                        <Each of={services()}>
                          {(service, index) => {
                            const fits = () => extraFits(service(), props.baseIds, props.catalog);
                            return (
                              <View>
                                <If when={index() > 0}>
                                  <Divider />
                                </If>
                                <Row
                                  testID={`money-pick-service-${service().id}`}
                                  title={service().name}
                                  subtitle={
                                    fits()
                                      ? formatDuration(service().durationMinutes)
                                      : t("money.sale.extraNeedsService")
                                  }
                                  trailing={
                                    <Text class="text-base text-foreground">
                                      {catalogPrice(service())}
                                    </Text>
                                  }
                                  onPress={
                                    fits()
                                      ? () =>
                                          props.onAdd({
                                            key: `service:${service().id}`,
                                            kind: "service",
                                            id: service().id,
                                            name: service().name,
                                            priceCents: service().priceCents,
                                            service: service(),
                                          })
                                      : undefined
                                  }
                                />
                              </View>
                            );
                          }}
                        </Each>
                      </Card>
                    </If>
                  </Scroll>
                </If>
              }
            >
              <If
                when={products()}
                else={
                  <If when={products.error()} else={<Loading />}>
                    <ErrorState error={products.error()} onRetry={products.refetch} />
                  </If>
                }
              >
                {(list) => (
                  <Scroll class="flex-1" keyboardShouldPersistTaps="handled">
                    <If
                      when={list().products.length > 0}
                      else={<EmptyState title={t("money.picker.nothing")} />}
                    >
                      <Card>
                        <Each of={list().products}>
                          {(product, index) => {
                            const available = () =>
                              product().sellableAvailable ?? product().available;
                            return (
                              <View>
                                <If when={index() > 0}>
                                  <Divider />
                                </If>
                                <Row
                                  testID={`money-pick-product-${product().id}`}
                                  title={product().name}
                                  subtitle={
                                    available() > 0
                                      ? t("money.picker.available", { count: available() })
                                      : t("money.picker.outOfStock")
                                  }
                                  trailing={
                                    <Text class="text-base text-foreground">
                                      {euros(product().priceCents)}
                                    </Text>
                                  }
                                  onPress={
                                    available() > 0
                                      ? () =>
                                          props.onAdd({
                                            key: `product:${product().id}`,
                                            kind: "product",
                                            id: product().id,
                                            name: product().name,
                                            priceCents: product().priceCents,
                                            available: available(),
                                          })
                                      : undefined
                                  }
                                />
                              </View>
                            );
                          }}
                        </Each>
                      </Card>
                    </If>
                  </Scroll>
                )}
              </If>
            </If>
          </View>
        }
      >
        <View class="gap-4">
          <Field label={t("money.picker.customName")}>
            <Input
              testID="money-custom-name"
              accessibilityLabel={t("money.picker.customName")}
              value={customName()}
              onChange={(event) => {
                customName.set(event.value);
                customFailure.set(null);
              }}
              maxLength={200}
              class={FIELD}
            />
          </Field>
          <Field label={t("money.picker.customAmount")}>
            <AmountInput
              testID="money-custom-amount"
              label={t("money.picker.customAmount")}
              value={customAmount()}
              onChange={(value) => {
                customAmount.set(value);
                customFailure.set(null);
              }}
            />
          </Field>
          <If when={customFailure()}>
            <Banner tone="danger" text={customFailure() ?? ""} />
          </If>
          <ActionButton
            testID="money-custom-add"
            label={t("money.picker.customAdd")}
            onPress={addCustom}
          />
        </View>
      </If>
    </View>
  );
}

/** The client the sale is for, searched by name, phone or email. */
function ClientPicker(props: { onPick: (client: AdminClient) => void }) {
  const typed = signal("");
  const search = signal("");
  effect(() => {
    const value = typed().trim();
    const timer = setTimeout(() => search.set(value), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });
  const found = resource(
    () => ({ search: search() }),
    (query, { signal: abort }) =>
      requireApi().admin.clients.list(
        { search: query.search || undefined, page: 1, pageSize: 30, sort: "name", order: "asc" },
        abort,
      ),
  );
  return (
    <View class="flex-1 gap-3 p-4">
      <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
      <Input
        testID="money-client-search"
        accessibilityLabel={t("money.sale.clientSearch")}
        value={typed()}
        onChange={(event) => typed.set(event.value)}
        placeholder={t("money.sale.clientSearch")}
        returnKeyType="search"
        autoCapitalize="none"
        autoCorrect={false}
        class={FIELD}
      />
      <If
        when={found()}
        else={
          <If when={found.error()} else={<Loading />}>
            <ErrorState error={found.error()} onRetry={found.refetch} />
          </If>
        }
      >
        {(result) => (
          <Scroll class="flex-1" keyboardShouldPersistTaps="handled">
            <If
              when={result().clients.length > 0}
              else={<EmptyState title={t("money.picker.nothing")} />}
            >
              <Card>
                <Each of={result().clients}>
                  {(item, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        testID={`money-pick-client-${item().id}`}
                        title={item().name}
                        subtitle={item().phone ?? item().email ?? undefined}
                        leading={<Avatar name={item().name} size={36} />}
                        onPress={() => props.onPick(item())}
                      />
                    </View>
                  )}
                </Each>
              </Card>
            </If>
          </Scroll>
        )}
      </If>
    </View>
  );
}
