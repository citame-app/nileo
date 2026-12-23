// Launch-day chaos: clients booking online, the front desk booking, cancelling and moving
// appointments, two people editing the same appointment at once, and the calendar and desktop
// sync being read throughout. Every answer must be a success or an expected business refusal;
// afterwards SQL checks that nothing overlaps, nothing was written twice and freed time is
// bookable again.
//
//   BASE_URL=http://127.0.0.1:3000 K6_EMAIL=owner@... K6_PASSWORD=... bun k6/chaos.ts
//
// Use a scratch database: it signs up clients and creates hundreds of appointments.
// WORKERS (default 40), CLIENTS (default 30), DURATION seconds (default 60), DAYS (default 10).
import { SQL } from "bun";
import { writeFile } from "node:fs/promises";
import { checkChaos, type RefusedSlot } from "./chaos-check";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const PREFIX = process.env.API_PREFIX ?? "";
const ORIGIN = process.env.ORIGIN ?? BASE;
const WORKERS = Number(process.env.WORKERS ?? 40);
const CLIENTS = Number(process.env.CLIENTS ?? 30);
const DURATION_MS = Number(process.env.DURATION ?? 60) * 1000;
const DAYS = Number(process.env.DAYS ?? 10);
const RUN = Date.now().toString(36);

// answers from many endpoints, read field by field.
type Loose = any;
type Session = { cookie: string; role: "owner" | "client"; email: string };
type Known = {
  id: string;
  version: number;
  staffId: string;
  serviceId: string;
  owner: Session;
  /** The worker that booked it: people mostly act on their own bookings. */
  worker: number;
};

/** Business refusals a busy calendar legitimately produces. Anything else is a failure. */
const EXPECTED = new Set([
  "slot_taken",
  "slot_unavailable",
  "version_conflict",
  "invalid_state",
  "validation_error",
  "forbidden",
  "busy",
]);

const report = process.argv[2] === "--worker-report" ? process.argv[3] : undefined;
if (process.argv[2] === "--worker-report" && (!report || new URL(BASE).hostname !== "127.0.0.1"))
  throw new Error("Worker checks require a local test endpoint and report path");
const sql = report
  ? null
  : new SQL(process.env.DATABASE_URL ?? "postgres://sob:sob@localhost:5432/sob");
const stats = new Map<string, { n: number; ms: number[]; codes: Map<string, number> }>();
const failures: string[] = [];

function record(action: string, status: number, code: string, ms: number) {
  let s = stats.get(action);
  if (!s) {
    s = { n: 0, ms: [], codes: new Map() };
    stats.set(action, s);
  }
  s.n++;
  s.ms.push(ms);
  const key = `${status}${code ? ` ${code}` : ""}`;
  s.codes.set(key, (s.codes.get(key) ?? 0) + 1);
  // Each appointment is held by one worker at a time, so only a deliberate collision may conflict.
  const ok =
    status < 400 ||
    (status < 500 && EXPECTED.has(code) && (code !== "version_conflict" || action === "collide"));
  if (!ok && failures.length < 50) failures.push(`${action}: ${status} ${code}`);
}

async function call(
  action: string,
  session: Session | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Loose }> {
  const started = performance.now();
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (session) headers.Cookie = session.cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const url = path.startsWith("/api/auth") ? `${BASE}${path}` : `${BASE}${PREFIX}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    record(action, 0, "network", performance.now() - started);
    failures.push(`${action}: network ${String(error)}`);
    return { status: 0, json: null };
  }
  const text = await res.text();
  let json: Loose = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  record(action, res.status, res.ok ? "" : (json?.error?.code ?? "?"), performance.now() - started);
  if (
    sql &&
    process.env.CHAOS_DEBUG &&
    res.status === 409 &&
    json?.error?.code === "version_conflict"
  )
    console.log(
      action,
      path,
      JSON.stringify(body),
      JSON.stringify(
        await sql`select version, status, updated_at from appointment where id = ${path.split("/")[2]}::uuid`,
      ),
    );
  if (res.status >= 500 && failures.length < 50)
    failures.push(`${action} ${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  return { status: res.status, json };
}

async function signIn(email: string, password: string, role: Session["role"]): Promise<Session> {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200) throw new Error(`sign-in ${email}: ${res.status} ${await res.text()}`);
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  return { cookie, role, email };
}

async function signUp(i: number): Promise<Session> {
  const email = `chaos-${RUN}-${i}@example.com`;
  const password = "correct horse battery staple";
  const res = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ name: `Persona ${i}`, email, password }),
  });
  if (res.status !== 200) throw new Error(`sign-up ${email}: ${res.status} ${await res.text()}`);
  return signIn(email, password, "client");
}

const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)] as T;
const dateIn = (days: number) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);

const owner = await signIn(
  process.env.K6_EMAIL ?? "owner@example.com",
  process.env.K6_PASSWORD ?? "",
  "owner",
);
const services = (await call("setup", owner, "GET", "/services")).json;
const staff = (await call("setup", owner, "GET", "/staff")).json;
const serviceIds: string[] = (services.services ?? services).map((s: { id: string }) => s.id);
const staffIds: string[] = (staff.staff ?? staff).map((s: { id: string }) => s.id);
const clients = await Promise.all(Array.from({ length: CLIENTS }, (_, i) => signUp(i)));
console.log(
  `chaos: ${WORKERS} workers, ${clients.length} clients, ${staffIds.length} professionals, ${serviceIds.length} services, ${DURATION_MS / 1000}s`,
);

let collisions = 0;
const known: Known[] = [];
const freed: { staffId: string; serviceId: string; startsAt: string; endsAt: string }[] = [];

async function freeSlot(session: Session, staffId: string, serviceId: string) {
  const { status, json } = await call(
    "availability",
    session,
    "GET",
    `/availability?serviceIds=${serviceId}&staffId=${staffId}&date=${dateIn(1 + Math.floor(Math.random() * DAYS))}`,
  );
  if (status !== 200 || !json?.slots?.length) return null;
  return pick(json.slots as { startsAt: string }[]).startsAt;
}

async function book(session: Session, worker: number) {
  const staffId = pick(staffIds);
  const serviceId = pick(serviceIds);
  const startsAt = await freeSlot(session, staffId, serviceId);
  if (!startsAt) return;
  const body: Record<string, unknown> = { staffId, serviceIds: [serviceId], startsAt };
  if (session.role === "owner")
    body.client = { name: "Recepción", email: `desk-${RUN}-${known.length % 50}@example.com` };
  const action = session.role === "owner" ? "book_desk" : "book_online";
  const { status, json } = await call(action, session, "POST", "/appointments", body);
  if (status === 201)
    known.push({ id: json.id, version: json.version, staffId, serviceId, owner: session, worker });
}

/** Appointments someone is acting on right now; nobody else picks them until they finish. */
const held = new Set<string>();

/** Usually one of this worker's own bookings; sometimes anyone's, as a second receptionist would. */
function takeKnown(worker: number) {
  const free = known.filter((k) => !held.has(k.id));
  const own = free.filter((k) => k.worker === worker);
  const pool = own.length && Math.random() < 0.9 ? own : free;
  if (!pool.length) return null;
  const appt = pick(pool);
  held.add(appt.id);
  return appt;
}

/** Runs `act` on an appointment nobody else is touching, then lets go of it. */
async function withKnown(worker: number, act: (appt: Known) => Promise<void>) {
  const appt = takeKnown(worker);
  if (!appt) return;
  try {
    await act(appt);
  } finally {
    held.delete(appt.id);
  }
}

async function cancel(appt: Known) {
  const asClient = appt.owner.role === "client" && Math.random() < 0.5;
  const { status, json } = await call(
    asClient ? "cancel_online" : "cancel_desk",
    asClient ? appt.owner : owner,
    "PATCH",
    `/appointments/${appt.id}`,
    {
      version: appt.version,
      status: "cancelled",
      ...(asClient ? {} : { cancellationReason: "client_request" }),
    },
  );
  if (status === 200) {
    await refresh(appt);
    freed.push({
      staffId: json.staffId,
      serviceId: appt.serviceId,
      startsAt: json.startsAt,
      endsAt: json.endsAt,
    });
  } else if (status === 409) await refresh(appt);
}

/** Someone else changed it meanwhile: forget it rather than guess its new version. */
async function refresh(appt: Known) {
  const index = known.indexOf(appt);
  if (index >= 0) known.splice(index, 1);
}

async function move(appt: Known) {
  const staffId = Math.random() < 0.3 ? pick(staffIds) : appt.staffId;
  const startsAt = await freeSlot(owner, staffId, appt.serviceId);
  if (!startsAt) return;
  const { status, json } = await call("reschedule", owner, "PATCH", `/appointments/${appt.id}`, {
    version: appt.version,
    startsAt,
    ...(staffId !== appt.staffId ? { staffId } : {}),
  });
  if (status === 200) {
    appt.version = json.version;
    appt.staffId = json.staffId;
  } else if (status === 409) await refresh(appt);
}

/** Two people edit the same appointment at once: exactly one of them may win. */
async function collide(appt: Known) {
  const startsAt = await freeSlot(owner, appt.staffId, appt.serviceId);
  if (!startsAt) return;
  const [a, b] = await Promise.all([
    call("collide", owner, "PATCH", `/appointments/${appt.id}`, {
      version: appt.version,
      notes: `nota ${RUN}`,
    }),
    call("collide", owner, "PATCH", `/appointments/${appt.id}`, {
      version: appt.version,
      startsAt,
    }),
  ]);
  const wins = [a, b].filter((r) => r.status === 200).length;
  collisions++;
  if (report && !wins) failures.push(`collide ${appt.id}: neither edit won`);
  if (wins > 1) failures.push(`collide ${appt.id}: both edits of version ${appt.version} won`);
  await refresh(appt);
}

async function readDesk() {
  const from = new Date().toISOString();
  const to = new Date(Date.now() + 7 * 864e5).toISOString();
  if (Math.random() < 0.5)
    await call("calendar", owner, "GET", `/appointments/calendar?from=${from}&to=${to}`);
  else await call("sync_pull", owner, "GET", "/sync/pull?since=0&limit=200");
}

async function worker(n: number) {
  const end = Date.now() + DURATION_MS;
  while (Date.now() < end) {
    const r = Math.random();
    const client = clients[n % clients.length] as Session;
    if (r < 0.25) await book(client, n);
    else if (r < 0.4) await book(owner, n);
    else if (r < 0.55) await withKnown(n, cancel);
    else if (r < 0.7) await withKnown(n, move);
    else if (r < 0.75) await withKnown(n, collide);
    else await readDesk();
  }
}

const started = Date.now();
await Promise.all(Array.from({ length: WORKERS }, (_, i) => worker(i)));
const seconds = (Date.now() - started) / 1000;

// Freed time is bookable again (unless someone else took it meanwhile, which is a 409).
let rebooked = 0;
const refused: RefusedSlot[] = [];
for (const slot of freed.slice(0, 20)) {
  const { status } = await call("rebook_freed", owner, "POST", "/appointments", {
    staffId: slot.staffId,
    serviceIds: [slot.serviceId],
    startsAt: slot.startsAt,
    client: { name: "Recepción", email: `rebook-${RUN}@example.com` },
  });
  if (status === 201) rebooked++;
  else if (status === 409) {
    refused.push({ staffId: slot.staffId, startsAt: slot.startsAt, endsAt: slot.endsAt });
  }
}

const p = (list: number[], q: number) => {
  const sorted = [...list].sort((x, y) => x - y);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0);
};
const rows = [...stats.entries()]
  .filter(([action]) => action !== "setup")
  .map(([action, s]) => ({
    action,
    requests: s.n,
    p50: p(s.ms, 0.5),
    p95: p(s.ms, 0.95),
    max: p(s.ms, 1),
    answers: [...s.codes.entries()].map(([k, v]) => `${k}×${v}`).join(", "),
  }));
console.table(rows);
const total = rows.reduce((sum, r) => sum + r.requests, 0);
console.log(
  `${total} requests in ${seconds.toFixed(0)}s (${(total / seconds).toFixed(0)}/s); freed slots rebooked ${rebooked}, contested ${refused.length}`,
);

if (sql) {
  try {
    await checkChaos(sql, refused, failures);
  } finally {
    await sql.close();
  }
} else if (report) {
  if (failures.length) throw new Error(failures.join("\n"));
  if (!collisions || !freed.length) throw new Error("No booking contention was exercised");
  await writeFile(report, JSON.stringify(refused), { flag: "wx", mode: 0o600 });
  console.log(`Deferred SQL checks for ${refused.length} contested slots until restore`);
}
