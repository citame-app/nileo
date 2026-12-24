import {
  appointmentStatusSchema,
  CLIENT_PAGE_SIZE_DEFAULT,
  type ClientFilter,
  type ClientListQuery,
  clientSegmentSchema,
  clientSortSchema,
  idSchema,
  localDateSchema,
} from "@sob/contracts";

export interface ClientsSearch {
  q?: string;
  group?: string;
  segment?: ClientFilter["segment"];
  lapsedDays?: number;
  bookedFrom?: string;
  bookedTo?: string;
  serviceId?: string;
  staffId?: string;
  appointmentStatus?: ClientFilter["appointmentStatus"];
  page: number;
  sort: ClientListQuery["sort"];
  order: ClientListQuery["order"];
}

const valid = <T>(
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T } },
  v: unknown,
) => {
  const parsed = schema.safeParse(v);
  return parsed.success ? (parsed.data as T) : undefined;
};

/** URL search params of the clients list, sanitized: the URL is the table state. */
export function validateClientsSearch(raw: Record<string, unknown>): ClientsSearch {
  const q = typeof raw.q === "string" ? raw.q.trim().slice(0, 100) : "";
  const page = Number.parseInt(String(raw.page ?? "1"), 10);
  const sort = clientSortSchema.safeParse(raw.sort);
  const lapsedDays = Number.parseInt(String(raw.lapsedDays ?? ""), 10);
  const segment = valid<ClientFilter["segment"]>(clientSegmentSchema, raw.segment);
  const bookedFrom = valid<string>(localDateSchema, raw.bookedFrom);
  const bookedTo = valid<string>(localDateSchema, raw.bookedTo);
  const serviceId = valid<string>(idSchema, raw.serviceId);
  const staffId = valid<string>(idSchema, raw.staffId);
  const appointmentStatus = valid<ClientFilter["appointmentStatus"]>(
    appointmentStatusSchema,
    raw.appointmentStatus,
  );
  return {
    ...(q ? { q } : {}),
    ...(typeof raw.group === "string" && raw.group.trim()
      ? { group: raw.group.trim().slice(0, 40) }
      : {}),
    ...(segment ? { segment } : {}),
    ...(segment === "lapsed" && lapsedDays >= 1 && lapsedDays <= 3650 ? { lapsedDays } : {}),
    ...(bookedFrom ? { bookedFrom } : {}),
    ...(bookedTo && (!bookedFrom || bookedFrom <= bookedTo) ? { bookedTo } : {}),
    ...(serviceId ? { serviceId } : {}),
    ...(staffId ? { staffId } : {}),
    ...(appointmentStatus ? { appointmentStatus } : {}),
    page: Number.isInteger(page) && page >= 1 ? page : 1,
    sort: sort.success ? sort.data : "name",
    order: raw.order === "desc" ? "desc" : "asc",
  };
}

export function sortingToSearch(
  sorting: { id: string; desc: boolean }[],
): Pick<ClientsSearch, "sort" | "order" | "page"> {
  const first = sorting[0];
  const sort = clientSortSchema.safeParse(first?.id);
  if (!first || !sort.success) return { sort: "name", order: "asc", page: 1 };
  return { sort: sort.data, order: first.desc ? "desc" : "asc", page: 1 };
}

/** The server-side filter the URL describes, shared by the list and campaign audiences. */
export function searchToFilter(search: ClientsSearch): ClientFilter {
  return {
    ...(search.q ? { search: search.q } : {}),
    ...(search.group ? { tag: search.group } : {}),
    ...(search.segment ? { segment: search.segment } : {}),
    ...(search.lapsedDays ? { lapsedDays: search.lapsedDays } : {}),
    ...(search.bookedFrom ? { bookedFrom: search.bookedFrom } : {}),
    ...(search.bookedTo ? { bookedTo: search.bookedTo } : {}),
    ...(search.serviceId ? { serviceId: search.serviceId } : {}),
    ...(search.staffId ? { staffId: search.staffId } : {}),
    ...(search.appointmentStatus ? { appointmentStatus: search.appointmentStatus } : {}),
  };
}

export function searchToQuery(search: ClientsSearch): ClientListQuery {
  return {
    ...searchToFilter(search),
    page: search.page,
    pageSize: CLIENT_PAGE_SIZE_DEFAULT,
    sort: search.sort,
    order: search.order,
  };
}

/** Removes every filter (search box, tag, segment and booking search), keeping the sort. */
export function withoutFilters(search: ClientsSearch): ClientsSearch {
  return { page: 1, sort: search.sort, order: search.order };
}
