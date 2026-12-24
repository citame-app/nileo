import { ApiError } from "@sob/api-client";
import {
  type AdminClient,
  type Product,
  type StockMovementInput,
  type StockMovementReasonCode,
  stockMovementInputSchema,
  stockMovementReasonCodeSchema,
} from "@sob/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { adminStaffQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import { useDebounced } from "../use-debounced";
import { movementReasonText } from "./product-insights";

const kinds = ["receive", "consume", "count"] as const;

function readMovement(key: string): StockMovementInput | null {
  const saved = window.sessionStorage.getItem(key);
  return saved === null ? null : stockMovementInputSchema.parse(JSON.parse(saved));
}

function clearMovement(key: string, command: StockMovementInput) {
  if (JSON.stringify(readMovement(key)) === JSON.stringify(command)) {
    window.sessionStorage.removeItem(key);
  }
}

export function StockAdjustment({
  product,
  userId,
  location,
  onSaved,
}: {
  product: Product;
  userId?: string;
  location?: { id: string; name: string; onHand: number; reserved: number };
  onSaved: (product: Product) => void | Promise<void>;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const online = useOnline();
  const heading = useId();
  const key = userId
    ? `citame:stock:${encodeURIComponent(userId)}:${product.id}${location ? `:${location.id}` : ""}`
    : undefined;
  const [stored, setStored] = useState(() => {
    try {
      return { command: key ? readMovement(key) : null, failed: false };
    } catch {
      return { command: null, failed: true };
    }
  });
  const [kind, setKind] = useState<StockMovementInput["kind"]>("receive");
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [reasonCode, setReasonCode] = useState<StockMovementReasonCode | "">("");
  const [staffId, setStaffId] = useState("");
  const [client, setClient] = useState<AdminClient | null>(null);
  const staff = useQuery(adminStaffQuery);
  const [lotCode, setLotCode] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [invalid, setInvalid] = useState<"quantity" | "reason">();
  const busy = useRef(false);
  const save = useMutation({
    mutationFn: async (command: StockMovementInput) => {
      if (!key || command.actorUserId !== userId)
        throw new Error("Stock movement account could not be verified");
      const result = await api().inventory.move(product.id, command);
      if (
        result.id !== product.id ||
        result.inventoryGeneration !== command.generation ||
        result.version <= command.version
      )
        throw new Error("Unexpected stock movement result");
      clearMovement(key, command);
      return result;
    },
    onSuccess: async (result) => {
      setStored({ command: null, failed: false });
      setQuantity("");
      setReason("");
      setReasonCode("");
      setStaffId("");
      setClient(null);
      setLotCode("");
      setExpiresOn("");
      toast.success(t("inventory.saved"));
      await onSaved(result);
    },
    onSettled: () => {
      busy.current = false;
    },
  });
  const rejection =
    save.error instanceof ApiError &&
    save.error.status === 409 &&
    ["version_conflict", "invalid_state", "sync_generation_changed"].includes(save.error.code)
      ? save.error.code
      : null;
  const review = useMutation({
    mutationFn: async (command: StockMovementInput | null) => {
      const current = await api().inventory.get(product.id);
      if (
        current.id !== product.id ||
        !current.inventoryGeneration ||
        (rejection === "sync_generation_changed" &&
          current.inventoryGeneration === command?.generation)
      )
        throw new Error("Unable to verify current stock");
      if (rejection === "sync_generation_changed") {
        const history = await api().inventory.movements(product.id, 1);
        if (history.inventoryGeneration !== current.inventoryGeneration)
          throw new Error("Stock history changed while reviewing");
        const balance = location
          ? await api().inventory.warehouseStock({
              warehouseId: location.id,
              productId: product.id,
            })
          : null;
        if (
          balance &&
          (balance.generation !== current.inventoryGeneration ||
            balance.products[0]?.version !== current.version)
        )
          throw new Error("Stock changed while reviewing");
        return {
          current,
          history,
          onHand:
            balance?.products[0]?.onHand ?? current.stockOnHand - (current.stockAllocated ?? 0),
          reserved: location ? 0 : current.stockReserved,
        };
      }
      if (key && command) clearMovement(key, command);
      return { current, history: null };
    },
    onSuccess: async ({ current, history }) => {
      if (history) return;
      setStored({ command: null, failed: false });
      setQuantity("");
      setReason("");
      save.reset();
      await onSaved(current);
    },
    onSettled: () => {
      busy.current = false;
    },
  });
  const command = stored.command;
  const submitting = save.isPending || review.isPending;
  const needsReview = rejection !== null || (!product.inventoryGeneration && !command);
  const restored = review.data?.history ? review.data : undefined;
  const typedReason = Boolean(command ? command.reasonCode : reasonCode);
  return (
    <form
      method="post"
      aria-labelledby={heading}
      className="grid gap-4 rounded-xl border border-line bg-surface p-4 sm:grid-cols-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy.current || submitting || !online || !key || stored.failed || needsReview) return;
        try {
          let pending = readMovement(key);
          if (pending && (!command || pending.idempotencyKey !== command.idempotencyKey)) {
            setStored({ command: pending, failed: false });
            return;
          }
          if (!pending && command) {
            // A previous view may have acknowledged it while this form was opening.
            // Reusing the exact command safely returns its original result.
            pending = command;
            window.sessionStorage.setItem(key, JSON.stringify(pending));
          } else if (!pending) {
            const parsed = stockMovementInputSchema.safeParse({
              kind,
              ...(location
                ? { warehouseId: location.id }
                : kind === "count" && product.stockAllocated
                  ? { warehouseId: "main" }
                  : {}),
              quantity: /^\d+$/.test(quantity.trim()) ? Number(quantity) : undefined,
              reason,
              ...(reasonCode ? { reasonCode } : {}),
              ...(kind === "consume" && staffId ? { staffId } : {}),
              ...(kind === "consume" && client ? { clientId: client.id } : {}),
              ...(kind === "receive" && (lotCode.trim() || expiresOn)
                ? { lot: { code: lotCode.trim() || null, expiresOn: expiresOn || null } }
                : {}),
              version: product.version,
              generation: product.inventoryGeneration,
              actorUserId: userId,
              idempotencyKey: crypto.randomUUID(),
            });
            if (!parsed.success) {
              const field = parsed.error.issues[0]?.path[0] === "reason" ? "reason" : "quantity";
              setInvalid(field);
              const control = event.currentTarget.elements.namedItem(field);
              if (control instanceof HTMLInputElement) control.focus();
              return;
            }
            pending = parsed.data;
            window.sessionStorage.setItem(key, JSON.stringify(pending));
          }
          setStored({ command: pending, failed: false });
          busy.current = true;
          save.mutate(pending);
        } catch {
          setStored({ command, failed: true });
        }
      }}
    >
      <h3 id={heading} className="font-semibold sm:col-span-2">
        {t("inventory.movement")}
      </h3>
      <p className="text-sm text-muted sm:col-span-2">
        {(location?.name || product.stockAllocated) && (
          <>{location?.name ?? t("inventory.warehouse.main")} · </>
        )}
        {t("inventory.onHand", {
          count: location?.onHand ?? product.stockOnHand - (product.stockAllocated ?? 0),
        })}{" "}
        · {t("inventory.reserved", { count: location?.reserved ?? product.stockReserved })}
      </p>
      <SelectField
        name="kind"
        label={t("inventory.movement")}
        value={command?.kind ?? kind}
        options={kinds.map((value) => ({ value, label: t(`inventory.${value}`) }))}
        onChange={(value) => {
          setKind(value as StockMovementInput["kind"]);
          setInvalid(undefined);
        }}
        disabled={Boolean(command) || submitting}
      />
      <TextField
        name="quantity"
        label={t("inventory.quantity")}
        value={command ? String(command.quantity) : quantity}
        inputMode="numeric"
        required
        disabled={Boolean(command) || submitting}
        error={invalid === "quantity" ? t("inventory.movementQuantityError") : undefined}
        onChange={(event) => {
          setQuantity(event.target.value);
          setInvalid(undefined);
        }}
      />
      <SelectField
        name="reasonCode"
        label={t("inventory.movementReasonCode")}
        value={command ? (command.reasonCode ?? "") : reasonCode}
        options={[
          { value: "", label: t("inventory.reasonCode.none") },
          ...stockMovementReasonCodeSchema.options.map((value) => ({
            value,
            label: t(`inventory.reasonCode.${value}`),
          })),
        ]}
        onChange={(value) => {
          setReasonCode(value ? stockMovementReasonCodeSchema.parse(value) : "");
          setInvalid(undefined);
        }}
        disabled={Boolean(command) || submitting}
      />
      <TextField
        name="reason"
        label={t(typedReason ? "inventory.quick.note" : "inventory.reason")}
        value={command?.reason ?? reason}
        required={!typedReason}
        minLength={typedReason ? undefined : 3}
        maxLength={300}
        disabled={Boolean(command) || submitting}
        error={invalid === "reason" ? t("inventory.movementReasonError") : undefined}
        onChange={(event) => {
          setReason(event.target.value);
          setInvalid(undefined);
        }}
      />
      {(command?.kind ?? kind) === "consume" && (
        <>
          <SelectField
            name="staffId"
            label={t("inventory.movementStaff")}
            value={command?.kind === "consume" ? (command.staffId ?? "") : staffId}
            options={[
              { value: "", label: t("inventory.movementNoStaff") },
              ...(staff.data ?? [])
                .filter((member) => member.active || member.id === staffId)
                .map((member) => ({ value: member.id, label: member.displayName })),
            ]}
            onChange={setStaffId}
            disabled={Boolean(command) || submitting}
          />
          <UsageClient
            client={client}
            onChange={setClient}
            disabled={Boolean(command) || submitting}
          />
        </>
      )}
      {(command?.kind ?? kind) === "receive" && (
        <>
          <TextField
            name="lot"
            label={t("inventory.lot.code")}
            value={command?.kind === "receive" ? (command.lot?.code ?? "") : lotCode}
            maxLength={40}
            disabled={Boolean(command) || submitting}
            onChange={(event) => setLotCode(event.target.value)}
          />
          <TextField
            name="expiresOn"
            type="date"
            label={t("inventory.lot.expiresOn")}
            value={command?.kind === "receive" ? (command.lot?.expiresOn ?? "") : expiresOn}
            disabled={Boolean(command) || submitting}
            onChange={(event) => setExpiresOn(event.target.value)}
          />
        </>
      )}
      {stored.failed || !key ? (
        <p role="alert" className="sm:col-span-2">
          {t("inventory.movementStorage")}
        </p>
      ) : review.isError ? (
        <p role="alert" className="sm:col-span-2">
          {t("inventory.error")}
        </p>
      ) : needsReview ? (
        <p role="alert" className="sm:col-span-2">
          {t(
            rejection === "sync_generation_changed"
              ? "inventory.movementRestored"
              : "inventory.movementRefresh",
          )}
        </p>
      ) : command ? (
        <p role="status" className="sm:col-span-2">
          {t(submitting ? "inventory.movementSending" : "inventory.movementPending")}
        </p>
      ) : null}
      {restored?.history && (
        <section className="space-y-2 sm:col-span-2">
          <h4 className="font-semibold">{t("inventory.movementCurrentHistory")}</h4>
          <p>
            {t("inventory.onHand", { count: restored.onHand })} ·{" "}
            {t("inventory.reserved", { count: restored.reserved })}
          </p>
          {restored.history.movements.length ? (
            <ul className="max-h-44 space-y-1 overflow-y-auto">
              {restored.history.movements.map((movement) => (
                <li key={movement.id}>
                  {movement.quantityDelta} · {movementReasonText(t, movement.reason)}
                </li>
              ))}
            </ul>
          ) : (
            <p>{t("pos.noMovements")}</p>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={!online || !command || stored.failed}
            onClick={() => {
              if (!command || !key || busy.current) return;
              try {
                clearMovement(key, command);
                setStored({ command: null, failed: false });
                save.reset();
                review.reset();
                void onSaved(restored.current);
              } catch {
                setStored({ command, failed: true });
              }
            }}
          >
            {t("inventory.movementDiscard")}
          </Button>
        </section>
      )}
      {needsReview ? (
        <Button
          type="button"
          disabled={submitting || !online || stored.failed}
          onClick={() => {
            if (busy.current) return;
            busy.current = true;
            review.mutate(command);
          }}
        >
          {t("inventory.movementReview")}
        </Button>
      ) : (
        <Button type="submit" disabled={submitting || !online || !key || stored.failed}>
          {t(command ? "inventory.movementRetry" : "inventory.record")}
        </Button>
      )}
    </form>
  );
}

/** Optional client a salon use was for: search by name, phone or email, then pick. */
function UsageClient({
  client,
  onChange,
  disabled,
}: {
  client: AdminClient | null;
  onChange: (client: AdminClient | null) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const term = useDebounced(search.trim(), 200);
  const results = useQuery({
    queryKey: ["admin", "clients", "stock-usage", term],
    queryFn: () =>
      api().admin.clients.list({ search: term, pageSize: 8, sort: "name", order: "asc" }),
    enabled: term.length > 1 && !client,
  });
  if (client)
    return (
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t("inventory.movementClient")}</p>
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 break-words">{client.name}</span>
          <Button type="button" variant="ghost" disabled={disabled} onClick={() => onChange(null)}>
            {t("inventory.movementClientClear")}
          </Button>
        </div>
      </div>
    );
  return (
    <div className="space-y-2">
      <TextField
        type="search"
        label={t("inventory.movementClient")}
        placeholder={t("inventory.movementClientSearch")}
        value={search}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => setSearch(event.target.value)}
      />
      {results.data && results.data.clients.length > 0 && (
        <ul className="divide-y divide-line rounded-md border border-line">
          {results.data.clients.map((row) => (
            <li key={row.id}>
              <button
                type="button"
                className="w-full px-3 py-2 text-left hover:bg-sunken"
                onClick={() => {
                  onChange(row);
                  setSearch("");
                }}
              >
                {row.name}
                {(row.phone ?? row.email) && (
                  <span className="block text-sm text-muted">{row.phone ?? row.email}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
