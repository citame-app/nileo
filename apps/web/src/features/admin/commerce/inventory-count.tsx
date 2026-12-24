import { stockTakesKey } from "@sob/api-client";
import type { StockTake, StockTakeSummary } from "@sob/contracts";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { SelectField, TextAreaField } from "~/components/ui/select-field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateWithYear, formatMoney, localDateOf } from "~/lib/format";
import { useInventoryLiveRevision } from "../calendar/live-provider";
import { UnsavedGuard } from "../unsaved-guard";
import { useDebounced } from "../use-debounced";
import {
  type CountedLine,
  countLineState,
  draftChanged,
  draftCommand,
  lineFromBalance,
  linesFromDraft,
  summarizeCount,
} from "./stock-count";

const PAGE_SIZE = 50;

/**
 * Stock counts kept as numbered documents. A draft holds what was counted so far and can be
 * continued from any device; finishing records the differences as count movements.
 */
export function InventoryCount({
  readCosts,
  onEditingChange,
}: {
  readCosts: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  if (open)
    return (
      <StockTakeDocument
        id={open}
        readCosts={readCosts}
        onClose={() => setOpen(null)}
        onEditingChange={onEditingChange}
      />
    );
  return (
    <StockTakeList
      creating={creating}
      onCreating={setCreating}
      onOpen={(id) => {
        setCreating(false);
        setOpen(id);
      }}
      readCosts={readCosts}
    />
  );
}

function StockTakeList({
  creating,
  onCreating,
  onOpen,
  readCosts,
}: {
  creating: boolean;
  onCreating: (creating: boolean) => void;
  onOpen: (id: string) => void;
  readCosts: boolean;
}) {
  const { t, locale } = useI18n();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const term = useDebounced(search.trim(), 200);
  const list = useQuery({
    queryKey: [...stockTakesKey, "list", { search: term, page }],
    queryFn: ({ signal }) => api().inventory.stockTakes({ search: term, page }, signal),
    placeholderData: keepPreviousData,
  });
  const pageSize = list.data?.pagination.pageSize ?? 20;
  const pages = Math.max(1, Math.ceil((list.data?.pagination.total ?? 0) / pageSize));
  return (
    <section aria-labelledby="stock-takes" className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="stock-takes" className="text-heading">
            {t("inventory.count.title")}
          </h2>
          <p className="max-w-prose text-sm text-muted">{t("inventory.count.lead")}</p>
        </div>
        {!creating && <Button onClick={() => onCreating(true)}>{t("inventory.count.new")}</Button>}
      </div>
      {creating && <NewStockTake onCancel={() => onCreating(false)} onCreated={onOpen} />}
      <TextField
        label={t("inventory.count.searchDocuments")}
        type="search"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setPage(1);
        }}
      />
      {list.isError ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : list.isPending ? (
        <Skeleton className="h-40" />
      ) : list.data.stockTakes.length === 0 ? (
        <p className="text-muted">{t("inventory.count.none")}</p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
          {list.data.stockTakes.map((row) => (
            <li key={row.id}>
              <button
                type="button"
                onClick={() => onOpen(row.id)}
                className="flex w-full flex-wrap items-center justify-between gap-3 p-4 text-left hover:bg-sunken"
              >
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 font-medium">
                    {t("inventory.count.number", { number: row.number })}
                    {row.status === "draft" && (
                      <Badge tone="warning">{t("inventory.count.draft")}</Badge>
                    )}
                  </p>
                  <p className="text-sm text-muted">
                    {[
                      formatDateWithYear(row.countedOn, locale),
                      row.warehouseName ?? t("inventory.warehouse.main"),
                      t("inventory.count.products", { count: row.lineCount }),
                      row.updatedByName,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  {row.note && <p className="text-sm text-muted">{row.note}</p>}
                </div>
                {row.status === "draft" ? (
                  <span className="text-sm font-medium text-accent">
                    {t("inventory.count.continue")}
                  </span>
                ) : (
                  <DifferenceSummary row={row} readCosts={readCosts} />
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
      <Pager page={page} pages={pages} onPage={setPage} />
    </section>
  );
}

function Pager({
  page,
  pages,
  onPage,
}: {
  page: number;
  pages: number;
  onPage: (page: number) => void;
}) {
  const { t } = useI18n();
  if (pages <= 1) return null;
  return (
    <div className="flex items-center justify-between gap-3">
      <Button variant="secondary" disabled={page === 1} onClick={() => onPage(page - 1)}>
        {t("inventory.count.previous")}
      </Button>
      <span className="text-sm text-muted">{t("inventory.count.page", { page, pages })}</span>
      <Button variant="secondary" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        {t("inventory.count.next")}
      </Button>
    </div>
  );
}

function DifferenceSummary({ row, readCosts }: { row: StockTakeSummary; readCosts: boolean }) {
  const { t, locale } = useI18n();
  if (row.status !== "finished" || row.differenceUnits === null) return null;
  return (
    <div className="text-right text-sm tabular-nums">
      <p>{t("inventory.count.differenceUnits", { units: signed(row.differenceUnits) })}</p>
      {readCosts && typeof row.differenceCostCents === "number" && (
        <p className="text-muted">
          {t("inventory.count.differenceValue", {
            value: formatMoney(row.differenceCostCents, "EUR", locale),
          })}
        </p>
      )}
    </div>
  );
}

function NewStockTake({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: (id: string) => void;
}) {
  const { t, timeZone } = useI18n();
  const online = useOnline();
  const cache = useQueryClient();
  const liveRevision = useInventoryLiveRevision();
  const [warehouseId, setWarehouseId] = useState("main");
  const [countedOn, setCountedOn] = useState(() => localDateOf(new Date().toISOString(), timeZone));
  const [includeEmpty, setIncludeEmpty] = useState(false);
  const [note, setNote] = useState("");
  const warehouses = useQuery({
    queryKey: ["inventory", "warehouses", liveRevision],
    queryFn: () => api().inventory.warehouses(),
  });
  const create = useMutation({
    mutationFn: async () => {
      const generation = warehouses.data?.generation;
      if (!generation) throw new Error("Inventory could not be reviewed");
      const saved = await api().inventory.saveStockTake(crypto.randomUUID(), {
        warehouseId,
        countedOn,
        includeEmpty,
        note: note.trim() || null,
        version: 0,
        generation,
        lines: [],
      });
      cache.setQueryData([...stockTakesKey, "document", saved.id], saved);
      void cache.invalidateQueries({ queryKey: [...stockTakesKey, "list"] });
      return saved.id;
    },
    onSuccess: onCreated,
  });
  const locations = warehouses.data?.warehouses.filter((row) => row.active) ?? [];
  const checkbox = useId();
  return (
    <form
      className="space-y-4 rounded-xl border border-line bg-surface p-5"
      onSubmit={(event) => {
        event.preventDefault();
        create.mutate();
      }}
    >
      <p className="font-medium">{t("inventory.count.new")}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          label={t("inventory.count.warehouse")}
          value={warehouseId}
          options={locations.map((row) => ({
            value: row.id ?? "main",
            label: row.name ?? t("inventory.warehouse.main"),
          }))}
          onChange={setWarehouseId}
        />
        <TextField
          label={t("inventory.count.date")}
          type="date"
          required
          value={countedOn}
          onChange={(event) => setCountedOn(event.target.value)}
        />
      </div>
      <div className="flex items-center gap-2 text-sm">
        <Checkbox
          id={checkbox}
          checked={includeEmpty}
          onChange={(event) => setIncludeEmpty(event.target.checked)}
        />
        <label htmlFor={checkbox}>{t("inventory.count.includeEmpty")}</label>
      </div>
      <TextAreaField
        label={t("inventory.count.note")}
        value={note}
        maxLength={500}
        rows={2}
        onChange={(event) => setNote(event.target.value)}
      />
      {create.isError && <ErrorState error={create.error} />}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={!online || create.isPending || !warehouses.data}>
          {t("inventory.count.start")}
        </Button>
        <Button variant="ghost" disabled={create.isPending} onClick={onCancel}>
          {t("inventory.count.cancel")}
        </Button>
      </div>
    </form>
  );
}

function StockTakeDocument({
  id,
  readCosts,
  onClose,
  onEditingChange,
}: {
  id: string;
  readCosts: boolean;
  onClose: () => void;
  onEditingChange: (editing: boolean) => void;
}) {
  const { t } = useI18n();
  const document = useQuery({
    queryKey: [...stockTakesKey, "document", id],
    queryFn: ({ signal }) => api().inventory.stockTake(id, signal),
  });
  const back = (
    <Button variant="ghost" onClick={onClose}>
      {t("inventory.count.back")}
    </Button>
  );
  if (document.isPending) return <Skeleton className="h-40" />;
  if (document.isError)
    return (
      <div className="space-y-3">
        {back}
        <ErrorState error={document.error} onRetry={() => void document.refetch()} />
      </div>
    );
  if (document.data.status === "finished")
    return <FinishedStockTake document={document.data} readCosts={readCosts} back={back} />;
  return (
    <DraftStockTake
      key={document.data.version}
      document={document.data}
      onClose={onClose}
      onEditingChange={onEditingChange}
    />
  );
}

function DocumentHeading({
  document,
  children,
}: {
  document: StockTake;
  children?: React.ReactNode;
}) {
  const { t, locale } = useI18n();
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 id="stock-take-title" className="flex flex-wrap items-center gap-2 text-heading">
          {t("inventory.count.number", { number: document.number })}
          {document.status === "draft" && (
            <Badge tone="warning">{t("inventory.count.draft")}</Badge>
          )}
        </h2>
        <p className="text-sm text-muted">
          {[
            formatDateWithYear(document.countedOn, locale),
            document.warehouseName ?? t("inventory.warehouse.main"),
            document.updatedByName,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        {document.note && <p className="text-sm">{document.note}</p>}
      </div>
      {children}
    </div>
  );
}

function FinishedStockTake({
  document,
  readCosts,
  back,
}: {
  document: StockTake;
  readCosts: boolean;
  back: React.ReactNode;
}) {
  const { t, locale } = useI18n();
  return (
    <section aria-labelledby="stock-take-title" className="space-y-4">
      {back}
      <DocumentHeading document={document}>
        <DifferenceSummary row={document} readCosts={readCosts} />
      </DocumentHeading>
      {readCosts && (document.productsMissingCost ?? 0) > 0 && (
        <p className="text-sm text-muted">
          {t("inventory.count.missingCost", { count: document.productsMissingCost ?? 0 })}
        </p>
      )}
      <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
        {document.lines.map((line) => {
          const delta = line.quantityDelta ?? 0;
          return (
            <li key={line.productId} className="flex flex-wrap items-center gap-4 p-3">
              <CountPhoto
                productId={line.productId}
                name={line.name}
                photoVersion={line.photoVersion}
              />
              <div className="min-w-0 flex-1">
                <p className="font-medium">{line.name}</p>
                <p className="text-sm text-muted">
                  {line.sku} ·{" "}
                  {t("inventory.count.countedLine", {
                    counted: line.counted,
                    expected: line.expected,
                    recorded: line.recordedQuantity ?? line.counted,
                  })}
                </p>
              </div>
              <div className="text-right text-sm tabular-nums">
                <p>
                  {delta === 0
                    ? t("inventory.count.matches")
                    : t("inventory.count.difference", { delta: signed(delta) })}
                </p>
                {readCosts && typeof line.unitCostCents === "number" && delta !== 0 && (
                  <p className="text-muted">
                    {formatMoney(delta * line.unitCostCents, "EUR", locale)}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function DraftStockTake({
  document,
  onClose,
  onEditingChange,
}: {
  document: StockTake;
  onClose: () => void;
  onEditingChange: (editing: boolean) => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const online = useOnline();
  const cache = useQueryClient();
  const liveRevision = useInventoryLiveRevision();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [lines, setLines] = useState(() => linesFromDraft(document));
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const term = useDebounced(search.trim(), 200);
  const dirty = useMemo(() => draftChanged(document, lines), [document, lines]);
  useEffect(() => {
    onEditingChange(dirty);
    return () => onEditingChange(false);
  }, [dirty, onEditingChange]);
  const summary = useMemo(() => summarizeCount(lines.values()), [lines]);
  const query = {
    warehouseId: document.warehouseId ?? "main",
    search: term,
    page,
    pageSize: PAGE_SIZE,
    activeOnly: "1" as const,
    ...(document.includeEmpty ? { includeEmpty: "1" as const } : {}),
  };
  const stock = useQuery({
    queryKey: ["inventory", "warehouse-stock", query, liveRevision],
    queryFn: () => api().inventory.warehouseStock(query),
    placeholderData: keepPreviousData,
  });

  async function saveDraft(): Promise<StockTake> {
    const command = draftCommand(document, lines.values());
    if (!command) throw new Error("Some counted lines are not valid");
    const saved = await api().inventory.saveStockTake(document.id, command);
    void cache.invalidateQueries({ queryKey: [...stockTakesKey, "list"] });
    return saved;
  }
  const save = useMutation({
    mutationFn: saveDraft,
    onSuccess: (saved) => {
      cache.setQueryData([...stockTakesKey, "document", document.id], saved);
      toast.success(t("inventory.count.draftSaved"));
    },
  });
  const finish = useMutation({
    mutationFn: async () => {
      const saved = dirty ? await saveDraft() : document;
      return api().inventory.finishStockTake(document.id, {
        version: saved.version,
        generation: saved.generation,
      });
    },
    onSuccess: async (finished) => {
      setConfirmFinish(false);
      cache.setQueryData([...stockTakesKey, "document", document.id], finished);
      toast.success(t("inventory.count.finished"));
      await cache.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: () => setConfirmFinish(false),
  });
  const remove = useMutation({
    mutationFn: () =>
      api().inventory.deleteStockTake(document.id, {
        version: document.version,
        generation: document.generation,
      }),
    onSuccess: async () => {
      setConfirmDelete(false);
      onEditingChange(false);
      await cache.invalidateQueries({ queryKey: [...stockTakesKey, "list"] });
      toast.success(t("inventory.count.deleted"));
      onClose();
    },
    onError: () => setConfirmDelete(false),
  });

  function record(next: CountedLine) {
    setLines((current) => {
      const updated = new Map(current);
      if (next.counted.trim() === "") updated.delete(next.productId);
      else updated.set(next.productId, next);
      return updated;
    });
  }

  const rows = stock.data?.products ?? [];
  const pages = Math.max(1, Math.ceil((stock.data?.pagination.total ?? 0) / PAGE_SIZE));
  const busy = save.isPending || finish.isPending || remove.isPending;
  const valid = summary.invalid === 0;
  const error = save.error ?? finish.error ?? remove.error;
  return (
    <section aria-labelledby="stock-take-title" className="space-y-5">
      <UnsavedGuard dirty={dirty || busy} />
      <DocumentHeading document={document}>
        <Button variant="ghost" disabled={busy || dirty} onClick={onClose}>
          {t("inventory.count.back")}
        </Button>
      </DocumentHeading>
      <TextField
        label={t("inventory.count.search")}
        type="search"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setPage(1);
        }}
      />
      {stock.isError ? (
        <ErrorState error={stock.error} onRetry={() => void stock.refetch()} />
      ) : stock.isPending ? (
        <Skeleton className="h-40" />
      ) : rows.length === 0 ? (
        <p className="text-muted">{t("inventory.count.empty")}</p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
          {rows.map((row) => {
            const saved = lines.get(row.productId);
            // A line keeps the units expected when it was first counted; reservations are current.
            const line = saved ? { ...saved, reserved: row.reserved } : lineFromBalance(row, "");
            return (
              <CountRow
                key={row.productId}
                line={line}
                movedTo={saved && saved.expected !== row.onHand ? row.onHand : undefined}
                disabled={busy}
                onChange={(counted) => record({ ...line, counted })}
              />
            );
          })}
        </ul>
      )}
      <Pager page={page} pages={pages} onPage={setPage} />
      <div className="space-y-3 rounded-xl border border-line bg-surface p-4">
        <p aria-live="polite" className="text-sm">
          {t("inventory.count.summary", {
            counted: summary.counted,
            differences: summary.differences,
          })}
        </p>
        {error && <ErrorState error={error} />}
        <div className="flex flex-wrap gap-3">
          <Button
            disabled={!online || busy || !valid || summary.counted === 0}
            onClick={() => setConfirmFinish(true)}
          >
            {t("inventory.count.finish")}
          </Button>
          <Button
            variant="secondary"
            disabled={!online || busy || !valid || !dirty}
            onClick={() => save.mutate()}
          >
            {save.isPending ? t("inventory.count.saving") : t("inventory.count.saveDraft")}
          </Button>
          <Button variant="ghost" disabled={!online || busy} onClick={() => setConfirmDelete(true)}>
            {t("inventory.count.delete")}
          </Button>
        </div>
      </div>
      <ConfirmDialog
        open={confirmFinish}
        onOpenChange={setConfirmFinish}
        onConfirm={() => finish.mutate()}
        title={t("inventory.count.finishTitle")}
        description={t("inventory.count.finishDescription", {
          counted: summary.counted,
          differences: summary.differences,
        })}
        confirmLabel={t("inventory.count.finish")}
        cancelLabel={t("inventory.count.cancel")}
        pending={finish.isPending}
      />
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        onConfirm={() => remove.mutate()}
        title={t("inventory.count.deleteTitle")}
        description={t("inventory.count.deleteDescription")}
        confirmLabel={t("inventory.count.delete")}
        cancelLabel={t("inventory.count.cancel")}
        destructive
        pending={remove.isPending}
      />
    </section>
  );
}

function CountRow({
  line,
  movedTo,
  disabled,
  onChange,
}: {
  line: CountedLine;
  movedTo: number | undefined;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const status = useId();
  const state = countLineState(line);
  const error =
    state.kind === "invalid"
      ? t("inventory.count.invalid")
      : state.kind === "belowReserved"
        ? t("inventory.count.belowReserved", { reserved: state.reserved })
        : undefined;
  return (
    <li className="flex flex-wrap items-center gap-4 p-3">
      <CountPhoto productId={line.productId} name={line.name} photoVersion={line.photoVersion} />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{line.name}</p>
        <p className="text-sm text-muted">
          {line.sku} · {t("inventory.count.expected", { onHand: line.expected })}
          {line.reserved > 0 && ` · ${t("inventory.count.reserved", { reserved: line.reserved })}`}
        </p>
        {movedTo !== undefined && (
          <p className="text-sm text-muted">
            {t("inventory.count.movedSince", { onHand: movedTo })}
          </p>
        )}
      </div>
      <div className="flex items-end gap-3">
        <TextField
          className="w-28"
          label={t("inventory.count.counted")}
          aria-label={t("inventory.count.countedOf", { name: line.name })}
          inputMode="numeric"
          value={line.counted}
          disabled={disabled}
          error={error}
          aria-describedby={
            state.kind === "difference" || state.kind === "matches" ? status : undefined
          }
          onChange={(event) => onChange(event.target.value)}
        />
        <p id={status} className="w-24 pb-2 text-sm tabular-nums">
          {state.kind === "matches"
            ? t("inventory.count.matches")
            : state.kind === "difference"
              ? t("inventory.count.difference", { delta: signed(state.delta) })
              : ""}
        </p>
      </div>
    </li>
  );
}

function CountPhoto({
  productId,
  name,
  photoVersion,
}: {
  productId: string;
  name: string;
  photoVersion?: string | undefined;
}) {
  if (!photoVersion)
    return (
      <span
        aria-hidden="true"
        className="flex size-14 shrink-0 items-center justify-center rounded-md bg-sunken text-lg font-semibold text-muted"
      >
        {name.trim().charAt(0).toUpperCase()}
      </span>
    );
  return (
    <img
      alt=""
      src={`/api/admin/inventory/products/${productId}/photo/${photoVersion}`}
      width={56}
      height={56}
      loading="lazy"
      decoding="async"
      className="size-14 shrink-0 rounded-md bg-surface object-contain"
    />
  );
}

const signed = (value: number) => (value > 0 ? `+${value}` : value < 0 ? `−${-value}` : "0");
