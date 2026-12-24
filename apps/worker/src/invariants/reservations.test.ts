import { expect, test } from "bun:test";
import { flushConstraints } from "./index";
import { at, database, digest } from "./testing";

const plan = [
  { offsetMinutes: 0, endOffsetMinutes: 20 },
  { offsetMinutes: 40, endOffsetMinutes: 60 },
];

test("processing gaps stay free while travel and cleanup block staff beyond the visit", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.visit("a", { work_windows: JSON.stringify(plan), travel_minutes: 15, home_visit: "{}" });
    db.visit("gap", { starts_at: at("12:20"), ends_at: at("12:40") });
    db.visit("next", { starts_at: at("13:15"), ends_at: at("14:15") });
  });
  expect(
    db.exec(`SELECT starts_at, ends_at FROM staff_reservation
    WHERE appointment_id = 'a' ORDER BY position`),
  ).toEqual([
    { starts_at: at("11:45"), ends_at: at("12:20") },
    { starts_at: at("12:40"), ends_at: at("13:15") },
  ]);
  const before = db.changes();
  for (const [start, end] of [
    ["11:30", "11:46"],
    ["13:00", "13:15"],
  ] as const) {
    expect(() =>
      db.write(() => db.visit("conflict", { starts_at: at(start), ends_at: at(end) })),
    ).toThrow("23P01 appointment_no_overlap");
  }
  expect(db.changes()).toEqual(before);
  expect(db.exec("SELECT id FROM appointment WHERE id = 'conflict'")).toEqual([]);
});

test("staff and room windows normalize older millisecond timestamps without rounding", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.visit("a", {
      starts_at: "2026-03-09T12:00:00.123Z",
      ends_at: "2026-03-09T13:00:00.123001Z",
    });
    db.room("room-a", "a");
  });
  expect(db.exec("SELECT starts_at, ends_at FROM staff_reservation")).toEqual([
    { starts_at: "2026-03-09T12:00:00.123000Z", ends_at: "2026-03-09T13:00:00.123001Z" },
  ]);
  expect(db.exec("SELECT starts_at, ends_at FROM resource_reservation")).toEqual([
    { starts_at: "2026-03-09T12:00:00.123000Z", ends_at: "2026-03-09T13:00:00.123000Z" },
  ]);
});

test("restored microseconds and reordered JSON preserve the booked intervals", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.visit("import", {
      starts_at: "2026-03-09T12:00:59.999999Z",
      ends_at: "2026-03-09T13:00:59.999999Z",
      work_windows: JSON.stringify(plan),
    });
    db.exec(
      "UPDATE appointment SET work_windows = ?",
      '[{"endOffsetMinutes":20, "offsetMinutes":0}, {"endOffsetMinutes":60,"offsetMinutes":40}]',
    );
    db.visit("adjacent", {
      starts_at: "2026-03-09T13:00:59.999999Z",
      ends_at: at("14:00"),
    });
  });
  const first = db.exec(
    "SELECT ends_at FROM staff_reservation WHERE appointment_id = 'import' AND position = 0",
  );
  expect(first).toEqual([{ ends_at: "2026-03-09T12:20:59.999999Z" }]);
  expect(() =>
    db.write(() =>
      db.visit("overlap", {
        starts_at: "2026-03-09T12:20:59.999998Z",
        ends_at: at("12:30"),
      }),
    ),
  ).toThrow("23P01 appointment_no_overlap");
});

test("repacking can repair transient collisions, but the final calendar and policy must agree", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.exec("UPDATE staff_profile SET max_concurrent = 2 WHERE id = 's'");
    db.visit("a");
    db.visit("b");
  });
  const units = () => db.exec("SELECT unit_index FROM staff_reservation ORDER BY appointment_id");
  expect(units()).toEqual([{ unit_index: 0 }, { unit_index: 1 }]);
  db.write(() => {
    db.exec("UPDATE staff_reservation SET unit_index = 1 WHERE appointment_id = 'a'");
    db.exec("UPDATE staff_reservation SET unit_index = 0 WHERE appointment_id = 'b'");
  });
  expect(units()).toEqual([{ unit_index: 1 }, { unit_index: 0 }]);
  expect(() => db.write(() => db.visit("c"))).toThrow("23P01 appointment_no_overlap");
  expect(() => db.write(() => db.exec("UPDATE staff_profile SET max_concurrent = 1"))).toThrow(
    "23P01 appointment_no_overlap",
  );
  db.write(() =>
    db.exec("UPDATE staff_profile SET max_concurrent = 1, capacity_effective_at = ?", at("13:00")),
  );
  db.write(() => db.visit("future", { starts_at: at("13:00"), ends_at: at("14:00") }));
  expect(() =>
    db.write(() =>
      db.exec("UPDATE staff_reservation SET unit_index = 1 WHERE appointment_id = 'future'"),
    ),
  ).toThrow("23P01 appointment_no_overlap");
});

test("frozen work accepts legacy encoded plans and rejects malformed offsets, gaps at the end and independent deletion", () => {
  using db = database();
  db.seed();
  for (const bad of [
    [],
    [null],
    {},
    [{ offsetMinutes: 1, endOffsetMinutes: 60 }],
    [{ offsetMinutes: 0, endOffsetMinutes: "60min" }],
    [{ offsetMinutes: 0, endOffsetMinutes: 59 }],
    [
      { offsetMinutes: 0, endOffsetMinutes: 35 },
      { offsetMinutes: 30, endOffsetMinutes: 60 },
    ],
    [{ offsetMinutes: false, endOffsetMinutes: 60 }],
    "bad encoding",
  ]) {
    expect(() => db.write(() => db.visit("a", { work_windows: JSON.stringify(bad) }))).toThrow(
      "23514",
    );
  }
  db.write(() => db.visit("a", { work_windows: JSON.stringify(JSON.stringify(plan)) }));
  expect(() => db.write(() => db.exec("UPDATE appointment SET work_windows = NULL"))).toThrow(
    "23514",
  );
  expect(() => db.write(() => db.exec("DELETE FROM staff_reservation WHERE position = 1"))).toThrow(
    "23514",
  );
  expect(() => db.write(() => db.exec("UPDATE staff_reservation SET position = 3"))).toThrow(
    "23514",
  );
  db.write(() => db.exec("UPDATE staff_reservation SET active = 0, staff_id = 't'"));
  expect(db.exec("SELECT staff_id, active FROM staff_reservation")).toEqual([
    { staff_id: "s", active: 1 },
    { staff_id: "s", active: 1 },
  ]);
  db.write(() => db.exec("DELETE FROM appointment"));
  expect(db.exec("SELECT id FROM staff_reservation")).toEqual([]);
});

test("offers share units with visits and releasing one cannot be undone by changing the offer state", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.insert("waitlist_entry", {
      id: "entry",
      client_id: "c",
      service_ids: '["cut"]',
      service_names: '["Cut"]',
      from_date: "2026-03-09",
      to_date: "2026-03-09",
      from_time: "09:00",
      to_time: "17:00",
      timezone: "UTC",
      selection_hash: digest,
      request_hash: digest,
      created_by: "actor",
      idempotency_key: "entry",
      not_before: at("09:00"),
    });
    db.insert("waitlist_offer", {
      id: "o",
      entry_id: "entry",
      staff_id: "s",
      starts_at: at("12:00"),
      ends_at: at("13:00"),
      expires_at: at("11:50"),
      services: "[]",
      policy: "{}",
      catalog_hash: digest,
      price_cents: 500,
      currency: "EUR",
    });
    db.room("held", "unused", { appointment_id: null, offer_id: "o" });
  });
  expect(() => db.write(() => db.visit("a"))).toThrow("appointment_no_overlap");
  db.write(() => {
    db.exec("UPDATE staff_reservation SET released = 1");
    db.exec("UPDATE resource_reservation SET released = 1");
    db.visit("a");
    db.room("used", "a");
    db.exec("UPDATE waitlist_offer SET state = 'expired'");
    db.exec("UPDATE waitlist_offer SET state = 'offered'");
  });
  for (const table of ["staff_reservation", "resource_reservation"]) {
    expect(db.exec(`SELECT active FROM ${table} WHERE offer_id = 'o'`)).toEqual([{ active: 0 }]);
  }
});

test("resources follow owner times and cancellation but ignore staff-only overbooking", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.visit("a", { overbooked: 1 });
    db.visit("b");
    db.room("r", "a", { offset_minutes: 10, end_offset_minutes: 50 });
  });
  const range = () =>
    db.exec("SELECT starts_at, ends_at, active FROM resource_reservation WHERE id = 'r'");
  expect(range()).toEqual([{ starts_at: at("12:10"), ends_at: at("12:50"), active: 1 }]);
  expect(() => db.write(() => db.room("busy", "b"))).toThrow(
    "23P01 resource_reservation_no_overlap",
  );
  expect(() =>
    db.write(() => db.exec("UPDATE appointment SET ends_at = ? WHERE id = 'a'", at("12:30"))),
  ).toThrow("23514");
  db.write(() => {
    db.exec(
      "UPDATE appointment SET starts_at = ?, ends_at = ? WHERE id = 'a'",
      at("14:00"),
      at("15:00"),
    );
    db.room("free", "b");
  });
  expect(range()).toEqual([{ starts_at: at("14:10"), ends_at: at("14:50"), active: 1 }]);
  db.write(() => db.exec("UPDATE appointment SET status = 'cancelled' WHERE id = 'a'"));
  expect(range()[0]?.active).toBe(0);
  db.write(() =>
    db.exec("UPDATE appointment SET status = 'booked', overbooked = 0 WHERE id = 'a'"),
  );
  expect(range()[0]?.active).toBe(1);
});

test("imported overlaps require exact source windows and consume regular capacity at interior boundaries", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.exec("UPDATE staff_profile SET max_concurrent = 2 WHERE id = 's'");
    db.exec("UPDATE resource_pool SET capacity = 2");
    for (const [index, time] of ["12:00", "12:30"].entries()) {
      const startsAt = at(time);
      const endsAt = at("13:00");
      const id = `legacy-${index}`;
      db.visit(id, {
        visit_group_id: id,
        starts_at: startsAt,
        ends_at: endsAt,
        source_staff_window: JSON.stringify({ staffId: "s", startsAt, endsAt }),
        source_resource_window: JSON.stringify(
          JSON.stringify({ resourceId: "room", startsAt, endsAt }),
        ),
      });
      db.exec(
        "UPDATE staff_reservation SET unit_index = ? WHERE appointment_id = ?",
        6 + index,
        id,
      );
      db.room(`r${index}`, id, {
        unit_index: 20 + index,
        end_offset_minutes: index === 0 ? 60 : 30,
      });
    }
  });
  expect(() => db.write(() => db.visit("regular"))).toThrow("23P01 appointment_no_overlap");
  expect(() =>
    db.write(() => {
      db.visit("other", { staff_id: "t" });
      db.room("regular", "other");
    }),
  ).toThrow("23P01 resource_reservation_no_overlap");
  db.write(() => {
    db.visit("early", { ends_at: at("12:30") });
    db.room("early", "early", { end_offset_minutes: 30 });
  });
  expect(() => db.write(() => db.exec("UPDATE appointment SET visit_group_id = NULL"))).toThrow(
    "23514",
  );
  expect(() =>
    db.write(() => db.exec("UPDATE appointment SET source_staff_window = NULL")),
  ).toThrow("23514");
  expect(() =>
    db.write(() =>
      db.exec("UPDATE staff_reservation SET unit_index = 8 WHERE appointment_id = 'early'"),
    ),
  ).toThrow("23514");
  expect(() =>
    db.write(() => db.exec("UPDATE resource_reservation SET service_position = 1 WHERE id = 'r0'")),
  ).toThrow("23514");
});

test("an early constraint check can reject a nested write without discarding the outer transaction", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.visit("kept");
    expect(() =>
      db.write(() => {
        db.visit("rejected");
        flushConstraints(db, "ALL");
      }),
    ).toThrow("23P01 appointment_no_overlap");
    db.exec("UPDATE appointment SET notes = 'outer'");
  });
  expect(db.exec("SELECT id, notes FROM appointment")).toEqual([{ id: "kept", notes: "outer" }]);
  expect(db.changes().some((row) => row.row_id === "rejected")).toBe(false);
});

test("imported units cannot use a different instant with the same wall clock", () => {
  using db = database();
  db.seed();
  function imported(startsAt: string, endsAt: string) {
    db.write(() => {
      db.visit("import", {
        visit_group_id: "visit",
        source_staff_window: JSON.stringify({ staffId: "s", startsAt, endsAt }),
      });
      db.exec("UPDATE staff_reservation SET unit_index = 6");
    });
  }
  expect(() =>
    imported("2026-03-09T12:00:00.000000+01:00", "2026-03-09T13:00:00.000000+01:00"),
  ).toThrow("23514");
  imported("2026-03-09T13:00:00.000000+01:00", "2026-03-09T14:00:00+01:00");
});

test("the time clock blocks overlap immediately and permits adjacent shifts", () => {
  using db = database();
  db.seed();
  const clock = (id: string, start: string, end?: string) =>
    db.insert("staff_time_entry", {
      id,
      staff_id: "s",
      started_at: at(start),
      ended_at: end ? at(end) : null,
      source: "web",
    });
  db.write(() => {
    clock("am", "10:00", "12:00");
    clock("pm", "12:00");
    expect(() => clock("duplicate", "13:00", "14:00")).toThrow("23P01 staff_time_entry_no_overlap");
    expect(() =>
      db.exec("UPDATE staff_time_entry SET ended_at = ? WHERE id = 'am'", at("12:01")),
    ).toThrow("23P01 staff_time_entry_no_overlap");
  });
});
