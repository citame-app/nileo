import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { clientCareResponseSchema, clientCareSchema } from "@sob/contracts";
import {
  appointment,
  auditLog,
  clientBodyMark,
  clientMerge,
  clientProfile,
  staffProfile,
} from "@sob/db";
import { eq, like } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { mutation, pull, pullAll, push, uuid } from "../../../test/sync";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let ana: Actor;

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "client_care" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  owner = await actor(t, "owner", "owner@care.test");
  ana = await actor(t, "staff", "ana@care.test", { staffProfileId: f.anaId });
});

const call = (path: string, method = "GET", input?: unknown, who = owner, clientId = f.clientId) =>
  json(t.app, `/admin/clients/${clientId}/care${path}`, method, input, who.cookie);

async function read(who = owner, clientId = f.clientId) {
  const response = await call("", "GET", undefined, who, clientId);
  expect(response.status, await response.clone().text()).toBe(200);
  return clientCareResponseSchema.parse(await response.json());
}

async function ok(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  return clientCareResponseSchema.parse(await response.json());
}

const mole = {
  region: "upper_back",
  x: 0.05,
  y: 1.25,
  z: -0.12,
  kind: "mole",
  label: "Lunar irregular",
  note: "Revisar con dermatología",
  avoidIpl: true,
} as const;

const session = {
  appointmentId: null,
  performedOn: "2026-03-02",
  region: "underarm_left",
  fitzpatrick: 3,
  hairColor: "dark_brown",
  filterNm: 640,
  fluence: 12.345,
  pulseMs: 15,
  shots: 120,
  reaction: "perifollicular_edema",
  nextWeeks: null,
  notes: "",
} as const;

test("a new client has an empty care record and the team reads it privately", async () => {
  const response = await call("");
  expect(response.headers.get("cache-control")).toContain("no-store");
  const care = clientCareResponseSchema.parse(await response.json());
  expect(care).toEqual({
    clientId: f.clientId,
    profile: {
      bodyType: "female",
      fitzpatrick: null,
      hairColor: null,
      alerts: "",
      updatedAt: null,
    },
    marks: [],
    sessions: [],
    canEdit: true,
  });
  await t.db
    .update(staffProfile)
    .set({ accessPreset: "restricted" })
    .where(eq(staffProfile.id, f.anaId));
  expect((await call("", "GET", undefined, ana)).status).toBe(403);
  const customer = await actor(t, "client", "customer@care.test");
  expect((await call("", "GET", undefined, customer)).status).toBe(403);
});

test("profile, body notes and IPL sessions are saved, versioned and audited without content", async () => {
  let care = await ok(
    await call("/profile", "PUT", {
      bodyType: "male",
      fitzpatrick: 2,
      hairColor: "black",
      alerts: "Toma isotretinoína",
      expectedUpdatedAt: null,
    }),
  );
  expect(care.profile).toMatchObject({ bodyType: "male", fitzpatrick: 2, hairColor: "black" });
  // Someone else's view of the profile is now stale.
  const stale = await call("/profile", "PUT", {
    ...care.profile,
    alerts: "",
    expectedUpdatedAt: null,
  });
  expect(stale.status).toBe(409);

  const markId = uuid();
  care = await ok(await call(`/marks/${markId}`, "PUT", { ...mole, expectedUpdatedAt: null }));
  expect(care.marks).toEqual([expect.objectContaining({ id: markId, label: "Lunar irregular" })]);
  // A second "create" with the same id is a conflict, not a silent overwrite.
  expect((await call(`/marks/${markId}`, "PUT", { ...mole, label: "Otro" })).status).toBe(409);
  const mark = care.marks[0];
  if (!mark) throw new Error("mark missing");
  care = await ok(
    await call(`/marks/${markId}`, "PUT", {
      ...mole,
      label: "Lunar vigilado",
      expectedUpdatedAt: mark.updatedAt,
    }),
  );
  expect(care.marks[0]?.label).toBe("Lunar vigilado");

  const sessionId = uuid();
  care = await ok(await call(`/ipl/${sessionId}`, "PUT", session));
  expect(care.sessions).toEqual([
    expect.objectContaining({ id: sessionId, fluence: 12.3, pulseMs: 15, filterNm: 640 }),
  ]);

  const removed = care.marks[0];
  if (!removed) throw new Error("mark missing");
  expect(
    (await call(`/marks/${markId}?updatedAt=${encodeURIComponent(mark.updatedAt)}`, "DELETE"))
      .status,
  ).toBe(409);
  care = await ok(
    await call(`/marks/${markId}?updatedAt=${encodeURIComponent(removed.updatedAt)}`, "DELETE"),
  );
  expect(care.marks).toEqual([]);

  const audit = await t.db.select().from(auditLog).where(like(auditLog.action, "client.care.%"));
  expect(audit.map((row) => row.action).sort()).toEqual([
    "client.care.ipl_save",
    "client.care.mark_delete",
    "client.care.mark_save",
    "client.care.mark_save",
    "client.care.profile",
  ]);
  expect(JSON.stringify(audit)).not.toContain("Lunar");
  expect(JSON.stringify(audit)).not.toContain("isotretino");
});

test("an IPL session links only to the client's own appointments", async () => {
  const [other] = await t.db
    .insert(clientProfile)
    .values({ name: "Otra clienta" })
    .returning({ id: clientProfile.id });
  if (!other) throw new Error("client missing");
  const [visit] = await t.db
    .insert(appointment)
    .values({
      clientId: other.id,
      staffId: f.anaId,
      status: "completed",
      startsAt: new Date("2026-03-02T10:00:00Z"),
      endsAt: new Date("2026-03-02T11:00:00Z"),
    })
    .returning({ id: appointment.id });
  if (!visit) throw new Error("visit missing");
  const response = await call(`/ipl/${uuid()}`, "PUT", { ...session, appointmentId: visit.id });
  expect(response.status).toBe(409);
  expect((await read()).sessions).toEqual([]);
});

test("care stays with linked profiles; new data goes on the surviving one", async () => {
  const [alias] = await t.db
    .insert(clientProfile)
    .values({ name: "Duplicada" })
    .returning({ id: clientProfile.id });
  if (!alias) throw new Error("client missing");
  await ok(await call(`/marks/${uuid()}`, "PUT", mole, owner, alias.id));
  await t.db.transaction(async (tx) => {
    await tx.insert(clientMerge).values({
      sourceId: alias.id,
      targetId: f.clientId,
      createdBy: owner.userId,
      idempotencyKey: "care-test",
      requestFingerprint: "a".repeat(64),
      reviewHash: "b".repeat(64),
    });
    await tx
      .update(clientProfile)
      .set({ mergedIntoId: f.clientId })
      .where(eq(clientProfile.id, alias.id));
  });
  expect((await read()).marks).toHaveLength(1);
  expect((await call(`/marks/${uuid()}`, "PUT", mole, owner, alias.id)).status).toBe(409);
  // A Desktop edit made before the link lands on the surviving profile.
  const replayed = uuid();
  const result = await push(t, owner, [
    mutation("care.mark_save", { ...mole, clientId: alias.id, id: replayed }),
  ]);
  expect(result.body.results[0]).toMatchObject({ status: "applied" });
  const [row] = await t.db.select().from(clientBodyMark).where(eq(clientBodyMark.id, replayed));
  expect(row?.clientId).toBe(f.clientId);
});

test("Desktop replicas that ask receive one care change per client, last writer wins", async () => {
  const start = await pull(t, owner, { since: 0, limit: 500 });
  const markId = uuid();
  const old = new Date(Date.now() - 60_000).toISOString();
  const applied = await push(t, owner, [
    mutation("care.mark_save", { ...mole, clientId: f.clientId, id: markId }),
    mutation(
      "care.mark_save",
      { ...mole, label: "Edición antigua", clientId: f.clientId, id: markId },
      { createdAt: old },
    ),
    mutation("care.ipl_save", { ...session, clientId: f.clientId, id: uuid() }),
  ]);
  expect(applied.body.results.map((result) => result.status)).toEqual([
    "applied",
    "applied",
    "applied",
  ]);
  // The older edit was dropped, not reported as a conflict.
  expect((await read()).marks.map((mark) => mark.label)).toEqual(["Lunar irregular"]);

  const withoutCare = await pull(t, owner, { since: start.nextCursor });
  expect(withoutCare.changes.filter((change) => change.entity === "client_care")).toEqual([]);
  expect(withoutCare.care).toBeUndefined();

  const withCare = await pull(t, owner, { since: start.nextCursor, care: "1" });
  expect(withCare).toMatchObject({ care: true, careEditable: true });
  const changes = withCare.changes.filter((change) => change.entity === "client_care");
  expect(changes).toHaveLength(1);
  const document = clientCareSchema.parse(changes[0]?.data);
  expect(document.marks).toHaveLength(1);
  expect(document.sessions).toHaveLength(1);

  // Removing a mark re-announces the record rather than deleting it.
  await push(t, owner, [mutation("care.mark_delete", { clientId: f.clientId, id: markId })]);
  const after = await pull(t, owner, { since: withCare.nextCursor, care: "1" });
  expect(after.changes).toEqual([
    expect.objectContaining({ entity: "client_care", id: f.clientId, op: "upsert" }),
  ]);
  expect(clientCareSchema.parse(after.changes[0]?.data).marks).toEqual([]);

  // Replicas that do not ask never receive it, even from a full snapshot.
  const all = await pullAll(t, owner);
  expect(all.changes.some((change) => change.entity === "client_care")).toBe(false);
});

test("staff without client editing cannot change care from Desktop", async () => {
  await t.db
    .update(staffProfile)
    .set({ accessPreset: "restricted" })
    .where(eq(staffProfile.id, f.anaId));
  const result = await push(t, ana, [
    mutation("care.profile", {
      clientId: f.clientId,
      bodyType: "female",
      fitzpatrick: null,
      hairColor: null,
      alerts: "",
    }),
  ]);
  expect(result.body.results[0]).toMatchObject({ status: "rejected", reason: "forbidden" });
  const pulled = await pull(t, ana, { since: 0, care: "1" });
  expect(pulled.care).toBeUndefined();
});
