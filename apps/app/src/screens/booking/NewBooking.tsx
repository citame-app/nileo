/**
 * A new appointment, booked by the salon: who it is for (an existing client, a new one, one of the
 * client's family, or nobody in particular), what (services one by one, or a fixed-price
 * combination), with whom, and a free time of the chosen day (or another time, inside the minimum
 * notice), optionally repeated weekly or monthly, then a summary to confirm. One page that unfolds as it is filled,
 * so the receptionist never loses sight of the earlier choices, with the total and the button to
 * book always at the bottom.
 */

import { ApiError } from "@sob/api-client";
import type {
  AdminClient,
  AppointmentSeriesInput,
  CreateAppointmentRequest,
  Service,
  ServiceCombination,
} from "@sob/contracts";
import { CLIENT_MESSAGE_MAX, GROUP_BOOKING_MAX, withStaffPrices } from "@sob/contracts";
import {
  computed,
  effect,
  keyboardFrame,
  resource,
  safeAreaInsets,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button, Input, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { api, requireApi } from "../../data/api";
import { appointmentsChanged } from "../../data/changes";
import { displayLocale } from "../../data/preferences";
import { me, permissions, timeZone } from "../../data/workspace";
import {
  addDays,
  dateIn,
  formatDateTime,
  formatDay,
  formatMoney,
  formatTime,
  sentenceCase,
} from "../../format";
import { formatDuration } from "../../ui/duration";
import { useNav } from "../../nav";
import {
  ActionButton,
  Avatar,
  Card,
  Divider,
  ErrorState,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Pill,
  Row,
  Screen,
  SectionTitle,
  Segmented,
} from "../../ui/kit";
import {
  bookingProblem,
  Chip,
  DayStrip,
  debounced,
  Notice,
  SlotGrid,
  StaffChips,
  salonToday,
  uniqueSlots,
  zonedStart,
} from "./parts";

/** `none`: a visit booked without a client (a walk-in who gives no details). */
type ClientMode = "existing" | "new" | "none";
/** Another person of a group booking: a client found or created by name and phone. */
export interface Guest {
  key: string;
  name: string;
  phone: string;
  staffId: string | null;
  /** Services of this person; null books the same ones as the first person. */
  serviceIds: string[] | null;
}
type PickedClient = Pick<AdminClient, "id" | "name" | "phone">;
type Cadence = "weekly" | "monthly";

/** How many visits a repeated booking can make, as the API allows. */
const COUNTS = [2, 3, 4, 6, 8, 10, 12];
const INTERVALS = [1, 2, 3, 4];

/** The services a guest is booked for: their own, or the first person's. */
export function guestServiceIds(guest: Pick<Guest, "serviceIds">, main: readonly string[]) {
  return guest.serviceIds === null ? [...main] : guest.serviceIds;
}

/** A guest can be booked with a name, a professional and at least one service. */
export function guestReady(guest: Guest): boolean {
  return (
    guest.name.trim().length > 0 &&
    guest.staffId !== null &&
    (guest.serviceIds === null || guest.serviceIds.length > 0)
  );
}

/** A guest's own services after tapping one; the first tap starts from the first person's. */
export function toggledGuestService(
  own: readonly string[] | null,
  main: readonly string[],
  id: string,
): string[] {
  const current = own ?? main;
  return current.includes(id) ? current.filter((s) => s !== id) : [...current, id];
}

function everyLabel(cadence: Cadence, every: number): string {
  if (cadence === "weekly")
    return every === 1 ? t("booking.everyWeek") : t("booking.everyWeeks", { count: every });
  return every === 1 ? t("booking.everyMonth") : t("booking.everyMonths", { count: every });
}

/**
 * A fixed-price combination's services at its prices, in its order; undefined when it cannot be
 * booked here (inactive, without fixed terms, or a service missing from the catalog).
 */
export function comboServices(
  combination: ServiceCombination,
  catalog: Service[],
): Service[] | undefined {
  const terms = combination.fixedTerms;
  if (!combination.active || !combination.bookable || !terms) return undefined;
  if (terms.pricesCents.length !== combination.serviceIds.length) return undefined;
  const services: Service[] = [];
  for (const [index, id] of combination.serviceIds.entries()) {
    const service = catalog.find((s) => s.id === id);
    const priceCents = terms.pricesCents[index];
    if (!service || priceCents === undefined) return undefined;
    services.push({ ...service, priceCents });
  }
  return services;
}

const INPUT =
  "min-h-12 rounded-(--radius-lg) border border-input bg-card px-4 text-base text-foreground placeholder:text-muted-foreground";

/** Services a client books on their own: add-ons only ride along another service. */
const bookable = (service: Service) => service.catalog?.kind !== "addon";

export function NewBooking(props: {
  date?: string;
  staffId?: string;
  clientId?: string;
  /** Services that start chosen, as when booking an appointment again. */
  serviceIds?: string[];
}) {
  const nav = useNav();
  const insets = safeAreaInsets();
  const canSeeAll = () => permissions()?.allCalendars === true;

  // Client.
  const mode = signal<ClientMode>("existing");
  const search = signal("");
  const query = debounced(() => search().trim());
  const newName = signal("");
  const newPhone = signal("");
  /** `undefined`: still the one the page opened with (`props.clientId`). */
  const picked = signal<PickedClient | null | undefined>(undefined);
  const preset = resource(
    () => props.clientId,
    (id) => requireApi().admin.clients.get(id),
  );
  const client = computed((): PickedClient | null => {
    const chosen = picked();
    if (chosen !== undefined) return chosen;
    return preset()?.client ?? null;
  });
  const results = resource(
    () => (mode() === "existing" && !client() && query().length > 0 ? query() : null),
    (search, { signal: abort }) =>
      requireApi().admin.clients.list({ search, pageSize: 8, sort: "name", order: "asc" }, abort),
  );

  // Who receives the service: the client, or someone of their family.
  const family = resource(
    () => client()?.id ?? null,
    async (id, { signal: abort }) => {
      try {
        return (await requireApi().family.list({ clientId: id }, abort)).members;
      } catch {
        // Without the family the booking is for the client, as before.
        return [];
      }
    },
  );
  const attendeeChoice = signal<string | null>(null);
  const attendee = computed(
    () => (family() ?? []).find((member) => member.id === attendeeChoice()) ?? null,
  );

  // Services and professionals.
  const catalog = resource(api, (client) => client.appointments.catalog());
  const combinations = resource(api, async (client) => {
    try {
      return (await client.combinations.forBooking()).combinations;
    } catch {
      return [];
    }
  });
  const comboId = signal<string | null>(null);
  const staff = resource(api, (client, { signal: abort }) => client.staff(false, abort));
  const serviceIds = signal<string[]>(props.serviceIds ?? []);
  const serviceFilter = signal("");
  const ownStaffId = () => me()?.staffId ?? null;
  /** Who may be booked: everyone with all calendars, otherwise only oneself. */
  const bookableStaff = computed(() => {
    const list = staff()?.staff ?? [];
    return canSeeAll() ? list : list.filter((member) => member.id === ownStaffId());
  });
  const services = computed(() => {
    const all = (catalog()?.services ?? []).filter(bookable);
    if (canSeeAll()) return all;
    const mine = bookableStaff()[0];
    return mine ? all.filter((service) => mine.serviceIds.includes(service.id)) : [];
  });
  const shownServices = computed(() => {
    const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const words = fold(serviceFilter().trim()).split(/\s+/);
    const list = services().filter((service) => {
      const text = fold([service.category, service.name].join(" "));
      return words.every((word) => text.includes(word));
    });
    return [...list].sort(
      (a, b) =>
        (a.category ?? "").localeCompare(b.category ?? "") ||
        (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
        a.name.localeCompare(b.name),
    );
  });
  /** The fixed-price combinations this user can book, with their services at their prices. */
  const combos = computed(() =>
    (combinations() ?? []).flatMap((combination) => {
      const services = comboServices(combination, catalog()?.services ?? []);
      const staffIds = combination.fixedTerms?.staffIds ?? [];
      if (!services || !bookableStaff().some((member) => staffIds.includes(member.id))) return [];
      return [{ combination, services }];
    }),
  );
  const combo = computed(() => combos().find((c) => c.combination.id === comboId()) ?? null);
  const chosenServices = computed(
    () =>
      combo()?.services ??
      serviceIds().flatMap((id) => catalog()?.services.find((s) => s.id === id) ?? []),
  );
  const eligibleStaff = computed(() => {
    const fixed = combo()?.combination.fixedTerms?.staffIds;
    return bookableStaff().filter(
      (member) =>
        serviceIds().every((id) => member.serviceIds.includes(id)) &&
        (!fixed || fixed.includes(member.id)),
    );
  });
  const staffChoice = signal<string | null>(props.staffId ?? null);
  const staffId = computed(() => {
    const eligible = eligibleStaff();
    const chosen = staffChoice();
    if (chosen && eligible.some((member) => member.id === chosen)) return chosen;
    return eligible.length === 1 ? (eligible[0]?.id ?? null) : null;
  });
  const staffName = () => eligibleStaff().find((member) => member.id === staffId())?.displayName;

  // Day and time.
  const date = signal(props.date ?? salonToday());
  const slotStart = signal<string | null>(null);
  /** Another time than the free ones: booked with the minimum-notice override. */
  const otherTime = signal(false);
  const otherText = signal("");
  // Group booking: the other people who come at the same time, each with their services.
  const guests = signal<Guest[]>([]);
  /**
   * The free start times of the other people of a group, one set per professional and services
   * that differ from the first person's; "loading" while they are asked for.
   */
  const guestTimes = signal<Set<string>[] | "loading" | null>(null);
  const slots = resource(
    () => {
      const id = staffId();
      const fixed = comboId();
      return serviceIds().length && id
        ? {
            serviceIds: serviceIds(),
            staffId: id,
            date: date(),
            ...(fixed ? { combinationId: fixed } : {}),
          }
        : null;
    },
    // The team sees every free time, also when the salon avoids gaps online.
    (params, { signal: abort }) => requireApi().availability({ ...params, team: true }, abort),
  );
  const offered = computed(() => {
    const data = slots();
    const others = guestTimes();
    if (!data || data.date !== date() || others === "loading") return undefined;
    const free = uniqueSlots(data.slots, staffId());
    // A group starts together: only the times free for every person.
    return others ? free.filter((s) => others.every((times) => times.has(s.startsAt))) : free;
  });
  const otherStart = computed(() =>
    otherTime() ? zonedStart(date(), otherText(), timeZone()) : null,
  );
  const slot = computed((): { startsAt: string } | null => {
    if (otherTime()) {
      const startsAt = otherStart();
      return startsAt ? { startsAt } : null;
    }
    return offered()?.find((s) => s.startsAt === slotStart()) ?? null;
  });
  const notes = signal("");
  /** Sent to the client with the confirmation of a single booking. */
  const clientMessage = signal("");
  const settledNotes = debounced(() => notes().trim(), 500);

  // Repeating.
  const repeat = signal(false);
  const cadence = signal<Cadence>("weekly");
  const interval = signal(1);
  const count = signal(4);

  // The price of that time (a peak-hour surcharge, a professional's own price, a combination's).
  const peak = resource(
    () => {
      const chosen = slot();
      const id = staffId();
      return chosen && id && serviceIds().length > 0 && !repeating()
        ? { ids: serviceIds(), startsAt: chosen.startsAt, staffId: id, combinationId: comboId() }
        : null;
    },
    (input, { signal: abort }) =>
      input.combinationId
        ? requireApi().peakPrice(input.ids, input.startsAt, abort, true, input.combinationId)
        : requireApi().peakPrice(input.ids, input.startsAt, abort, true, undefined, input.staffId),
  );
  const currency = () => chosenServices()[0]?.currency ?? "EUR";
  const totalCents = computed(() => {
    const quote = peak();
    if (quote && quote.startsAt === slot()?.startsAt)
      return quote.services.reduce((sum, line) => sum + line.priceCents, 0);
    const listed = combo() ? chosenServices() : withStaffPrices(chosenServices(), staffId());
    return listed.reduce((sum, s) => sum + s.priceCents, 0);
  });
  const surcharge = () =>
    peak()?.startsAt === slot()?.startsAt &&
    (peak()?.services.some((line) => line.surchargeCents > 0) ?? false);
  const manualEnd = signal<{ key: string; value: string } | null>(null);
  const endKey = () =>
    JSON.stringify([
      slot()?.startsAt,
      staffId(),
      serviceIds(),
      comboId(),
      repeat(),
      guests().length,
    ]);
  const editableEnd = () => !comboId() && !repeat() && guests().length === 0;
  const checkout = computed(() => {
    const start = slot()?.startsAt;
    const items = chosenServices();
    if (!start) return null;
    const last = items[items.length - 1];
    const buffer = last?.bufferMinutes ?? 0;
    const estimated = new Date(
      Date.parse(start) +
        (items.reduce((sum, item) => sum + item.durationMinutes + item.bufferMinutes, 0) - buffer ||
          15) *
          60000,
    );
    const automatic = new Intl.DateTimeFormat("es-ES", {
      timeZone: timeZone(),
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(estimated);
    const edit = manualEnd();
    const value = editableEnd() && edit?.key === endKey() ? edit.value : automatic;
    const instant =
      value === automatic
        ? estimated.toISOString()
        : zonedStart(dateIn(estimated, timeZone()), value, timeZone());
    const delta = instant ? (Date.parse(instant) - estimated.getTime()) / 60000 : NaN;
    const minutes = (last?.durationMinutes ?? 15) + delta;
    const invalid =
      !Number.isInteger(minutes) ||
      minutes <= 0 ||
      minutes > 1440 ||
      !!(
        last?.processing && minutes <= last.processing.startsAfterMinutes + last.processing.minutes
      );
    return { value, instant, buffer, delta, minutes, invalid };
  });
  const totalMinutes = computed(
    () =>
      chosenServices().reduce((sum, s) => sum + s.durationMinutes, 0) + (checkout()?.delta || 0),
  );
  const visitTimes = computed(() => {
    const end = checkout();
    if (!end?.instant || end.invalid) return "";
    const clock = (ms: number) => {
      const instant = new Date(ms);
      const format = dateIn(instant, timeZone()) === date() ? formatTime : formatDateTime;
      return format(instant.toISOString(), displayLocale(), timeZone());
    };
    const ms = Date.parse(end.instant);
    const label = t("booking.checkout", { time: clock(ms) });
    return end.buffer
      ? label + " · " + t("booking.freeAt", { time: clock(ms + end.buffer * 60000) })
      : label;
  });

  const failure = signal<string | null>(null);
  const busy = signal(false);
  /** The time was taken: reception may book anyway ("Reservar igualmente"). */
  const overbookOffer = signal<{ startsAt: string } | null>(null);
  const canOverbook = () => permissions()?.overbook === true;

  const groupKey = signal(crypto.randomUUID());
  const grouped = () => guests().length > 0 && !repeat() && !comboId();
  const guestsReady = () => guests().every(guestReady);
  /** The availability each other person needs, as a key that ignores names and phones. */
  const guestQueries = computed(() => {
    const id = staffId();
    if (!grouped() || otherTime() || !id) return "[]";
    const main = serviceIds();
    const wanted = new Map<string, { staffId: string; serviceIds: string[] }>();
    for (const guest of guests()) {
      const need: { staffId: string; serviceIds: string[] } = {
        staffId: guest.staffId ?? id,
        serviceIds: [...guestServiceIds(guest, main)].sort(),
      };
      const same = need.staffId === id && need.serviceIds.join() === [...main].sort().join();
      if (!need.serviceIds.length || same) continue;
      wanted.set(JSON.stringify(need), need);
    }
    return JSON.stringify([...wanted.values()]);
  });
  effect(() => {
    const wanted = JSON.parse(guestQueries()) as { staffId: string; serviceIds: string[] }[];
    const day = date();
    if (!wanted.length) {
      guestTimes.set(null);
      return;
    }
    guestTimes.set("loading");
    const abort = new AbortController();
    Promise.all(
      wanted.map((need) =>
        requireApi().availability({ ...need, date: day, team: true }, abort.signal),
      ),
    )
      .then((results) => {
        if (abort.signal.aborted) return;
        guestTimes.set(
          results.map(
            (result, index) =>
              new Set(uniqueSlots(result.slots, wanted[index]?.staffId).map((s) => s.startsAt)),
          ),
        );
      })
      // Without their times the first person's still show; the server checks everyone.
      .catch(() => {
        if (!abort.signal.aborted) guestTimes.set(null);
      });
    return () => abort.abort();
  });
  function toggleGuestService(guest: Guest, id: string) {
    updateGuest(guest.key, { serviceIds: toggledGuestService(guest.serviceIds, serviceIds(), id) });
  }
  function updateGuest(key: string, patch: Partial<Guest>) {
    guests.set(guests().map((guest) => (guest.key === key ? { ...guest, ...patch } : guest)));
    failure.set(null);
  }
  const clientReady = () =>
    client() !== null || mode() === "none" || (mode() === "new" && newName().trim().length > 0);
  function repeating() {
    return repeat() && !comboId();
  }

  /** Who the booking is for, as the API takes it from the salon: exactly one of the two. */
  function clientFields(): Pick<CreateAppointmentRequest, "clientId" | "client" | "attendeeId"> {
    const existing = client();
    if (existing) {
      const member = attendee();
      return { clientId: existing.id, ...(member ? { attendeeId: member.id } : {}) };
    }
    if (mode() === "none") return { client: { name: t("booking.noClient"), anonymous: true } };
    const phone = newPhone().trim();
    return { client: { name: newName().trim(), ...(phone ? { phone } : {}) } };
  }

  // The dates a repeated booking makes, reviewed by the API before booking them.
  const seriesInput = computed((): AppointmentSeriesInput | null => {
    const chosen = slot();
    const id = staffId();
    if (!repeating() || !chosen || !id || !clientReady()) return null;
    const note = settledNotes();
    return {
      staffId: id,
      serviceIds: serviceIds(),
      startsAt: chosen.startsAt,
      ...clientFields(),
      ...(note ? { notes: note } : {}),
      ...(otherTime() ? { override: true } : {}),
      cadence: cadence(),
      interval: interval(),
      count: count(),
    };
  });
  const seriesKey = computed(() => {
    const input = seriesInput();
    return input ? JSON.stringify(input) : null;
  });
  const preview = resource(seriesKey, async (key) => {
    const input = JSON.parse(key) as AppointmentSeriesInput;
    return { key, input, preview: await requireApi().appointmentSeries.preview(input) };
  });
  const reviewed = computed(() => {
    const current = preview();
    return current && current.key === seriesKey() && notes().trim() === settledNotes()
      ? current
      : null;
  });
  const unavailableDates = computed(
    () => reviewed()?.preview.occurrences.filter((o) => !o.available).length ?? 0,
  );

  const ready = () =>
    !checkout()?.invalid &&
    clientReady() &&
    (!grouped() || guestsReady()) &&
    serviceIds().length > 0 &&
    staffId() !== null &&
    slot() !== null &&
    (repeating()
      ? reviewed() !== null && unavailableDates() === 0
      : !peak.loading() && (!comboId() || peak()?.combination !== undefined));

  function toggleService(id: string) {
    const current = serviceIds();
    serviceIds.set(current.includes(id) ? current.filter((s) => s !== id) : [...current, id]);
    comboId.set(null);
    failure.set(null);
  }

  function pickCombo(id: string) {
    const chosen = combos().find((c) => c.combination.id === id);
    if (!chosen) return;
    if (comboId() === id) {
      comboId.set(null);
      serviceIds.set([]);
    } else {
      comboId.set(id);
      serviceIds.set([...chosen.combination.serviceIds]);
    }
    slotStart.set(null);
    failure.set(null);
  }

  function pickDay(day: string) {
    date.set(day);
    slotStart.set(null);
    failure.set(null);
  }

  // One key per page: a repeated booking retried after a lost answer is not made twice.
  const seriesKeyId = crypto.randomUUID();

  async function bookSeries(): Promise<string> {
    const current = reviewed();
    if (!current) throw new Error("Not reviewed");
    const reviews = current.preview.occurrences.map((o) => o.peakPriceReview ?? null);
    const series = await requireApi().appointmentSeries.create({
      ...current.input,
      reviewHash: current.preview.reviewHash,
      idempotencyKey: seriesKeyId,
      ...(reviews.some((review) => review !== null) ? { peakPriceReviews: reviews } : {}),
    });
    const first = series.appointments[0];
    if (!first) throw new Error("Empty series");
    return first.id;
  }

  async function bookGroup(
    chosen: { startsAt: string },
    id: string,
    overbook: boolean,
  ): Promise<string> {
    const note = notes().trim();
    const message = clientMessage().trim();
    const main = clientFields();
    const result = await requireApi().appointments.createGroup({
      id: groupKey(),
      startsAt: chosen.startsAt,
      guests: [
        {
          ...(main.clientId ? { clientId: main.clientId } : { client: main.client }),
          staffId: id,
          serviceIds: serviceIds(),
          ...(note ? { notes: note } : {}),
        },
        ...guests().map((guest) => {
          const phone = guest.phone.trim();
          return {
            client: { name: guest.name.trim(), ...(phone ? { phone } : {}) },
            staffId: guest.staffId ?? id,
            serviceIds: guestServiceIds(guest, serviceIds()),
          };
        }),
      ],
      ...(message ? { clientMessage: message } : {}),
      ...(otherTime() ? { override: true } : {}),
      ...(overbook ? { overbook: true } : {}),
    });
    const first = result.appointments[0];
    if (!first) throw new Error("Empty group");
    groupKey.set(crypto.randomUUID());
    return first.id;
  }

  async function bookOne(
    chosen: { startsAt: string },
    id: string,
    overbook = false,
  ): Promise<string> {
    if (grouped()) return bookGroup(chosen, id, overbook);
    const note = notes().trim();
    const message = clientMessage().trim();
    const quote = peak()?.startsAt === chosen.startsAt ? peak() : undefined;
    const end = checkout();
    const request: CreateAppointmentRequest = {
      ...(end?.delta ? { lastServiceMinutes: end.minutes } : {}),
      staffId: id,
      serviceIds: serviceIds(),
      startsAt: chosen.startsAt,
      ...clientFields(),
      ...(note ? { notes: note } : {}),
      ...(message ? { clientMessage: message } : {}),
      ...(quote?.review ? { peakPriceReview: quote.review } : {}),
      ...(comboId() && quote?.combination ? { combination: quote.combination } : {}),
      ...(otherTime() ? { override: true } : {}),
      ...(overbook ? { overbook: true } : {}),
    };
    return (await requireApi().appointments.create(request)).id;
  }

  async function book(overbookAt?: { startsAt: string }) {
    const chosen = overbookAt ?? slot();
    const id = staffId();
    if ((!overbookAt && !ready()) || !chosen || !id || busy()) return;
    busy.set(true);
    failure.set(null);
    overbookOffer.set(null);
    try {
      const created = repeating()
        ? await bookSeries()
        : await bookOne(chosen, id, overbookAt !== undefined);
      Haptics.notification("success");
      appointmentsChanged();
      nav.replace({ kind: "appointment", id: created });
    } catch (error) {
      Haptics.notification("error");
      const problem = bookingProblem(error);
      failure.set(problem.message);
      if (
        error instanceof ApiError &&
        error.code === "slot_taken" &&
        canOverbook() &&
        !repeating() &&
        !overbookAt
      )
        overbookOffer.set(chosen);
      if (problem.kind === "slot") {
        slotStart.set(null);
        void slots.refetch();
      }
      if (problem.kind === "price") void peak.refetch();
      if (repeating()) void preview.refetch();
    } finally {
      busy.set(false);
    }
  }

  const clientSection = (
    <View>
      <SectionTitle>{t("booking.client")}</SectionTitle>
      <If
        when={client()}
        else={
          <View class="gap-3">
            <Segmented
              options={[
                { value: "existing", label: t("booking.existingClient") },
                { value: "new", label: t("booking.newClient") },
                { value: "none", label: t("booking.noClient") },
              ]}
              value={mode()}
              onChange={(value) => mode.set(value)}
            />
            <If when={mode() === "none"}>
              <Text class="px-1 text-sm text-muted-foreground">{t("booking.noClientHint")}</Text>
            </If>
            <If when={mode() === "new"}>
              <View class="gap-3">
                <Input
                  testID="client-name"
                  class={INPUT}
                  value={newName()}
                  onChange={(e) => newName.set(e.value)}
                  placeholder={t("booking.clientName")}
                  autoCapitalize="words"
                  autoCorrect={false}
                  autoComplete="name"
                />
                <Input
                  testID="client-phone"
                  class={INPUT}
                  value={newPhone()}
                  onChange={(e) => newPhone.set(e.value)}
                  placeholder={t("booking.clientPhone")}
                  keyboardType="phone-pad"
                  autoComplete="tel"
                />
              </View>
            </If>
            <If when={mode() === "existing"}>
              <View class="gap-3">
                <Input
                  testID="client-search"
                  class={INPUT}
                  value={search()}
                  onChange={(e) => search.set(e.value)}
                  placeholder={t("booking.searchClient")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="search"
                />
                <If when={query().length > 0}>
                  <Card>
                    <If
                      when={results()}
                      else={
                        <If when={results.error()} else={<Loading />}>
                          <ErrorState error={results.error()} onRetry={results.refetch} />
                        </If>
                      }
                    >
                      {(page) => (
                        <If
                          when={page().clients.length > 0}
                          else={
                            <View class="gap-1 p-4">
                              <Text class="text-base text-foreground">
                                {t("booking.noClients")}
                              </Text>
                              <Text class="text-sm text-muted-foreground">
                                {t("booking.noClientsHint")}
                              </Text>
                            </View>
                          }
                        >
                          <Each of={page().clients}>
                            {(item, index) => (
                              <View>
                                <If when={index() > 0}>
                                  <Divider />
                                </If>
                                <Row
                                  testID={`client-${item().id}`}
                                  leading={<Avatar name={item().name} size={36} />}
                                  title={item().name}
                                  subtitle={item().phone ?? item().email ?? undefined}
                                  onPress={() => {
                                    picked.set({
                                      id: item().id,
                                      name: item().name,
                                      phone: item().phone,
                                    });
                                    Haptics.selection();
                                  }}
                                />
                              </View>
                            )}
                          </Each>
                        </If>
                      )}
                    </If>
                  </Card>
                </If>
              </View>
            </If>
          </View>
        }
      >
        {(chosen) => (
          <View class="gap-3">
            <Card>
              <Row
                leading={<Avatar name={chosen().name} size={40} />}
                title={chosen().name}
                subtitle={chosen().phone ?? undefined}
                trailing={
                  <ActionButton
                    testID="change-client"
                    tone="ghost"
                    label={t("booking.change")}
                    onPress={() => {
                      picked.set(null);
                      attendeeChoice.set(null);
                      search.set("");
                    }}
                  />
                }
              />
            </Card>
            <If when={(family() ?? []).length > 0}>
              <Text class="px-1 text-sm font-semibold text-foreground">{t("booking.forWhom")}</Text>
              <View class="flex-row flex-wrap gap-2" role="radiogroup">
                <Chip
                  testID="attendee-client"
                  selected={attendee() === null}
                  onPress={() => attendeeChoice.set(null)}
                >
                  <Text
                    class={`text-sm ${attendee() === null ? "font-semibold text-primary-foreground" : "text-foreground"}`}
                  >
                    {chosen().name}
                  </Text>
                </Chip>
                <Each of={family() ?? []}>
                  {(member) => (
                    <Chip
                      testID={`attendee-${member().id}`}
                      selected={attendee()?.id === member().id}
                      onPress={() => {
                        attendeeChoice.set(member().id);
                        Haptics.selection();
                      }}
                    >
                      <Text
                        class={`text-sm ${attendee()?.id === member().id ? "font-semibold text-primary-foreground" : "text-foreground"}`}
                      >
                        {member().name}
                      </Text>
                    </Chip>
                  )}
                </Each>
              </View>
            </If>
          </View>
        )}
      </If>
    </View>
  );

  const servicesSection = (
    <View>
      <SectionTitle>{t("booking.services")}</SectionTitle>
      <If
        when={catalog()}
        else={
          <If when={catalog.error()} else={<Loading />}>
            <ErrorState error={catalog.error()} onRetry={catalog.refetch} />
          </If>
        }
      >
        <View class="gap-3">
          <If when={combos().length > 0}>
            <Text class="px-1 text-sm font-semibold text-foreground">
              {t("booking.combinations")}
            </Text>
            <Card>
              <Each of={combos()}>
                {(entry, index) => (
                  <View>
                    <If when={index() > 0}>
                      <Divider />
                    </If>
                    <Row
                      testID={`combo-${entry().combination.id}`}
                      title={entry().combination.name}
                      subtitle={`${entry()
                        .services.map((s) => s.name)
                        .join(" + ")} · ${formatMoney(
                        entry().services.reduce((sum, s) => sum + s.priceCents, 0),
                        entry().services[0]?.currency ?? "EUR",
                        displayLocale(),
                      )}`}
                      selected={comboId() === entry().combination.id}
                      onPress={() => {
                        pickCombo(entry().combination.id);
                        Haptics.selection();
                      }}
                    />
                  </View>
                )}
              </Each>
            </Card>
            <Text class="px-1 pt-1 text-sm font-semibold text-foreground">
              {t("booking.orServices")}
            </Text>
          </If>
          <If when={services().length > 0}>
            <Input
              testID="service-filter"
              class={INPUT}
              value={serviceFilter()}
              onChange={(e) => serviceFilter.set(e.value)}
              placeholder={t("booking.filterServices")}
              autoCorrect={false}
            />
          </If>
          <Card>
            <If
              when={shownServices().length > 0}
              else={
                <Text class="p-4 text-sm text-muted-foreground">{t("booking.noServices")}</Text>
              }
            >
              <Each of={shownServices()}>
                {(service, index) => (
                  <View>
                    <If when={index() > 0}>
                      <Divider />
                    </If>
                    <Row
                      testID={`service-${service().id}`}
                      title={service().name}
                      subtitle={`${formatDuration(service().durationMinutes)} · ${formatMoney(
                        withStaffPrices([service()], staffId())[0]?.priceCents ??
                          service().priceCents,
                        service().currency,
                        displayLocale(),
                      )}`}
                      selected={!comboId() && serviceIds().includes(service().id)}
                      onPress={() => {
                        toggleService(service().id);
                        serviceFilter.set("");
                        Haptics.selection();
                      }}
                    />
                  </View>
                )}
              </Each>
            </If>
          </Card>
        </View>
      </If>
    </View>
  );

  const staffSection = (
    <If when={serviceIds().length > 0 && canSeeAll()}>
      <SectionTitle>{t("booking.professional")}</SectionTitle>
      <If
        when={staff()}
        else={
          <If when={staff.error()} else={<Loading />}>
            <ErrorState error={staff.error()} onRetry={staff.refetch} />
          </If>
        }
      >
        <If
          when={eligibleStaff().length > 0}
          else={<Text class="px-1 text-sm text-muted-foreground">{t("booking.noStaff")}</Text>}
        >
          <StaffChips
            staff={eligibleStaff()}
            value={staffId()}
            onChange={(id) => {
              staffChoice.set(id);
              slotStart.set(null);
              Haptics.selection();
            }}
          />
        </If>
      </If>
    </If>
  );

  const timeSection = (
    <If when={serviceIds().length > 0 || staffId()}>
      <SectionTitle>{t("booking.when")}</SectionTitle>
      <DayStrip value={date()} onChange={pickDay} />
      <If
        when={staffId()}
        else={<Text class="px-1 text-sm text-muted-foreground">{t("booking.pickStaffFirst")}</Text>}
      >
        <If
          when={otherTime()}
          else={
            <SlotGrid
              slots={offered()}
              loading={slots.loading() || guestTimes() === "loading"}
              error={slots.error()}
              selected={slotStart()}
              onSelect={(chosen) => {
                slotStart.set(chosen.startsAt);
                failure.set(null);
                Haptics.selection();
              }}
              onRetry={slots.refetch}
              onNextDay={() => pickDay(addDays(date(), 1))}
            />
          }
        >
          <View class="gap-2">
            <Input
              testID="other-time"
              class={INPUT}
              value={otherText()}
              onChange={(e) => {
                otherText.set(e.value);
                failure.set(null);
              }}
              placeholder={t("booking.otherTimePlaceholder")}
              keyboardType="numbers-and-punctuation"
              maxLength={5}
              accessibilityLabel={t("booking.otherTime")}
            />
            <Text class="px-1 text-xs text-muted-foreground">
              {otherText().trim() && !otherStart()
                ? t("booking.otherTimeInvalid")
                : t("booking.otherTimeHint")}
            </Text>
          </View>
        </If>
        <If when={slot() && editableEnd()}>
          <Text class="text-sm font-semibold text-foreground">{t("booking.endTime")}</Text>
          <Input
            testID="checkout-time"
            class={INPUT}
            value={checkout()?.value ?? ""}
            onChange={(e) => manualEnd.set({ key: endKey(), value: e.value })}
            keyboardType="numbers-and-punctuation"
            maxLength={5}
            accessibilityLabel={t("booking.endTime")}
          />
        </If>
        <If when={!comboId()}>
          <View class="items-start pt-2">
            <Button
              testID="toggle-other-time"
              onPress={() => {
                otherTime.set(!otherTime());
                slotStart.set(null);
                failure.set(null);
              }}
              class="min-h-11 justify-center rounded-full px-1 active:bg-muted"
            >
              <Text class="text-sm font-semibold text-accent-text">
                {otherTime() ? t("booking.freeTimes") : t("booking.otherTime")}
              </Text>
            </Button>
          </View>
        </If>
      </If>
    </If>
  );

  const repeatSection = (
    <If when={serviceIds().length > 0 && slot() && !comboId()}>
      <SectionTitle>{t("booking.repeat")}</SectionTitle>
      <Card>
        <Row
          testID="repeat-toggle"
          title={t("booking.repeatTitle")}
          subtitle={repeat() ? t("booking.repeatOn") : t("booking.repeatOff")}
          selected={repeat()}
          onPress={() => {
            repeat.set(!repeat());
            failure.set(null);
            Haptics.selection();
          }}
        />
      </Card>
      <If when={repeat()}>
        <View class="gap-3 pt-3">
          <Segmented
            options={[
              { value: "weekly", label: t("booking.weekly") },
              { value: "monthly", label: t("booking.monthly") },
            ]}
            value={cadence()}
            onChange={(value) => cadence.set(value)}
          />
          <Text class="px-1 text-sm font-semibold text-foreground">{t("booking.every")}</Text>
          <View class="flex-row flex-wrap gap-2">
            <Each of={INTERVALS}>
              {(value) => (
                <Chip
                  testID={`interval-${value()}`}
                  selected={interval() === value()}
                  onPress={() => interval.set(value())}
                >
                  <Text
                    class={`text-sm ${interval() === value() ? "font-semibold text-primary-foreground" : "text-foreground"}`}
                  >
                    {everyLabel(cadence(), value())}
                  </Text>
                </Chip>
              )}
            </Each>
          </View>
          <Text class="px-1 text-sm font-semibold text-foreground">{t("booking.visits")}</Text>
          <View class="flex-row flex-wrap gap-2">
            <Each of={COUNTS}>
              {(value) => (
                <Chip
                  testID={`count-${value()}`}
                  selected={count() === value()}
                  onPress={() => count.set(value())}
                >
                  <Text
                    class={`text-sm ${count() === value() ? "font-semibold text-primary-foreground" : "text-foreground"}`}
                  >
                    {String(value())}
                  </Text>
                </Chip>
              )}
            </Each>
          </View>
          <Card>
            <If
              when={reviewed()}
              else={
                <If when={preview.error()} else={<Loading />}>
                  <ErrorState error={preview.error()} onRetry={() => void preview.refetch()} />
                </If>
              }
            >
              {(current) => (
                <Each of={current().preview.occurrences}>
                  {(occurrence, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        title={sentenceCase(
                          formatDateTime(occurrence().startsAt, displayLocale(), timeZone()),
                        )}
                        trailing={
                          <Pill
                            label={
                              occurrence().available
                                ? t("booking.dateFree")
                                : t("booking.dateTaken")
                            }
                            tone={occurrence().available ? "success" : "danger"}
                          />
                        }
                      />
                    </View>
                  )}
                </Each>
              )}
            </If>
          </Card>
          <If when={unavailableDates() > 0}>
            <Notice tone="warning" text={t("booking.datesTaken", { count: unavailableDates() })} />
          </If>
        </View>
      </If>
    </If>
  );

  const summary = (
    <If when={serviceIds().length > 0 ? slot() : null}>
      {(chosen) => (
        <View>
          <SectionTitle>{t("booking.notes")}</SectionTitle>
          <Input
            testID="notes"
            class={`${INPUT} min-h-20 py-3`}
            multiline
            value={notes()}
            onChange={(e) => notes.set(e.value)}
            placeholder={t("booking.notesPlaceholder")}
          />
          <If when={!repeating()}>
            <SectionTitle>{t("booking.clientMessage")}</SectionTitle>
            <Input
              testID="client-message"
              class={`${INPUT} min-h-20 py-3`}
              multiline
              maxLength={CLIENT_MESSAGE_MAX}
              value={clientMessage()}
              onChange={(e) => clientMessage.set(e.value)}
              placeholder={t("booking.clientMessagePlaceholder")}
              accessibilityLabel={t("booking.clientMessage")}
            />
          </If>
          <SectionTitle>{t("booking.summary")}</SectionTitle>
          <Card class="gap-2 p-4">
            <Text class="text-lg font-semibold text-foreground">
              {attendee()?.name ??
                client()?.name ??
                (mode() === "none" ? t("booking.noClient") : newName().trim())}
            </Text>
            <If when={attendee()}>
              <Text class="text-sm text-muted-foreground">
                {t("booking.bookedBy", { name: client()?.name ?? "" })}
              </Text>
            </If>
            <Text class="text-base text-foreground">
              {sentenceCase(
                t("booking.at", {
                  day: formatDay(date(), displayLocale()),
                  time: formatTime(chosen().startsAt, displayLocale(), timeZone()),
                }),
              )}
            </Text>
            <If when={visitTimes()}>
              <Text testID="visit-times" class="text-base font-semibold text-foreground">
                {visitTimes()}
              </Text>
            </If>
            <Text class="text-sm text-muted-foreground">
              {chosenServices()
                .map((s) => s.name)
                .join(" + ")}
            </Text>
            <If when={staffName()}>
              <Text class="text-sm text-muted-foreground">
                {t("booking.with", { name: staffName() ?? "" })}
              </Text>
            </If>
            <If when={combo()}>
              <Text class="text-sm text-muted-foreground">
                {t("booking.comboSummary", { name: combo()?.combination.name ?? "" })}
              </Text>
            </If>
            <If when={otherTime()}>
              <Text class="text-sm text-warning-fg">{t("booking.overrideSummary")}</Text>
            </If>
            <If when={repeating()}>
              <Text testID="series-summary" class="text-sm text-muted-foreground">
                {t("booking.seriesSummary", { count: count() })}
              </Text>
            </If>
          </Card>
        </View>
      )}
    </If>
  );

  const footer = (
    <View
      class="gap-3 border-t border-border bg-card px-4 pt-3"
      style={{ paddingBottom: 12 + (keyboardFrame().height > 0 ? 0 : insets().bottom) }}
    >
      <If when={chosenServices().length > 0}>
        <View class="flex-row items-end justify-between">
          <View>
            <Text class="text-sm font-semibold text-foreground">{t("booking.total")}</Text>
            <Text class="text-sm text-muted-foreground">
              {t("booking.duration", { duration: formatDuration(totalMinutes()) })}
            </Text>
          </View>
          <View class="items-end">
            <Text testID="total" class="text-xl font-display font-semibold text-foreground">
              {formatMoney(totalCents(), currency(), displayLocale())}
            </Text>
            <If when={surcharge()}>
              <Text class="text-xs text-warning-fg">{t("booking.peakIncluded")}</Text>
            </If>
          </View>
        </View>
      </If>
      <If when={failure()}>
        <Notice text={failure() ?? ""} />
      </If>
      <If when={overbookOffer()}>
        {(at) => (
          <View class="gap-2">
            <Notice tone="warning" text={t("booking.overbook.body")} />
            <ActionButton
              testID="book-anyway"
              tone="danger"
              label={t("booking.overbook.confirm")}
              busy={busy()}
              onPress={() => void book(at())}
            />
          </View>
        )}
      </If>
      <ActionButton
        testID="book"
        label={t("booking.book")}
        busy={busy()}
        disabled={!ready()}
        onPress={() => void book()}
      />
      <If when={!ready() && !busy()}>
        <Text class="text-center text-sm text-muted-foreground">{missingHint()}</Text>
      </If>
    </View>
  );

  return (
    <NavPage
      testID="new-booking-page"
      headerTitle={<PageTitle>{t("booking.newTitle")}</PageTitle>}
      headerClass={PAGE_HEADER}
      header={
        <View class="border-b border-border bg-background px-4 py-3">
          <Text class="text-lg font-semibold text-foreground">{t("booking.newTitle")}</Text>
        </View>
      }
    >
      <Screen>
        <Scroll class="flex-1" contentClass="p-4 pb-10" keyboardDismissMode="interactive">
          {clientSection}
          {servicesSection}
          {staffSection}
          {timeSection}
          {repeatSection}
          <If when={!repeat() && !comboId() && slot()}>
            <View>
              <SectionTitle>{t("booking.group.title")}</SectionTitle>
              <Card class="gap-3 p-4">
                <Text class="text-sm text-muted-foreground">{t("booking.group.help")}</Text>
                <Each of={guests()}>
                  {(guest, index) => (
                    <View class="gap-2 rounded-(--radius-lg) border border-border p-3">
                      <Text class="text-sm font-semibold text-foreground">
                        {t("booking.group.person", { number: index() + 2 })}
                      </Text>
                      <Input
                        testID={`guest-name-${index()}`}
                        class={INPUT}
                        value={guest().name}
                        onChange={(e) => updateGuest(guest().key, { name: e.value })}
                        placeholder={t("booking.clientName")}
                        autoCapitalize="words"
                        autoCorrect={false}
                      />
                      <Input
                        testID={`guest-phone-${index()}`}
                        class={INPUT}
                        value={guest().phone}
                        onChange={(e) => updateGuest(guest().key, { phone: e.value })}
                        placeholder={t("booking.group.phone")}
                        keyboardType="phone-pad"
                      />
                      <StaffChips
                        staff={eligibleStaff()}
                        value={guest().staffId}
                        onChange={(staff) => updateGuest(guest().key, { staffId: staff })}
                      />
                      <Text class="text-sm font-semibold text-foreground">
                        {t("booking.group.services")}
                      </Text>
                      <View class="flex-row flex-wrap gap-2">
                        <Chip
                          testID={`guest-same-${index()}`}
                          selected={guest().serviceIds === null}
                          onPress={() =>
                            updateGuest(guest().key, {
                              serviceIds: guest().serviceIds === null ? [...serviceIds()] : null,
                            })
                          }
                        >
                          <Text
                            class={`text-sm ${guest().serviceIds === null ? "font-semibold text-primary-foreground" : "text-foreground"}`}
                          >
                            {t("booking.group.sameServices")}
                          </Text>
                        </Chip>
                      </View>
                      <If when={guest().serviceIds !== null}>
                        <View class="flex-row flex-wrap gap-2">
                          <Each of={shownServices()}>
                            {(service) => (
                              <Chip
                                testID={`guest-service-${index()}-${service().id}`}
                                selected={guest().serviceIds?.includes(service().id) ?? false}
                                onPress={() => toggleGuestService(guest(), service().id)}
                              >
                                <Text
                                  class={`text-sm ${guest().serviceIds?.includes(service().id) ? "font-semibold text-primary-foreground" : "text-foreground"}`}
                                >
                                  {service().name}
                                </Text>
                              </Chip>
                            )}
                          </Each>
                        </View>
                      </If>
                      <Button
                        testID={`guest-remove-${index()}`}
                        onPress={() =>
                          guests.set(guests().filter((other) => other.key !== guest().key))
                        }
                        class="items-center py-2 active:bg-muted"
                      >
                        <Text class="text-sm font-semibold text-danger-fg">
                          {t("booking.group.remove")}
                        </Text>
                      </Button>
                    </View>
                  )}
                </Each>
                <If when={guests().length + 1 < GROUP_BOOKING_MAX}>
                  <ActionButton
                    testID="guest-add"
                    tone="secondary"
                    label={t("booking.group.add")}
                    onPress={() =>
                      guests.set([
                        ...guests(),
                        {
                          key: crypto.randomUUID(),
                          name: "",
                          phone: "",
                          staffId: null,
                          serviceIds: null,
                        },
                      ])
                    }
                  />
                </If>
                <If when={grouped() && !guestsReady()}>
                  <Text class="text-sm text-warning-fg">{t("booking.group.incomplete")}</Text>
                </If>
              </Card>
            </View>
          </If>
          {summary}
        </Scroll>
        {footer}
      </Screen>
    </NavPage>
  );

  /** What is still missing before "Book" works. */
  function missingHint(): string {
    if (checkout()?.invalid) return t("booking.otherTimeInvalid");
    if (!clientReady()) return t("booking.missingClient");
    if (serviceIds().length === 0) return t("booking.missingServices");
    if (!staffId()) return t("booking.missingStaff");
    if (!slot()) return otherTime() ? t("booking.otherTimeInvalid") : t("booking.missingTime");
    if (repeating() && unavailableDates() > 0)
      return t("booking.datesTaken", { count: unavailableDates() });
    return t("common.loading");
  }
}
