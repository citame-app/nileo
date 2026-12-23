import { test } from "node:test";
import assert from "node:assert/strict";
import { start } from "./runtime.mjs";

test("a room keeps all 98 future visits after service and capacity changes", async (t) => {
  const { mf, centre } = start();
  t.after(() => mf.dispose());
  const salon = centre("madrid");
  await salon.login();
  const post = (path, body) => salon.json("/api/" + path, { method: "POST", body }, 201);
  const put = (path, body) => salon.json("/api/admin/" + path, { method: "PUT", body });
  const { staffId } = await post("admin/staff-accounts", {
    name: "Ana",
    email: "ana@example.com",
    password: salon.secret.OWNER_PASSWORD,
  });
  await put(`staff/${staffId}/working-hours`, {
    hours: Array.from({ length: 7 }, (_, weekday) => ({
      weekday,
      startTime: "08:00",
      endTime: "19:00",
    })),
  });
  await put(`staff/${staffId}/capacity`, { maxConcurrent: 2, version: 1, confirmed: true });
  const room = await post("admin/resources", {
    name: "Studio",
    kind: "room",
    capacity: 20,
    idempotencyKey: crypto.randomUUID(),
  });
  const service = async (name, durationMinutes) => {
    const { id } = await post("admin/services", {
      name,
      durationMinutes,
      bufferMinutes: 0,
      priceCents: 500,
      staffIds: [staffId],
    });
    const client = await post("admin/clients", { id: crypto.randomUUID(), name });
    return {
      book: (time) =>
        post("appointments", {
          staffId,
          clientId: client.id,
          serviceIds: [id],
          startsAt: new Date(time).toISOString(),
        }),
      require: (quantity, version = 1) =>
        put(`services/${id}/resources`, {
          version,
          requirements: quantity ? [{ resourceId: room.id, quantity }] : [],
        }),
    };
  };
  const course = await service("Course", 480);
  const lesson = await service("Lesson", 30);
  await course.require(2);
  const week = 7 * 86_400_000;
  const from = new Date(Date.now() + week).setUTCHours(8, 0, 0, 0);
  const lessons = new Set();
  for (let day = 0; day < 7; day++) {
    const dayStart = from + day * 86_400_000;
    await course.book(dayStart);
    for (let slot = 1; slot <= 14; slot++) {
      const visit = await lesson.book(dayStart + slot * 1_800_000);
      lessons.add(visit.id);
    }
  }

  // Each course holds units 0 and 1. Removing its requirement leaves the lessons on units 2–19.
  await lesson.require(18);
  await course.require(0, 2);
  const updated = await put(`resources/${room.id}`, {
    name: room.name,
    kind: room.kind,
    version: room.version,
    active: true,
    capacity: 19,
  });
  const range = `from=${new Date(from).toISOString()}&to=${new Date(from + week).toISOString()}`;
  assert.equal(updated.capacity, 19);
  const { appointments } = await salon.json(`/api/appointments/calendar?${range}`);
  const reserved = appointments.filter((a) => a.resources?.length);
  assert.equal(reserved.length, 98);
  assert.deepEqual(new Set(reserved.map((a) => a.id)), lessons);
  for (const visit of reserved) {
    assert.deepEqual(visit.resources, [{ resourceId: room.id, name: room.name, quantity: 18 }]);
  }
});
