import { type Service, withStaffPrices } from "@sob/contracts";
import { useId, useState, type RefObject } from "react";
import { Input } from "~/components/ui/input";
import { SearchIcon } from "~/components/ui/icons";
import { catalogText } from "~/features/booking/catalog-browser";
import { serviceFamily, toggleCatalogSelection } from "~/features/booking/catalog-selection";
import { CatalogChoices } from "~/features/booking/catalog-choices";
import { useI18n } from "~/i18n/react";
import { formatDuration, formatMoney } from "~/lib/format";

export function ServiceAutocomplete({
  catalog,
  allCatalog,
  selected,
  onChange,
  disabled,
  staffId,
  inputRef,
}: {
  catalog: Service[];
  allCatalog: Service[];
  selected: string[];
  onChange: (ids: string[]) => void;
  disabled: boolean;
  staffId: string;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const { t, locale } = useI18n();
  const listId = useId();
  const [search, setSearch] = useState("");
  const [index, setIndex] = useState(0);
  const query = catalogText(search);
  const byId = new Map(allCatalog.map((s) => [s.id, s]));
  const selectedFamilies = selected.flatMap((id) => {
    const s = byId.get(id);
    return s ? [serviceFamily(s)] : [];
  });
  const words = query.split(/\s+/);
  const matches = query
    ? withStaffPrices(catalog, staffId).flatMap((service) => {
        if (selected.includes(service.id)) return [];
        const family = byId.get(serviceFamily(service));
        const name =
          family && family.id !== service.id ? family.name + " · " + service.name : service.name;
        const text = catalogText([name, service.category, family?.category].join(" "));
        if (!words.every((word) => text.includes(word))) return [];
        const next = toggleCatalogSelection(selected, service.id, catalog);
        if (
          !next.includes(service.id) ||
          next.some((id) => byId.get(id)?.currency !== service.currency)
        )
          return [];
        return [{ service, name, next }];
      })
    : [];
  const active = Math.min(index, matches.length - 1);
  function update(value: string) {
    setSearch(value);
    setIndex(0);
  }
  function choose(ids: string[]) {
    if (disabled) return;
    onChange(ids);
    update("");
    inputRef.current?.focus();
  }
  return (
    <>
      <div className="relative">
        <SearchIcon
          aria-hidden
          className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted"
        />
        <Input
          ref={inputRef}
          type="search"
          role="combobox"
          autoComplete="off"
          className="ps-10"
          disabled={disabled}
          aria-label={t("services.search")}
          placeholder={t("services.search")}
          value={search}
          aria-autocomplete="list"
          aria-expanded={matches.length > 0}
          aria-controls={matches.length ? listId : undefined}
          aria-activedescendant={active >= 0 ? listId + "-" + active : undefined}
          onChange={(event) => update(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape" && search) {
              event.preventDefault();
              event.stopPropagation();
              update("");
            } else if (event.key === "Enter") {
              event.preventDefault();
              const match = matches[active];
              if (match) choose(match.next);
            } else if (matches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              const next =
                (active + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
              setIndex(next);
              document.getElementById(listId + "-" + next)?.scrollIntoView?.({ block: "nearest" });
            }
          }}
        />
      </div>
      {query &&
        (matches.length ? (
          <ul
            role="listbox"
            id={listId}
            aria-label={t("services.search")}
            className="max-h-60 overflow-y-auto rounded-md border border-line"
          >
            {matches.map(({ service, name, next }, i) => (
              <li
                key={service.id}
                id={listId + "-" + i}
                role="option"
                aria-selected={i === active}
                className="flex min-h-11 cursor-pointer flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm hover:bg-sunken aria-selected:bg-sunken"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(next)}
              >
                <span className="font-medium">{name}</span>
                <span className="text-muted tabular-nums">
                  {formatDuration(service.durationMinutes, locale)} ·{" "}
                  {formatMoney(service.priceCents, service.currency, locale)}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p role="status" className="text-sm text-muted">
            {t("services.noMatches")}
          </p>
        ))}
      <CatalogChoices
        dense
        catalog={catalog}
        allCatalog={allCatalog}
        selected={selected}
        onChange={onChange}
        disabled={disabled}
        visibleFamilies={query ? selectedFamilies : undefined}
      />
    </>
  );
}
