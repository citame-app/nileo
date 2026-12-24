import { GROUP_BOOKING_MAX, type GroupBookingGuest } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Radio } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { CatalogChoices } from "~/features/booking/catalog-choices";
import { useI18n } from "~/i18n/react";
import { clientsQuery } from "~/lib/admin-queries";
import { useDebounced } from "../use-debounced";

type Service = Parameters<typeof CatalogChoices>[0]["catalog"][number];
type Staff = { id: string; displayName: string; serviceIds: string[] };

/** One extra person of a group booking, as the form holds it. */
export interface GuestDraft {
  key: string;
  clientMode: "existing" | "new";
  clientId: string;
  clientName: string;
  newName: string;
  newPhone: string;
  staffId: string;
  serviceIds: string[];
}

export function emptyGuest(staffId: string): GuestDraft {
  return {
    key: crypto.randomUUID(),
    clientMode: "existing",
    clientId: "",
    clientName: "",
    newName: "",
    newPhone: "",
    staffId,
    serviceIds: [],
  };
}

/** The request entry of a guest, or null while something is missing. */
export function guestRequest(guest: GuestDraft): GroupBookingGuest | null {
  if (!guest.staffId || guest.serviceIds.length === 0) return null;
  if (guest.clientMode === "existing") {
    if (!guest.clientId) return null;
    return { clientId: guest.clientId, staffId: guest.staffId, serviceIds: guest.serviceIds };
  }
  const name = guest.newName.trim();
  if (!name) return null;
  const phone = guest.newPhone.trim();
  return {
    client: { name, ...(phone ? { phone } : {}) },
    staffId: guest.staffId,
    serviceIds: guest.serviceIds,
  };
}

/**
 * The other people of a group booking: each one with their own client, team member and
 * services. Person 1 is the client of the main form.
 */
export function GroupGuests({
  guests,
  onChange,
  staff,
  services,
  disabled,
  showErrors,
}: {
  guests: GuestDraft[];
  onChange: (guests: GuestDraft[]) => void;
  staff: Staff[];
  services: Service[];
  disabled: boolean;
  showErrors: boolean;
}) {
  const { t } = useI18n();
  const update = (key: string, patch: Partial<GuestDraft>) =>
    onChange(guests.map((guest) => (guest.key === key ? { ...guest, ...patch } : guest)));
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted">
        {t("bookingControls.group.first")}{" "}
        {t("bookingControls.group.max", { count: GROUP_BOOKING_MAX })}
      </p>
      {guests.map((guest, index) => (
        <GuestCard
          key={guest.key}
          number={index + 2}
          guest={guest}
          staff={staff}
          services={services}
          disabled={disabled}
          invalid={showErrors && guestRequest(guest) === null}
          onChange={(patch) => update(guest.key, patch)}
          onRemove={() => onChange(guests.filter((other) => other.key !== guest.key))}
        />
      ))}
      <Button
        variant="secondary"
        disabled={disabled || guests.length + 1 >= GROUP_BOOKING_MAX}
        onClick={() => onChange([...guests, emptyGuest(guests.at(-1)?.staffId ?? "")])}
      >
        {t("bookingControls.group.add")}
      </Button>
    </div>
  );
}

function GuestCard({
  number,
  guest,
  staff,
  services,
  disabled,
  invalid,
  onChange,
  onRemove,
}: {
  number: number;
  guest: GuestDraft;
  staff: Staff[];
  services: Service[];
  disabled: boolean;
  invalid: boolean;
  onChange: (patch: Partial<GuestDraft>) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const debounced = useDebounced(search.trim());
  const clients = useQuery({
    ...clientsQuery({ search: debounced, pageSize: 6, sort: "name", order: "asc" }),
    enabled: guest.clientMode === "existing" && debounced.length >= 1,
  });
  const member = staff.find((s) => s.id === guest.staffId);
  const offered = services.filter((service) => member?.serviceIds.includes(service.id));
  return (
    <fieldset className="min-w-0 space-y-3 rounded-lg border border-line p-4">
      <legend className="px-1 text-sm font-medium">
        {t("bookingControls.group.person", { number })}
      </legend>
      <div className="flex gap-2">
        {(["existing", "new"] as const).map((mode) => (
          <label key={mode} className="flex min-h-11 flex-1 items-center gap-2">
            <Radio
              name={`guest-mode-${guest.key}`}
              checked={guest.clientMode === mode}
              disabled={disabled}
              onChange={() => onChange({ clientMode: mode })}
            />
            <span className="text-sm">
              {t(mode === "existing" ? "walkin.client.existing" : "walkin.client.new")}
            </span>
          </label>
        ))}
      </div>
      {guest.clientMode === "existing" ? (
        <>
          <TextField
            label={t("walkin.client.search")}
            type="search"
            value={search}
            autoComplete="off"
            disabled={disabled}
            onChange={(event) => {
              setSearch(event.target.value);
              onChange({ clientId: "", clientName: "" });
            }}
          />
          {guest.clientId && (
            <p className="text-sm font-medium text-success-fg">
              {t("walkin.client.selected", { name: guest.clientName })}
            </p>
          )}
          {!guest.clientId && debounced.length >= 1 && clients.data && (
            <ul className="space-y-1">
              {clients.data.clients.length === 0 && (
                <li className="text-sm text-muted">{t("walkin.client.none")}</li>
              )}
              {clients.data.clients.map((client) => (
                <li key={client.id}>
                  <Button
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => onChange({ clientId: client.id, clientName: client.name })}
                  >
                    {client.name}
                    {client.phone ? ` · ${client.phone}` : ""}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            label={t("walkin.client.name")}
            value={guest.newName}
            disabled={disabled}
            autoComplete="off"
            onChange={(event) => onChange({ newName: event.target.value })}
          />
          <TextField
            label={t("walkin.client.phone")}
            type="tel"
            value={guest.newPhone}
            disabled={disabled}
            autoComplete="off"
            onChange={(event) => onChange({ newPhone: event.target.value })}
          />
        </div>
      )}
      <SelectField
        label={t("walkin.staff")}
        value={guest.staffId}
        disabled={disabled}
        options={[
          { value: "", label: "-", disabled: true },
          ...staff.map((s) => ({ value: s.id, label: s.displayName })),
        ]}
        onChange={(value) => onChange({ staffId: value, serviceIds: [] })}
      />
      {member && (
        <CatalogChoices
          catalog={offered}
          allCatalog={services}
          selected={guest.serviceIds}
          onChange={(ids) => onChange({ serviceIds: ids })}
          disabled={disabled}
        />
      )}
      {invalid && (
        <p role="alert" className="text-sm font-medium text-danger-fg">
          {t("bookingControls.group.incomplete")}
        </p>
      )}
      <Button variant="ghost" disabled={disabled} onClick={onRemove}>
        {t("bookingControls.group.remove", { number })}
      </Button>
    </fieldset>
  );
}
