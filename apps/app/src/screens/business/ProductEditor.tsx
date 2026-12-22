/**
 * A product of the inventory, new or to edit: name, codes, brand and category, prices, VAT, stock
 * thresholds and where it is kept. A new product may start with some stock. Edits send the version
 * shown, so a product changed meanwhile is reloaded instead of overwritten. Photos, package
 * contents and classifications stay on the web.
 */
import type { CreateProductInput, Product, UpdateProductInput } from "@sob/contracts";
import { signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";
import { failureText } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import { centsText, parseCents } from "../sales/shared";
import { Field, FormMessage, idempotencyKey, SheetActions, useSave } from "./parts";

/** What the form holds, as typed. */
export interface ProductDraft {
  name: string;
  sku: string;
  barcode: string;
  brand: string;
  category: string;
  description: string;
  price: string;
  cost: string;
  tax: string;
  unit: string;
  threshold: string;
  target: string;
  location: string;
  opening: string;
  resellable: boolean;
  active: boolean;
}

const percentText = (basisPoints: number) => centsText(basisPoints).replace(/,00$/, "");

export function productDraft(product: Product | null): ProductDraft {
  return {
    name: product?.name ?? "",
    sku: product?.sku ?? "",
    barcode: product?.barcode ?? "",
    brand: product?.brand ?? "",
    category: product?.category ?? "",
    description: product?.description ?? "",
    price: product ? centsText(product.priceCents) : "",
    cost:
      product?.costCents === null || product?.costCents === undefined
        ? ""
        : centsText(product.costCents),
    // Empty on a new product: the centre's default VAT for products applies.
    tax: product ? percentText(product.taxBasisPoints) : "",
    unit: product?.unitLabel ?? "",
    threshold: String(product?.lowStockThreshold ?? 0),
    target:
      product?.targetStock === null || product?.targetStock === undefined
        ? ""
        : String(product.targetStock),
    location: product?.storageLocation ?? "",
    opening: "0",
    resellable: product?.resellable ?? true,
    active: product?.active ?? true,
  };
}

const count = (text: string) => {
  const trimmed = text.trim();
  return /^\d{1,9}$/.test(trimmed) ? Number(trimmed) : null;
};
const optional = (text: string) => text.trim() || null;

/** The product's fields from the draft; throws a `FormMessage` saying what is wrong. */
export function productFields(draft: ProductDraft, options: { costs: boolean }) {
  const name = draft.name.trim();
  if (!name) throw new FormMessage(t("business.product.nameRequired"));
  const sku = draft.sku.trim().toUpperCase();
  if (sku && !/^[A-Z0-9][A-Z0-9._/-]{0,63}$/.test(sku))
    throw new FormMessage(t("business.product.skuInvalid"));
  const barcode = draft.barcode.trim();
  if (barcode && !/^[A-Za-z0-9._/-]{1,80}$/.test(barcode))
    throw new FormMessage(t("business.product.barcodeInvalid"));
  const priceCents = draft.price.trim() ? parseCents(draft.price) : 0;
  if (priceCents === null) throw new FormMessage(t("business.product.priceInvalid"));
  const costCents = draft.cost.trim() ? parseCents(draft.cost) : null;
  if (draft.cost.trim() && costCents === null)
    throw new FormMessage(t("business.product.costInvalid"));
  const taxBasisPoints = draft.tax.trim() ? parseCents(draft.tax) : null;
  if (draft.tax.trim() && (taxBasisPoints === null || taxBasisPoints > 10000))
    throw new FormMessage(t("business.product.taxInvalid"));
  const lowStockThreshold = count(draft.threshold || "0");
  if (lowStockThreshold === null) throw new FormMessage(t("business.product.countInvalid"));
  const targetStock = draft.target.trim() ? count(draft.target) : null;
  if (draft.target.trim() && targetStock === null)
    throw new FormMessage(t("business.product.countInvalid"));
  return {
    name,
    ...(sku ? { sku } : {}),
    barcode: barcode || null,
    brand: optional(draft.brand),
    category: optional(draft.category),
    description: optional(draft.description),
    priceCents,
    ...(options.costs ? { costCents } : {}),
    ...(taxBasisPoints === null ? {} : { taxBasisPoints }),
    ...(draft.unit.trim() ? { unitLabel: draft.unit.trim() } : {}),
    lowStockThreshold,
    targetStock,
    storageLocation: optional(draft.location),
    resellable: draft.resellable,
  };
}

/** The bottom-sheet form; `product` null creates one. */
export function ProductForm(props: {
  product: Product | null;
  onClose: () => void;
  onConflict: (text: string) => void;
  onSaved: (product: Product) => void;
}) {
  const draft = signal(productDraft(props.product));
  const costs = () => permissions()?.readCosts === true;
  // One key per opening: a retry after a lost answer creates the product once.
  const key = idempotencyKey();
  const save = useSave(failureText);
  const set =
    <K extends keyof ProductDraft>(field: K) =>
    (value: ProductDraft[K]) =>
      draft.set({ ...draft(), [field]: value });

  async function submit() {
    await save.run(async () => {
      const fields = productFields(draft(), { costs: costs() });
      try {
        const saved = props.product
          ? await requireApi().inventory.update(props.product.id, {
              ...fields,
              ...(fields.taxBasisPoints === undefined
                ? { taxBasisPoints: props.product.taxBasisPoints }
                : {}),
              active: draft().active,
              version: props.product.version,
            } as UpdateProductInput)
          : await requireApi().inventory.create({
              ...fields,
              openingStock: count(draft().opening || "0") ?? 0,
              idempotencyKey: key,
            } as CreateProductInput);
        props.onSaved(saved);
      } catch (error) {
        if (failureKind(error) === "conflict") {
          Haptics.notification("error");
          props.onConflict(t("business.product.changed"));
          return false;
        }
        throw error;
      }
      return true;
    });
  }

  return (
    <View class="gap-4">
      <Field
        testID="product-name"
        label={t("business.product.name")}
        value={draft().name}
        onChange={set("name")}
        maxLength={160}
        autoCapitalize="sentences"
      />
      <View class="flex-row gap-3">
        <View class="flex-1">
          <Field
            testID="product-price"
            label={t("business.product.price")}
            value={draft().price}
            onChange={set("price")}
            keyboardType="decimal-pad"
          />
        </View>
        <View class="flex-1">
          <Field
            testID="product-tax"
            label={t("business.product.tax")}
            value={draft().tax}
            onChange={set("tax")}
            keyboardType="decimal-pad"
            placeholder={props.product ? undefined : t("business.product.taxDefault")}
          />
        </View>
      </View>
      <If when={costs()}>
        <Field
          testID="product-cost"
          label={t("business.product.cost")}
          value={draft().cost}
          onChange={set("cost")}
          keyboardType="decimal-pad"
          hint={t("business.product.costHint")}
        />
      </If>
      <View class="flex-row gap-3">
        <View class="flex-1">
          <Field
            testID="product-sku"
            label={t("business.product.sku")}
            value={draft().sku}
            onChange={set("sku")}
            autoCapitalize="none"
            hint={props.product ? undefined : t("business.product.skuHint")}
          />
        </View>
        <View class="flex-1">
          <Field
            testID="product-barcode"
            label={t("business.product.barcode")}
            value={draft().barcode}
            onChange={set("barcode")}
            autoCapitalize="none"
          />
        </View>
      </View>
      <View class="flex-row gap-3">
        <View class="flex-1">
          <Field
            testID="product-brand"
            label={t("business.product.brand")}
            value={draft().brand}
            onChange={set("brand")}
            maxLength={100}
          />
        </View>
        <View class="flex-1">
          <Field
            testID="product-category"
            label={t("business.product.category")}
            value={draft().category}
            onChange={set("category")}
            maxLength={100}
          />
        </View>
      </View>
      <View class="flex-row gap-3">
        <View class="flex-1">
          <Field
            testID="product-threshold"
            label={t("business.product.threshold")}
            value={draft().threshold}
            onChange={set("threshold")}
            keyboardType="number-pad"
          />
        </View>
        <View class="flex-1">
          <Field
            testID="product-target"
            label={t("business.product.target")}
            value={draft().target}
            onChange={set("target")}
            keyboardType="number-pad"
          />
        </View>
      </View>
      <If when={!props.product}>
        <Field
          testID="product-opening"
          label={t("business.product.opening")}
          value={draft().opening}
          onChange={set("opening")}
          keyboardType="number-pad"
        />
      </If>
      <View class="flex-row gap-3">
        <View class="flex-1">
          <Field
            testID="product-unit"
            label={t("business.product.unit")}
            value={draft().unit}
            onChange={set("unit")}
            maxLength={20}
            placeholder={t("business.product.unitDefault")}
          />
        </View>
        <View class="flex-1">
          <Field
            testID="product-location"
            label={t("business.product.location")}
            value={draft().location}
            onChange={set("location")}
            maxLength={80}
          />
        </View>
      </View>
      <Field
        testID="product-description"
        label={t("business.product.description")}
        value={draft().description}
        onChange={set("description")}
        multiline
        maxLength={1000}
        autoCapitalize="sentences"
      />
      <Toggle
        testID="product-resellable"
        label={t("business.product.resellable")}
        hint={t("business.product.resellableHint")}
        checked={draft().resellable}
        onChange={set("resellable")}
      />
      <If when={props.product}>
        <Toggle
          testID="product-active"
          label={t("business.product.active")}
          hint={t("business.product.activeHint")}
          checked={draft().active}
          onChange={set("active")}
        />
      </If>
      <Text class="text-xs text-muted-foreground">{t("business.product.webOnly")}</Text>
      <SheetActions
        testID="product-save"
        saveLabel={props.product ? t("business.save") : t("business.product.create")}
        busy={save.busy()}
        failure={save.failure()}
        onSave={() => void submit()}
        onCancel={props.onClose}
      />
    </View>
  );
}
