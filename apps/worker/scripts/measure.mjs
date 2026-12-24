import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { start, credentials, setupCalendar } from "../test/runtime.mjs";

const entry = await readFile(new URL("../test/meter.mjs", import.meta.url), "utf8");
const secrets = structuredClone(credentials);
secrets.madrid.MAINTENANCE_ENABLED = "false";

async function sample() {
  const { mf, centre } = start({ entry, secrets });
  try {
    const objects = await mf.getDurableObjectNamespace("SALONS");
    const salon = objects.get(objects.idFromName("madrid"));
    const stats = async () => (await salon.fetch("https://meter.invalid/stats")).json();
    const a = centre("madrid");
    await a.login();
    const { availability, startsAt, book } = await setupCalendar(a);
    await stats();
    const measurements = {};
    const run = async (label, operation) => {
      const start = performance.now();
      const result = await operation();
      const elapsedMs = performance.now() - start;
      const snapshot = await stats();
      assert.equal(snapshot.requests, 1);
      assert.ok(snapshot.statements > 0 && snapshot.rowsRead > 0);
      measurements[label] = { ...snapshot, elapsedMs };
      return result;
    };
    const info = await run("salon", () => a.json("/api/salon"));
    assert.equal(info.name, secrets.madrid.SALON_NAME);
    const available = await run("availability", () => a.json(availability));
    assert.ok(available.slots.some((s) => s.startsAt === startsAt));
    const reservation = await run("book", book);
    assert.equal(reservation.status, 201);
    assert.ok(measurements.book.rowsWritten > 0);
    const id = reservation.body.id;
    const sync = await run("pull", () => a.json("/api/sync/pull?since=0"));
    assert.ok(sync.changes.some((change) => change.entity === "appointment" && change.id === id));
    const cancel = await run("cancel", () =>
      a.json("/api/appointments/" + id, {
        method: "PATCH",
        body: { version: 1, status: "cancelled" },
      }),
    );
    assert.equal(cancel.status, "cancelled");
    assert.ok((await a.json(availability)).slots.some((s) => s.startsAt === startsAt));
    return measurements;
  } finally {
    await mf.dispose();
  }
}

const runs = [];
for (let i = 0; i < 5; i++) runs.push(await sample());
const summary = {};
for (const label of Object.keys(runs[0])) {
  summary[label] = {};
  for (const key of Object.keys(runs[0][label])) {
    const values = runs.map((r) => Number(r[label][key].toFixed(2))).sort((a, b) => a - b);
    summary[label][key] = { min: values[0], median: values[2], max: values[4] };
  }
}
console.log(JSON.stringify({ runtime: "local workerd", runs: runs.length, summary }));
