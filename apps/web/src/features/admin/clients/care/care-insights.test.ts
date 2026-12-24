import { expect, test } from "bun:test";
import type { Appointment, BodyMark, IplSession } from "@sob/contracts";
import { iplDefaults, iplZones, recommendations, treatmentHistory } from "./care-insights";

const TZ = "Europe/Madrid";
const visit = (
  startsAt: string,
  name: string,
  status: Appointment["status"] = "completed",
  serviceId: string | null = null,
): Appointment =>
  ({
    id: crypto.randomUUID(),
    staffId: crypto.randomUUID(),
    clientId: crypto.randomUUID(),
    startsAt,
    endsAt: startsAt,
    status,
    notes: null,
    version: 1,
    services: [{ serviceId, name, durationMinutes: 60, bufferMinutes: 0, priceCents: 5000 }],
    createdAt: startsAt,
    updatedAt: startsAt,
  }) as Appointment;

const session = (
  performedOn: string,
  region: IplSession["region"],
  nextWeeks: number | null = null,
) =>
  ({
    id: crypto.randomUUID(),
    appointmentId: null,
    performedOn,
    region,
    fitzpatrick: 3,
    hairColor: "dark_brown",
    filterNm: 640,
    fluence: 12.5,
    pulseMs: 15,
    shots: 100,
    reaction: "none",
    nextWeeks,
    notes: "",
    createdAt: `${performedOn}T10:00:00.000Z`,
    updatedAt: `${performedOn}T10:00:00.000Z`,
  }) satisfies IplSession;

test("treatments are grouped by service with their usual interval and next date", () => {
  const history = treatmentHistory(
    [
      visit("2026-01-05T09:00:00Z", "Higiene facial"),
      visit("2026-02-04T09:00:00Z", "Higiene facial"),
      visit("2026-03-06T09:00:00Z", "Higiene facial"),
      visit("2026-03-01T09:00:00Z", "Manicura", "cancelled"),
      visit("2026-02-20T09:00:00Z", "Pedicura"),
      visit("2026-04-02T09:00:00Z", "Pedicura", "booked"),
    ],
    TZ,
    "2026-03-25",
  );
  expect(history.map((row) => row.name)).toEqual(["Higiene facial", "Pedicura"]);
  expect(history[0]).toMatchObject({
    visits: 3,
    first: "2026-01-05",
    last: "2026-03-06",
    everyDays: 30,
    nextDue: "2026-04-05",
    due: "soon",
  });
  // One visit: no interval yet, but the booked one is shown.
  expect(history[1]).toMatchObject({
    visits: 1,
    everyDays: null,
    booked: "2026-04-02",
    due: "booked",
  });
});

test("each IPL zone follows its own interval and flags notes to avoid", () => {
  const marks = [
    { region: "underarm_left", avoidIpl: true },
    { region: "underarm_left", avoidIpl: false },
  ] as BodyMark[];
  const zones = iplZones(
    [
      session("2026-01-10", "underarm_left"),
      session("2026-02-21", "underarm_left"),
      session("2026-02-01", "lower_leg_left", 10),
    ],
    marks,
    "2026-04-08",
  );
  expect(zones).toEqual([
    expect.objectContaining({
      region: "underarm_left",
      sessions: 2,
      everyWeeks: 6,
      intervalWeeks: 6,
      nextDue: "2026-04-04",
      due: "overdue",
      avoid: 1,
    }),
    expect.objectContaining({
      region: "lower_leg_left",
      sessions: 1,
      everyWeeks: null,
      intervalWeeks: 10,
      nextDue: "2026-04-12",
      due: "soon",
      avoid: 0,
    }),
  ]);
  const order = recommendations(zones, []).map((item) =>
    item.kind === "ipl" ? item.zone.region : item.treatment.name,
  );
  expect(order).toEqual(["underarm_left", "lower_leg_left"]);
  expect(
    iplDefaults([session("2026-01-10", "face"), session("2026-02-10", "face", 5)], "face"),
  ).toEqual({
    filterNm: 640,
    fluence: 12.5,
    pulseMs: 15,
    nextWeeks: 5,
  });
  expect(iplDefaults([], "face")).toBeNull();
});
