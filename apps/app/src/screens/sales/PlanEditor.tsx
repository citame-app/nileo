/**
 * A plan of the passes catalogue, new or to edit: a bono of N sessions valid for some days, or a
 * membership charged every few months with sessions and/or a discount, on chosen services.
 * Passes already sold keep the terms they were sold with.
 */
import { ApiError } from "@sob/api-client";
import {
  type BenefitPlan,
  benefitPlanTermsSchema,
  type CreateBenefitPlanInput,
} from "@sob/contracts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
import { NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";
import { useNav } from "../../nav";
import {
  Card,
  Divider,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Row,
  Screen,
  SectionTitle,
  Segmented,
} from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import { centsText, euros, Field, FormActions, Message, newKey, parseCents } from "./shared";

type Kind = BenefitPlan["kind"];

const plansVersion = signal(0);
/** Bumped after a plan is saved: the catalogue below reloads. */
export const plansRevision = () => plansVersion();
const plansChanged = () => plansVersion.set(plansVersion() + 1);

/** What the form holds, as typed. */
export interface PlanDraft {
  name: string;
  description: string;
  kind: Kind;
  price: string;
  uses: string;
  tax: string;
  days: string;
  months: string;
  discount: string;
  unlimited: boolean;
  serviceIds: string[];
  active: boolean;
  /** A package with its own number of visits per service (5 cuts + 5 colours). */
  perService: boolean;
  /** Visits per service while `perService` is on, as typed. */
  lineUses: Record<string, string>;
  /** Only the team sees it. */
  note: string;
}

const percentText = (basisPoints: number) => centsText(basisPoints).replace(/,00$/, "");

export function draftOf(plan: BenefitPlan | null): PlanDraft {
  return {
    name: plan?.name ?? "",
    description: plan?.description ?? "",
    kind: plan?.kind ?? "package",
    price: plan ? centsText(plan.priceCents) : "",
    uses: String(plan?.includedUses ?? 5),
    tax: percentText(plan?.taxBasisPoints ?? 2100),
    days: plan?.validityDays ? String(plan.validityDays) : "",
    months: String(plan?.periodMonths ?? 1),
    discount:
      plan && plan.discountBasisPoints < 10000 ? percentText(plan.discountBasisPoints) : "0",
    unlimited: (plan?.discountBasisPoints ?? 0) >= 10000,
    serviceIds: plan?.serviceIds ?? [],
    active: plan?.active ?? true,
    perService: (plan?.lines.length ?? 0) > 1,
    lineUses: Object.fromEntries(
      (plan?.lines ?? []).flatMap((line) =>
        line.serviceIds.length === 1 ? [[line.serviceIds[0], String(line.uses)]] : [],
      ),
    ),
    note: plan?.internalNote ?? "",
  };
}

const whole = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text.trim()) : null);

/** The plan's terms from the draft, or what is wrong with it. */
export function planTerms(
  draft: PlanDraft,
): { error: string } | { terms: Omit<CreateBenefitPlanInput, "idempotencyKey"> } {
  const name = draft.name.trim();
  if (!name) return { error: t("sales.plan.nameRequired") };
  const priceCents = parseCents(draft.price);
  if (!priceCents) return { error: t("sales.plan.priceInvalid") };
  // One line per service, or a single shared pool (no lines) for every chosen service.
  const split = draft.kind === "package" && draft.perService;
  const lines = split
    ? draft.serviceIds.map((id) => ({ serviceIds: [id], uses: whole(draft.lineUses[id] ?? "1") }))
    : [];
  if (lines.some((line) => !line.uses || line.uses > 1000))
    return { error: t("sales.plan.usesInvalid") };
  const includedUses = split
    ? lines.reduce((sum, line) => sum + (line.uses ?? 0), 0)
    : whole(draft.uses);
  if (includedUses === null || includedUses > 1000) return { error: t("sales.plan.usesInvalid") };
  const taxBasisPoints = draft.tax.trim() ? parseCents(draft.tax) : 0;
  if (taxBasisPoints === null || taxBasisPoints > 10000)
    return { error: t("sales.plan.taxInvalid") };
  if (draft.serviceIds.length === 0) return { error: t("sales.plan.servicesRequired") };
  let validityDays: number | null = null;
  let periodMonths: number | null = null;
  let discountBasisPoints = 0;
  if (draft.kind === "package") {
    if (includedUses < 1) return { error: t("sales.plan.usesInvalid") };
    if (draft.days.trim()) {
      validityDays = whole(draft.days);
      if (!validityDays || validityDays > 3650) return { error: t("sales.plan.daysInvalid") };
    }
  } else {
    periodMonths = whole(draft.months);
    if (!periodMonths || periodMonths > 12) return { error: t("sales.plan.monthsInvalid") };
    if (draft.unlimited) discountBasisPoints = 10000;
    else {
      const discount = draft.discount.trim() ? parseCents(draft.discount) : 0;
      if (discount === null || discount > 10000) return { error: t("sales.plan.discountInvalid") };
      discountBasisPoints = discount;
    }
    if (!includedUses && !discountBasisPoints) return { error: t("sales.plan.membershipEmpty") };
  }
  const terms = {
    name,
    description: draft.description.trim() || null,
    kind: draft.kind,
    priceCents,
    taxBasisPoints,
    includedUses,
    discountBasisPoints,
    serviceIds: draft.serviceIds,
    validityDays,
    periodMonths,
    active: draft.active,
    lines: lines.map((line) => ({ serviceIds: line.serviceIds, uses: line.uses ?? 0 })),
    internalNote: draft.note.trim() || null,
  };
  if (!benefitPlanTermsSchema.safeParse(terms).success)
    return { error: t("sales.plan.termsInvalid") };
  return { terms };
}

export function PlanEditor(props: { id?: string }) {
  const nav = useNav();
  const canEdit = () => permissions()?.editCatalog === true;
  const plans = resource(
    () => (props.id && canEdit() ? props.id : null),
    () => requireApi().passes.plans(true),
  );
  const plan = computed(() => plans()?.plans.find((p) => p.id === props.id) ?? null);
  const title = () => (props.id ? t("sales.plan.edit") : t("sales.plan.new"));

  return (
    <NavPage
      testID="plan-editor"
      headerTitle={<PageTitle>{title()}</PageTitle>}
      headerClass={PAGE_HEADER}
    >
      <Screen>
        <If when={permissions()} else={<Loading />}>
          <If
            when={canEdit()}
            else={<EmptyState title={t("sales.noAccess")} message={t("sales.plan.noAccess")} />}
          >
            <If when={props.id} else={<PlanForm plan={null} onSaved={() => nav.pop()} />}>
              <If
                when={plans()}
                else={
                  <If when={plans.error()} else={<Loading />}>
                    <ErrorState error={plans.error()} onRetry={plans.refetch} />
                  </If>
                }
              >
                <If when={plan()} else={<EmptyState title={t("sales.plan.notFound")} />}>
                  {(found) => (
                    <PlanForm
                      plan={found()}
                      onSaved={() => nav.pop()}
                      onConflict={() => void plans.refetch()}
                    />
                  )}
                </If>
              </If>
            </If>
          </If>
        </If>
      </Screen>
    </NavPage>
  );
}

function PlanForm(props: {
  plan: BenefitPlan | null;
  onSaved: () => void;
  onConflict?: () => void;
}) {
  const nav = useNav();
  const draft = signal<PlanDraft>(draftOf(props.plan));
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const services = resource(() => requireApi().admin.services.list());
  const choices = computed(() =>
    (services()?.services ?? []).filter(
      (s) => s.currency === "EUR" && (s.active || draft().serviceIds.includes(s.id)),
    ),
  );
  let key = newKey();
  let uncertain = false;

  function set<K extends keyof PlanDraft>(field: K) {
    return (value: PlanDraft[K]) => {
      draft.set({ ...draft(), [field]: value });
      if (!uncertain) key = newKey();
    };
  }
  function toggleService(id: string) {
    const chosen = draft().serviceIds;
    set("serviceIds")(chosen.includes(id) ? chosen.filter((s) => s !== id) : [...chosen, id]);
  }

  async function save() {
    if (busy()) return;
    const checked = planTerms(draft());
    if ("error" in checked) {
      Haptics.notification("error");
      return failure.set(checked.error);
    }
    busy.set(true);
    failure.set(null);
    try {
      if (!props.plan) {
        await requireApi().passes.createPlan({ ...checked.terms, idempotencyKey: key });
      } else {
        const { kind: _kind, ...change } = checked.terms;
        await requireApi().passes.updatePlan(props.plan.id, {
          ...change,
          version: props.plan.version,
        });
      }
      Haptics.notification("success");
      plansChanged();
      props.onSaved();
    } catch (error) {
      Haptics.notification("error");
      uncertain = !props.plan && (!(error instanceof ApiError) || error.status >= 500);
      failure.set(failureText(error));
      if (failureKind(error) === "conflict") props.onConflict?.();
    } finally {
      busy.set(false);
    }
  }

  const membership = () => draft().kind === "membership";

  return (
    <Scroll class="flex-1" contentClass="gap-4 p-4 pb-12" keyboardShouldPersistTaps="handled">
      <If when={props.plan}>
        <Message tone="info" text={t("sales.plan.soldKeepTerms")} />
      </If>
      <View class="gap-1.5">
        <Text class="text-sm font-medium text-foreground">{t("sales.plan.kind")}</Text>
        <If
          when={!props.plan}
          else={
            <Text class="text-base text-foreground">
              {membership() ? t("sales.passes.membership") : t("sales.passes.package")}
            </Text>
          }
        >
          <Segmented<Kind>
            options={[
              { value: "package", label: t("sales.passes.package") },
              { value: "membership", label: t("sales.passes.membership") },
            ]}
            value={draft().kind}
            onChange={set("kind")}
          />
        </If>
      </View>
      <Field
        testID="plan-name"
        label={t("sales.plan.name")}
        value={draft().name}
        onChange={set("name")}
        placeholder={t("sales.plan.namePlaceholder")}
        maxLength={160}
        disabled={busy()}
      />
      <Field
        testID="plan-description"
        label={t("sales.plan.description")}
        value={draft().description}
        onChange={set("description")}
        placeholder={t("sales.optional")}
        multiline
        maxLength={1000}
        disabled={busy()}
      />
      <Field
        testID="plan-price"
        label={membership() ? t("sales.plan.pricePerPeriod") : t("sales.plan.price")}
        value={draft().price}
        onChange={set("price")}
        placeholder="120,00"
        keyboardType="decimal-pad"
        maxLength={12}
        disabled={busy()}
      />
      <If when={!(!membership() && draft().perService)}>
        <Field
          testID="plan-uses"
          label={membership() ? t("sales.plan.usesPerPeriod") : t("sales.plan.uses")}
          hint={membership() ? t("sales.plan.usesMembershipHint") : undefined}
          value={draft().uses}
          onChange={set("uses")}
          keyboardType="number-pad"
          maxLength={4}
          disabled={busy()}
        />
      </If>
      <If
        when={membership()}
        else={
          <Field
            testID="plan-days"
            label={t("sales.plan.validityDays")}
            hint={t("sales.plan.validityHint")}
            value={draft().days}
            onChange={set("days")}
            placeholder={t("sales.plan.noExpiry")}
            keyboardType="number-pad"
            maxLength={4}
            disabled={busy()}
          />
        }
      >
        <Field
          testID="plan-months"
          label={t("sales.plan.months")}
          value={draft().months}
          onChange={set("months")}
          keyboardType="number-pad"
          maxLength={2}
          disabled={busy()}
        />
        <Toggle
          testID="plan-unlimited"
          label={t("sales.plan.unlimited")}
          hint={t("sales.plan.unlimitedHint")}
          checked={draft().unlimited}
          onChange={set("unlimited")}
          disabled={busy()}
        />
        <If when={!draft().unlimited}>
          <Field
            testID="plan-discount"
            label={t("sales.plan.discountLabel")}
            hint={t("sales.plan.discountHint")}
            value={draft().discount}
            onChange={set("discount")}
            keyboardType="decimal-pad"
            maxLength={6}
            disabled={busy()}
          />
        </If>
      </If>
      <Field
        testID="plan-tax"
        label={t("sales.plan.tax")}
        value={draft().tax}
        onChange={set("tax")}
        keyboardType="decimal-pad"
        maxLength={6}
        disabled={busy()}
      />
      <Toggle
        testID="plan-active"
        label={t("sales.plan.active")}
        hint={t("sales.plan.activeHint")}
        checked={draft().active}
        onChange={set("active")}
        disabled={busy()}
      />
      <Field
        testID="plan-note"
        label={t("sales.plan.internalNote")}
        hint={t("sales.plan.internalNoteHint")}
        value={draft().note}
        onChange={set("note")}
        placeholder={t("sales.optional")}
        multiline
        maxLength={1000}
        disabled={busy()}
      />

      <SectionTitle>{t("sales.plan.services")}</SectionTitle>
      <If
        when={!services.error()}
        else={<ErrorState error={services.error()} onRetry={services.refetch} />}
      >
        <If when={services()} else={<Loading />}>
          <If when={choices().length > 0} else={<EmptyState title={t("sales.plan.noServices")} />}>
            <Card>
              <Each of={choices()}>
                {(service, index) => (
                  <View>
                    <If when={index() > 0}>
                      <Divider />
                    </If>
                    <Row
                      testID={`plan-service-${service().id}`}
                      title={service().name}
                      subtitle={euros(service().priceCents)}
                      selected={draft().serviceIds.includes(service().id)}
                      onPress={busy() ? undefined : () => toggleService(service().id)}
                    />
                  </View>
                )}
              </Each>
            </Card>
          </If>
        </If>
      </If>
      <If when={!membership()}>
        <Toggle
          testID="plan-per-service"
          label={t("sales.plan.perService")}
          hint={t("sales.plan.perServiceHint")}
          checked={draft().perService}
          onChange={set("perService")}
          disabled={busy()}
        />
        <If when={draft().perService}>
          <Each of={choices().filter((s) => draft().serviceIds.includes(s.id))}>
            {(service) => (
              <Field
                testID={`plan-line-${service().id}`}
                label={t("sales.plan.serviceUses", { service: service().name })}
                value={draft().lineUses[service().id] ?? "1"}
                onChange={(value) =>
                  set("lineUses")({ ...draft().lineUses, [service().id]: value })
                }
                keyboardType="number-pad"
                maxLength={4}
                disabled={busy()}
              />
            )}
          </Each>
        </If>
      </If>

      <If when={failure()}>{(text) => <Message text={text()} />}</If>
      <FormActions
        testID="plan-save"
        label={props.plan ? t("sales.save") : t("sales.plan.create")}
        busy={busy()}
        onSave={() => void save()}
        onCancel={() => nav.pop()}
      />
    </Scroll>
  );
}
